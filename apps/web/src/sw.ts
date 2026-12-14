/**
 * Service worker (spec T3 + UAT3 stale-bundle fix): precache hashed assets for
 * offline; NEVER serve the shell document cache-first. Routing/precache policy
 * lives in the pure `sw-strategy.ts` module (unit-tested); this file only wires
 * it to the SW globals:
 * - install: precache the manifest into a uniquely-named STAGING cache, then
 *   promote (copy) into the final generation cache ONLY after every essential
 *   asset (index + hashed main-bundle JS/CSS) succeeded (round-3 F1). Install
 *   NEVER writes into the live/previous generation cache, so an essential
 *   failure discards staging only and FAILS install with the previous cache
 *   byte-intact — including a same-manifest redeploy. Optional assets are
 *   best-effort. The previous generation present at install time is captured
 *   (SW scope + a small meta cache) for activate retention (F2). Success ends
 *   with skipWaiting;
 * - activate: ONLY our `lix-web-precache*` caches are ever deleted, and the
 *   captured previous generation is RETAINED so still-open old tabs can
 *   lazy-load their bundle offline; older generations/staging leftovers go.
 *   Purge runs ONLY once every essential asset is confirmed in the new cache
 *   (defence in depth behind the install gate), then clients.claim;
 * - fetch: bypass non-GET / cross-origin / `*.ts.net` / unprecached paths;
 *   navigations are network-first with the precached generation index as the
 *   offline fallback — network responses are NEVER written into the precache
 *   (F3), so the fallback shell+bundle always match one generation; hashed
 *   precached assets are cache-first; mutable non-hashed precached assets
 *   (manifest, icon) are stale-while-revalidate.
 *
 * Accepted first-deploy limitation (UAT3 review finding 1): a tab already running
 * the PRE-fix bundle has no `controllerchange` listener, and no code shipped now
 * can be executed by that old bundle — that exact tab cannot be made to reload
 * itself. The escape is one reload/navigation by the user: navigations here are
 * network-first, so the first hard-refresh (or any navigation) after deploy
 * fetches the new shell+bundle, whose listener then keeps the tab current.
 * Do NOT add reload loops chasing pre-fix tabs.
 */
/// <reference lib="webworker" />
import {
  INDEX_PATH,
  META_CACHE_NAME,
  cacheNameForPrecache,
  cachesToDelete,
  hasAllEssentialCached,
  installPrecache,
  networkFirstWithFallback,
  planSwFetch,
  promoteStagedCache,
  selectPreviousGeneration,
  stagingCacheNameFor,
} from './sw-strategy'

declare const __PRECACHE__: string[]

const sw = self as unknown as ServiceWorkerGlobalScope
const PRECACHE = __PRECACHE__ as readonly string[]
// Derived from the manifest: a deploy that renames any hashed bundle gets a new
// final cache name, leaving the previous good generation untouched until activate.
const CACHE_NAME = cacheNameForPrecache(PRECACHE)
const META_KEY = 'https://lix-web-meta.invalid/previous-generation'

