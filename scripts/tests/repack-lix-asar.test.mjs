import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { repack } from '../repack-lix-asar.mjs'

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'))
let asar
try {
  asar = require('@electron/asar')
} catch {
  asar = null
}

const put = (root, file, text) => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), text)
}

describe('repack-lix-asar', { skip: asar ? false : '@electron/asar not installed' }, () => {
  let work
  let source
  const pkg = JSON.stringify({ name: 'app', dependencies: { left: '1.0.0' } })

  before(async () => {
    work = mkdtempSync(join(tmpdir(), 'repack-test-'))
    const app = join(work, 'old')
    put(app, 'package.json', pkg)
    put(app, 'out/main/index.js', 'old main')
    put(app, 'out/main/stale.js', 'gone after repack')
    put(app, 'node_modules/@earendil-works/pi-ai/package.json', '{"version":"9.9.9"}')
    put(app, 'node_modules/@earendil-works/pi-ai/dist/index.js', 'sdk bytes')
    put(app, 'node_modules/native/addon.node', 'native bytes')
    source = join(work, 'src', 'app.asar')
    mkdirSync(dirname(source), { recursive: true })
    await asar.createPackageWithOptions(app, source, { unpack: '**/*.node' })
    put(join(work, 'out'), 'main/index.js', 'new main')
    put(work, 'package.json', pkg)
  })

  after(() => rmSync(work, { recursive: true, force: true }))

  it('replaces out/, keeps the SDK and unpacked files, and records provenance', async () => {
    const dest = join(work, 'dest', 'app.asar')
    const receipt = await repack({ source, dest, out: join(work, 'out'), packageJson: join(work, 'package.json') })
    assert.equal(asar.extractFile(dest, join('out', 'main', 'index.js')).toString(), 'new main')
    assert.ok(!asar.listPackage(dest).some((file) => file.endsWith('stale.js')))
    assert.equal(asar.extractFile(dest, join('node_modules', '@earendil-works', 'pi-ai', 'dist', 'index.js')).toString(), 'sdk bytes')
    assert.ok(existsSync(join(`${dest}.unpacked`, 'node_modules', 'native', 'addon.node')))
    assert.equal(receipt.sdk['@earendil-works/pi-ai'].version, '9.9.9')
    assert.equal(receipt.sdk['@earendil-works/pi-ai'].files, 2)
    assert.equal(JSON.parse(readFileSync(`${dest}.provenance.json`, 'utf8')).destAsarSha256, receipt.destAsarSha256)
    assert.ok(asar.extractFile(dest, join('out', 'build-provenance.json')).length > 0)
  })

  it('refuses when runtime dependencies differ, and never overwrites the source', async () => {
    put(work, 'drift/package.json', JSON.stringify({ dependencies: { left: '2.0.0' } }))
    const options = { source, dest: join(work, 'drift', 'app.asar'), out: join(work, 'out'), packageJson: join(work, 'drift', 'package.json') }
    await assert.rejects(repack(options), /dependencies differ.*left/)
    assert.ok(!existsSync(options.dest))
    await assert.rejects(repack({ ...options, dest: source }), /must differ/)
  })
})
