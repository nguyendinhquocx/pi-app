#!/usr/bin/env node
/**
 * Update a LiX release by swapping ONLY its application code (`out/`).
 *
 * Why: the SDK fork inside a shipped app.asar cannot be reproduced from this repo (it is linked
 * from a sibling checkout whose HEAD moves). Rebuilding from node_modules silently changes the
 * SDK that runs sessions. So keep every file of a known-good asar and replace `out/`.
 *
 *   npm run build
 *   node scripts/repack-lix-asar.mjs --source <known-good app.asar> --dest <new app.asar>
 *   node scripts/repack-lix-asar.mjs --provenance <any app.asar>     # print what SDK it ships
 *
 * Writes `<dest>.provenance.json` next to the result and `out/build-provenance.json` inside it.
 * Refuses when runtime dependencies differ from the source asar: that needs a full build.
 * Install on the laptop afterwards with scripts/swap-lix-asar.ps1 -SourceAsar <dest>.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SDK_SCOPE = 'node_modules/@earendil-works/'

function loadAsar() {
  const require = createRequire(join(repoRoot, 'package.json'))
  try {
    return require('@electron/asar')
  } catch {
    const store = join(repoRoot, 'node_modules', '.pnpm')
    const hit = existsSync(store) && readdirSync(store).find((name) => name.startsWith('@electron+asar@'))
    if (hit) return require(join(store, hit, 'node_modules', '@electron', 'asar'))
    throw new Error('@electron/asar not found: run `npm ci --ignore-scripts` first')
  }
}

/** Flat `path -> header entry` map of every file in an asar, with `/` separators. */
function entries(asar, archive) {
  const files = new Map()
  const walk = (node, prefix) => {
    for (const [name, entry] of Object.entries(node.files)) {
      if (entry.files) walk(entry, `${prefix}${name}/`)
      else files.set(prefix + name, entry)
    }
  }
  walk(asar.getRawHeader(archive).header, '')
  return files
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const readJson = (asar, archive, file) => JSON.parse(asar.extractFile(archive, normalize(file)).toString('utf8'))
const fingerprint = (entry) => entry.integrity?.hash ?? entry.link ?? `size:${entry.size}`

/** Version + content hash of each SDK package as shipped, taken from the asar's own integrity data. */
export function sdkProvenance(asar, archive) {
  const packages = new Map()
  for (const [file, entry] of entries(asar, archive)) {
    if (!file.startsWith(SDK_SCOPE)) continue
    const name = file.slice(SDK_SCOPE.length).split('/')[0]
    if (!packages.has(name)) packages.set(name, [])
    packages.get(name).push(`${file}:${fingerprint(entry)}`)
  }
  return Object.fromEntries([...packages.keys()].sort().map((name) => [
    `@earendil-works/${name}`,
    {
      version: readJson(asar, archive, `${SDK_SCOPE}${name}/package.json`).version,
      contentSha256: sha256(packages.get(name).sort().join('\n')),
      files: packages.get(name).length,
    },
  ]))
}

function dependencyDrift(wanted = {}, shipped = {}) {
  const names = new Set([...Object.keys(wanted), ...Object.keys(shipped)])
  return [...names].filter((name) => wanted[name] !== shipped[name]).sort()
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export async function repack({ source, dest, out = join(repoRoot, 'out'), packageJson = join(repoRoot, 'package.json') }) {
  const asar = loadAsar()
  source = resolve(source)
  dest = resolve(dest)
  out = resolve(out)
  if (!existsSync(source)) throw new Error(`source asar not found: ${source}`)
  if (source === dest) throw new Error('--dest must differ from --source (keep the source as the rollback)')
  if (!existsSync(join(out, 'main', 'index.js'))) throw new Error(`no built app at ${out}: run \`npm run build\``)

  const drift = dependencyDrift(JSON.parse(readFileSync(packageJson, 'utf8')).dependencies, readJson(asar, source, 'package.json').dependencies)
  if (drift.length) throw new Error(`runtime dependencies differ from the source asar (${drift.join(', ')}): do a full build`)

  const before = entries(asar, source)
  const unpacked = [...before].filter(([, entry]) => entry.unpacked).map(([file]) => file)
  if (unpacked.some((file) => file.startsWith('out/'))) throw new Error('source asar has unpacked files under out/: not supported')

  const work = mkdtempSync(join(tmpdir(), 'lix-repack-'))
  try {
    const stage = join(work, 'app')
    asar.extractAll(source, stage)
    rmSync(join(stage, 'out'), { recursive: true, force: true })
    cpSync(out, join(stage, 'out'), { recursive: true })

    const provenance = {
      schema: 1,
      builtAt: new Date().toISOString(),
      appCommit: git(dirname(packageJson), ['rev-parse', 'HEAD']),
      appDirty: Boolean(git(dirname(packageJson), ['status', '--porcelain', '--untracked-files=no'])),
      sourceAsarSha256: sha256(readFileSync(source)),
      sdk: sdkProvenance(asar, source),
    }
    writeFileSync(join(stage, 'out', 'build-provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`)

    mkdirSync(dirname(dest), { recursive: true })
    rmSync(dest, { force: true })
    rmSync(`${dest}.unpacked`, { recursive: true, force: true })
    const escape = (file) => file.replace(/[*?[\]{}()!+]/g, '\\$&')
    const patterns = unpacked.map((file) => `**/${basename(work)}/app/${escape(file)}`)
    const unpack = patterns.length > 1 ? `{${patterns.join(',')}}` : patterns[0]
    await asar.createPackageWithOptions(stage, dest, { dot: true, ...(unpack ? { unpack } : {}) })

    // Prove the promise: nothing outside out/ changed, and out/ is exactly what was staged.
    const after = entries(asar, dest)
    const problems = []
    for (const [file, entry] of before) {
      if (file.startsWith('out/')) continue
      const next = after.get(file)
      if (!next) problems.push(`missing ${file}`)
      else if (fingerprint(next) !== fingerprint(entry) || Boolean(next.unpacked) !== Boolean(entry.unpacked)) problems.push(`changed ${file}`)
    }
    for (const file of after.keys()) {
      if (!before.has(file) && !file.startsWith('out/')) problems.push(`extra ${file}`)
      if (file.startsWith('out/') && !asar.extractFile(dest, normalize(file)).equals(readFileSync(join(stage, file.split('/').join(sep))))) problems.push(`corrupt ${file}`)
    }
    if (problems.length) throw new Error(`verification failed: ${problems.slice(0, 5).join('; ')}`)

    const receipt = { ...provenance, destAsarSha256: sha256(readFileSync(dest)) }
    writeFileSync(`${dest}.provenance.json`, `${JSON.stringify(receipt, null, 2)}\n`)
    return receipt
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function option(args, name) {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  try {
    const inspect = option(args, '--provenance')
    if (inspect) {
      console.log(JSON.stringify(sdkProvenance(loadAsar(), resolve(inspect)), null, 2))
    } else {
      const source = option(args, '--source')
      const dest = option(args, '--dest')
      if (!source || !dest) throw new Error('usage: --source <app.asar> --dest <new app.asar> [--out <dir>] | --provenance <app.asar>')
      const receipt = await repack({ source, dest, ...(option(args, '--out') ? { out: option(args, '--out') } : {}) })
      console.log(`[repack] OK ${dest}\n[repack] app ${receipt.appCommit?.slice(0, 9)}${receipt.appDirty ? ' (dirty)' : ''} · sha256 ${receipt.destAsarSha256.slice(0, 16)}`)
    }
  } catch (error) {
    console.error(`[repack] ${error.message}`)
    process.exit(1)
  }
}
