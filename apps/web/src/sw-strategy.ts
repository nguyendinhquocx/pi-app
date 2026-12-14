/**
 * Pure fetch/cache routing + precache policy for the service worker (UAT3 stale-bundle fix).
 *
 * The old worker served every precached URL cache-first — including `/index.html`.
 * A long-lived tab (or a navigation that resolves to `/index.html`) therefore kept
 * receiving the OLD shell and its hashed bundle forever after a deploy, even though
 * the server already served the new build: `skipWaiting`+`clients.claim` swap the
 * worker, but the already-running page JS never reloads on its own.
 *
 * Routing now:
 * - navigations and the index document: NETWORK-FIRST (fresh shell always wins),
 *   cached index only as an offline fallback;
 * - hashed precached assets: cache-first (immutable per deploy — the URL changes
 *   whenever the content does);
 * - mutable NON-hashed precached assets (`/manifest.webmanifest`, `/icon.svg`, …):
 *   stale-while-revalidate — serve the cached copy instantly but revalidate in the
 *   background, so a changed manifest/icon actually reaches clients (cache-first
 *   here pinned the first copy forever);
 * - everything else (non-GET, cross-origin, `*.ts.net` host traffic, paths outside
 *   the precache manifest): bypass — never intercepted, never stored.
 *
 * Precache policy (UAT3 review findings 2 + round-3 F1): install is all-or-nothing
 * for ESSENTIAL shell assets (the index document + hashed main-bundle JS/CSS
 * entries) AND atomic w.r.t. the live generation cache. Install NEVER writes into
 * the final (live/previous) generation cache: every asset stages into a separate
 * uniquely-named staging cache, and staging entries are promoted (copied) into the
 * final generation cache only after ALL essentials succeeded. An essential failure
 * discards staging only — the previous generation cache stays byte-intact, even
 * when the manifest (hence the final cache name) is unchanged. Non-essential
 * assets are best-effort. Navigation network responses are NEVER written into the
 * generation precache (round-3 F3): serving a fresh shell while leaving the
 * precached fallback untouched keeps shell+bundle from one consistent generation.
 * Activate cleanup (round-3 F2) deletes ONLY caches with our `lix-web-precache`
 * prefix and RETAINS the previous generation captured at install time, so tabs
 * still running the old bundle can lazy-load it offline; older generations and
 * staging leftovers may be deleted.
 */

export const CACHE_NAME_PREFIX = 'lix-web-precache'
export const INDEX_PATH = '/index.html'
/** Durable record of the previous generation captured at install time (F2). */
export const META_CACHE_NAME = `${CACHE_NAME_PREFIX}-meta`
/** Infix separating a generation cache name from its per-install staging name. */
export const STAGING_CACHE_INFIX = '-staging-'

export type SwFetchDecision = 'bypass' | 'network-first' | 'cache-first' | 'stale-while-revalidate'

export interface SwFetchInput {
  method: string
  /** Request origin (`event.request.url` origin). */
  origin: string
  selfOrigin: string
  pathname: string
  hostname: string
  /** `event.request.mode` — `'navigate'` for document loads. */
  mode: string
  precache: readonly string[]
}

export function isTailnetHostname(hostname: string): boolean {
  return hostname.endsWith('.ts.net') || hostname.endsWith('.ts.net.')
}

/** The app shell document, however the server chooses to address it. */
export function isIndexPath(pathname: string): boolean {
  return pathname === '/' || pathname === INDEX_PATH
}

/**
 * Hashed asset: the file name carries a content hash (`index-vJoIQEPE.js`), so the
 * URL is immutable per deploy and safe to serve cache-first forever. Requires a
 * `-`/`.` separator before an 8+ char hash segment followed by an extension, so
 * plain names like `manifest.webmanifest` or `icon.svg` never match.
 */
export function isHashedAssetPath(pathname: string): boolean {
  const base = pathname.slice(pathname.lastIndexOf('/') + 1)
  return /[-.][A-Za-z0-9_-]{8,}\.[^/.]+$/.test(base)
}