function uniqueStagingSuffix(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID()
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// Previous generation captured during THIS worker's install — SW-scope copy of
// the durable meta record, so activate can retain it in the common same-lifetime
// path without re-reading storage. `undefined` until install captures it.
let previousGenerationAtInstall: string | null | undefined

async function capturePreviousGeneration(): Promise<string | null> {
  const existing = await caches.keys()
  const previous = selectPreviousGeneration(existing, CACHE_NAME)
  previousGenerationAtInstall = previous
  try {
    const meta = await caches.open(META_CACHE_NAME)
    await meta.put(
      META_KEY,
      new Response(JSON.stringify({ current: CACHE_NAME, previous }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    )
  } catch {
    // Scope variable still backs activate when it follows in this lifetime.
  }
  return previous
}

async function readPersistedPreviousGeneration(): Promise<string | null | undefined> {
  try {
    const meta = await caches.open(META_CACHE_NAME)
    const stored = await meta.match(META_KEY)
    if (!stored) return undefined
    const data: unknown = await stored.json()
    if (data && typeof data === 'object') {
      const record = data as { current?: unknown; previous?: unknown }
      if (record.current === CACHE_NAME && (typeof record.previous === 'string' || record.previous === null)) {
        return record.previous
      }
    }
  } catch {
    // Fall through: activate's policy then retains the newest other generation.
  }
  return undefined
}

sw.addEventListener('install', (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      // Capture BEFORE staging/promote so the snapshot names the generation the
      // outgoing worker is serving (F2 retention), never this attempt's caches.
      await capturePreviousGeneration()
      // Stage into a uniquely-named cache that is never the live generation —
      // a same-manifest redeploy must not overwrite/partially-fill the cache
      // still-open tabs are using (F1). Promote copies into the final cache
      // only after ALL essentials staged successfully.
      const stagingName = stagingCacheNameFor(CACHE_NAME, uniqueStagingSuffix())
      const staging = await caches.open(stagingName)
      try {
        await installPrecache(PRECACHE, {
          add: (url) => staging.add(new Request(url, { cache: 'reload' })),
          discardPartialCache: async () => {
            await caches.delete(stagingName)
          },
          promote: async () => {
            const finalCache = await caches.open(CACHE_NAME)
            await promoteStagedCache({
              listStagedUrls: async () => (await staging.keys()).map((req) => req.url),
              readStaged: (url) => staging.match(url),
              putFinal: (url, value) => finalCache.put(url, value as Response),
            })
            await caches.delete(stagingName)
          },
        })
      } catch (error) {
        // Install failed (essential or promote): staging is already discarded
        // or removed; make sure no partially-promoted attempt leaks staging.
        await caches.delete(stagingName).catch(() => undefined)
        throw error
      }
      await sw.skipWaiting()
    })(),
  )
})

sw.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      // Purge older generations only after the new essentials are fully cached.
      // Unreachable when the install gate held; if it ever trips, ALL caches are
      // retained instead of stranding clients on a broken shell.
      const cache = await caches.open(CACHE_NAME)
      const ready = await hasAllEssentialCached((url) => cache.match(url), PRECACHE)
      if (!ready) return
      // Retain the generation captured at install (scope first, then the durable
      // meta record) so still-open old tabs can lazy-load their bundle offline.
      const previous =
        previousGenerationAtInstall !== undefined
          ? previousGenerationAtInstall
          : await readPersistedPreviousGeneration()
      const existing = await caches.keys()
      await Promise.allSettled(cachesToDelete(existing, CACHE_NAME, previous).map((name) => caches.delete(name)))
      await sw.clients.claim()
    })(),
  )
})

// Page-driven activation (sw-register posts this when a waiting worker is found).
sw.addEventListener('message', (event: ExtendableMessageEvent) => {
  if (event.data && (event.data as { type?: unknown }).type === 'SKIP_WAITING') {
    void sw.skipWaiting()
  }
})

sw.addEventListener('fetch', (event: FetchEvent) => {
  const req = event.request
  const url = new URL(req.url)
  const decision = planSwFetch({
    method: req.method,
    origin: url.origin,
    selfOrigin: self.location.origin,
    pathname: url.pathname,
    hostname: url.hostname,
    mode: req.mode,
    precache: PRECACHE,
  })
  if (decision === 'bypass') return
  if (decision === 'network-first') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME)
        // NEVER cache.put the network index here (F3): a fresh shell written into
        // this generation's precache could reference a hashed bundle that a failed
        // install never staged, poisoning the offline fallback. Serve the network
        // response as-is; offline, the precached generation shell is served.
        const resolved = await networkFirstWithFallback<Response>(
          () => fetch(req),
          async () => (await cache.match(INDEX_PATH)) ?? null,
        )
        return resolved ?? new Response('offline', { status: 503, headers: { 'Content-Type': 'text/plain' } })
      })(),
    )
    return
  }
  if (decision === 'stale-while-revalidate') {
    // Mutable non-hashed precached assets (manifest, icon, …): serve the cached
    // copy immediately, revalidate in the background so the NEXT read is fresh.
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME)
        const cached = await cache.match(url.pathname)
        const revalidate = (async () => {
          const fresh = await fetch(req)
          if (fresh.ok) await cache.put(url.pathname, fresh.clone())
          return fresh
        })()
        if (cached) {
          event.waitUntil(revalidate.catch(() => undefined))
          return cached
        }
        try {
          return await revalidate
        } catch {
          return new Response('offline', { status: 503, headers: { 'Content-Type': 'text/plain' } })
        }
      })(),
    )
    return
  }
  // cache-first (precached hashed assets)
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      const cached = await cache.match(url.pathname)
      if (cached) return cached
      return fetch(req)
    })(),
  )
})