/** Main bundle entries: hashed JS/CSS — the code the shell cannot run without. */
export function isMainBundleEntryPath(pathname: string): boolean {
  return isHashedAssetPath(pathname) && /\.(?:js|mjs|css)$/.test(pathname)
}

/** Essential shell assets: install must not succeed unless every one is cached. */
export function isEssentialPrecachePath(pathname: string): boolean {
  return isIndexPath(pathname) || isMainBundleEntryPath(pathname)
}

export interface PrecachePartition {
  essential: string[]
  optional: string[]
}

export function partitionPrecache(precache: readonly string[]): PrecachePartition {
  const essential: string[] = []
  const optional: string[] = []
  for (const url of precache) {
    if (isEssentialPrecachePath(url)) essential.push(url)
    else optional.push(url)
  }
  return { essential, optional }
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Cache name derived from the precache manifest itself (sorted, so input order does
 * not matter). A deploy that changes any hashed bundle name gets a NEW cache name,
 * which is what lets install stage into a throwaway cache while the previous good
 * generation stays intact until the new essentials are fully cached.
 */
export function cacheNameForPrecache(precache: readonly string[]): string {
  const key = [...precache].sort().join('\n')
  return `${CACHE_NAME_PREFIX}-${fnv1aHex(key)}`
}

/** True for every cache this app owns (generations, staging, meta) — never other apps on the origin. */
export function isOurCacheName(name: string): boolean {
  return name.startsWith(CACHE_NAME_PREFIX)
}

/** Per-install staging cache name: unique per attempt so a leftover staging cache can never be reused. */
export function stagingCacheNameFor(finalCacheName: string, uniqueSuffix: string): string {
  if (!uniqueSuffix) throw new Error('staging cache requires a non-empty unique suffix')
  return `${finalCacheName}${STAGING_CACHE_INFIX}${uniqueSuffix}`
}

export function isStagingCacheName(name: string): boolean {
  return name.includes(STAGING_CACHE_INFIX)
}

export function isMetaCacheName(name: string): boolean {
  return name === META_CACHE_NAME
}

/** A deploy generation cache: ours, but neither a staging cache nor the meta record. */
export function isGenerationCacheName(name: string): boolean {
  return isOurCacheName(name) && !isStagingCacheName(name) && !isMetaCacheName(name)
}

/**
 * The previous generation to retain (F2): the most recently created generation
 * cache present at install time, excluding the incoming `current` cache itself.
 * `caches.keys()` is in creation order, so the LAST matching generation is the
 * one the outgoing worker was serving from. Null on first install (or a
 * same-manifest redeploy, where the current cache IS the previous generation).
 */
export function selectPreviousGeneration(existingAtInstall: readonly string[], current: string): string | null {
  let previous: string | null = null
  for (const name of existingAtInstall) {
    if (name !== current && isGenerationCacheName(name)) previous = name
  }
  return previous
}

export interface InstallPrecacheDeps {
  /** Add one URL to the STAGING cache only — never to the live generation cache. */
  add: (url: string) => Promise<void>
  /**
   * Drop the partially filled STAGING cache after an essential failure. Must only
   * ever delete this attempt's staging cache — never the live/previous generation.
   */
  discardPartialCache: () => Promise<void>
  /**
   * Copy staged entries into the final generation cache. Called ONLY after every
   * essential asset staged successfully; never called on essential failure.
   */
  promote: () => Promise<void>
}

export interface InstallPrecacheResult {
  /** Non-essential assets that failed; install still succeeds without them. */
  failedOptional: string[]
}

/**
 * Precache the manifest into STAGING: every URL is attempted there, but install
 * FAILS (throws, after discarding staging only) when any essential asset failed —
 * promote is never reached, so the live generation cache is byte-intact even for a
 * same-manifest redeploy. On essential success, staged entries are promoted into
 * the final cache. Optional failures are reported and tolerated. Throwing out of
 * the SW `install` handler is what keeps the old worker + old cache in charge.
 */
export async function installPrecache(
  precache: readonly string[],
  deps: InstallPrecacheDeps,
): Promise<InstallPrecacheResult> {
  const { essential, optional } = partitionPrecache(precache)
  const urls = [...essential, ...optional]
  const settled = await Promise.allSettled(urls.map((url) => deps.add(url)))
  const failedOf = (group: readonly string[]): string[] =>
    urls.filter((url, i) => group.includes(url) && settled[i].status === 'rejected')
  const failedEssential = failedOf(essential)
  if (failedEssential.length > 0) {
    await deps.discardPartialCache()
    throw new Error(`essential precache failed: ${failedEssential.join(', ')}`)
  }
  await deps.promote()
  return { failedOptional: failedOf(optional) }
}

export interface PromoteStagedCacheDeps {
  listStagedUrls: () => Promise<string[]>
  readStaged: (url: string) => Promise<unknown>
  putFinal: (url: string, value: unknown) => Promise<void>
}

/**
 * Copy every staged entry into the final generation cache (the promote step).
 * Entries are opaque here (responses in the SW, strings in tests); null reads are
 * skipped. Returns how many entries were copied. Deleting the staging cache
 * afterwards is the caller's job.
 */
export async function promoteStagedCache(deps: PromoteStagedCacheDeps): Promise<number> {
  const urls = await deps.listStagedUrls()
  let copied = 0
  for (const url of urls) {
    const value = await deps.readStaged(url)
    if (value != null) {
      await deps.putFinal(url, value)
      copied += 1
    }
  }
  return copied
}

/**
 * Navigation network-first WITHOUT poisoning the offline fallback (F3): a network
 * response is returned as-is and never written into the generation precache, so
 * the cached shell+bundle always belong to one consistent precached generation.
 * The fallback is consulted only when the network fetch itself fails; null means
 * neither network nor fallback is available (caller serves its offline response).
 */
export async function networkFirstWithFallback<T>(
  fetchNetwork: () => Promise<T>,
  matchFallback: () => Promise<T | null>,
): Promise<T | null> {
  try {
    return await fetchNetwork()
  } catch {
    return matchFallback()
  }
}

/** True when every essential asset is present in the (new) cache — activate may purge old generations only then. */
export async function hasAllEssentialCached(
  match: (url: string) => Promise<unknown>,
  precache: readonly string[],
): Promise<boolean> {
  const { essential } = partitionPrecache(precache)
  for (const url of essential) {
    if ((await match(url)) == null) return false
  }
  return true
}

export function planSwFetch(input: SwFetchInput): SwFetchDecision {
  if (input.method !== 'GET') return 'bypass'
  if (input.origin !== input.selfOrigin || isTailnetHostname(input.hostname)) return 'bypass'
  // Document loads never come from cache first: a stale shell pins the old bundle.
  if (input.mode === 'navigate' || isIndexPath(input.pathname)) return 'network-first'
  if (!input.precache.includes(input.pathname)) return 'bypass'
  // Immutable hashed assets: cache-first. Mutable non-hashed precached assets
  // (manifest, icon, …): stale-while-revalidate so updates are picked up.
  return isHashedAssetPath(input.pathname) ? 'cache-first' : 'stale-while-revalidate'
}

/**
 * Caches an activating worker must drop (F2): ONLY caches with our `lix-web-precache`
 * prefix — never every cache on the origin. The current generation, the meta
 * record, and the previous generation captured at install time are retained (the
 * previous generation stays so still-open old tabs can lazy-load their bundle
 * offline); older generations and staging leftovers are deleted.
 * `previousAtInstall`: the name captured during install, `null` when install
 * proved there was none (first install), or `undefined` when unknown (no captured
 * record) — then the most recently created other generation is retained instead.
 */
export function cachesToDelete(existing: readonly string[], current: string, previousAtInstall?: string | null): string[] {
  const previous = previousAtInstall === undefined ? selectPreviousGeneration(existing, current) : previousAtInstall
  const retain = new Set<string>([current, META_CACHE_NAME])
  if (previous != null) retain.add(previous)
  return existing.filter((name) => isOurCacheName(name) && !retain.has(name))
}
