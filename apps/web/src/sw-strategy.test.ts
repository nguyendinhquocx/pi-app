/**
 * @vitest-environment-options { "url": "https://li.quoc.app/" }
 */
import { describe, expect, it, vi } from 'vitest'
import {
  CACHE_NAME_PREFIX,
  INDEX_PATH,
  META_CACHE_NAME,
  cacheNameForPrecache,
  cachesToDelete,
  hasAllEssentialCached,
  installPrecache,
  isEssentialPrecachePath,
  isGenerationCacheName,
  isHashedAssetPath,
  isIndexPath,
  isOurCacheName,
  isStagingCacheName,
  isTailnetHostname,
  networkFirstWithFallback,
  partitionPrecache,
  planSwFetch,
  promoteStagedCache,
  selectPreviousGeneration,
  stagingCacheNameFor,
  type SwFetchInput,
} from './sw-strategy'
import { createControllerChangeHandler, shouldReloadOnControllerChange } from './sw-register'

/**
 * UAT3 stale-bundle trap: the pre-fix worker served the precached shell
 * (`/index.html`) cache-first, so a deploy could never reach a tab whose SW had
 * cached the old index+bundle. The shell must be network-first; only hashed
 * assets may be cache-first; mutable non-hashed precached assets revalidate.
 */

const PRECACHE = [
  '/index.html',
  '/assets/index-vJoIQEPE.js',
  '/assets/index-BgTMgi2p.css',
  '/assets/logo-AbCd1234.png',
  '/manifest.webmanifest',
  '/icon.svg',
]

function input(overrides: Partial<SwFetchInput> = {}): SwFetchInput {
  return {
    method: 'GET',
    origin: 'https://li.quoc.app',
    selfOrigin: 'https://li.quoc.app',
    pathname: '/assets/index-vJoIQEPE.js',
    hostname: 'li.quoc.app',
    mode: 'cors',
    precache: PRECACHE,
    ...overrides,
  }
}

describe('planSwFetch', () => {
  it('navigations are network-first — "/" is not in the precache manifest yet still fresh', () => {
    expect(planSwFetch(input({ pathname: '/', mode: 'navigate' }))).toBe('network-first')
  })

  it('the index document is network-first even though it IS precached (the old trap)', () => {
    expect(PRECACHE).toContain(INDEX_PATH)
    expect(planSwFetch(input({ pathname: INDEX_PATH, mode: 'cors' }))).toBe('network-first')
    expect(planSwFetch(input({ pathname: INDEX_PATH, mode: 'navigate' }))).toBe('network-first')
  })

  it('any navigation-mode request is network-first, never cache-first', () => {
    expect(planSwFetch(input({ pathname: '/assets/index-vJoIQEPE.js', mode: 'navigate' }))).toBe('network-first')
  })

  it('precached hashed assets are cache-first', () => {
    expect(planSwFetch(input({ pathname: '/assets/index-vJoIQEPE.js' }))).toBe('cache-first')
    expect(planSwFetch(input({ pathname: '/assets/index-BgTMgi2p.css' }))).toBe('cache-first')
    expect(planSwFetch(input({ pathname: '/assets/logo-AbCd1234.png' }))).toBe('cache-first')
  })

  it('mutable non-hashed precached assets are stale-while-revalidate, NOT cache-first forever', () => {
    expect(planSwFetch(input({ pathname: '/manifest.webmanifest' }))).toBe('stale-while-revalidate')
    expect(planSwFetch(input({ pathname: '/icon.svg' }))).toBe('stale-while-revalidate')
  })

  it('unprecached pathnames bypass even when they look hashed/mutable', () => {
    expect(planSwFetch(input({ pathname: '/robots.txt' }))).toBe('bypass')
    expect(planSwFetch(input({ pathname: '/assets/older-bundle.js' }))).toBe('bypass')
  })

  it('bypasses non-GET, cross-origin and tailnet', () => {
    expect(planSwFetch(input({ method: 'POST' }))).toBe('bypass')
    expect(planSwFetch(input({ origin: 'https://evil.example', hostname: 'evil.example' }))).toBe('bypass')
    expect(planSwFetch(input({ origin: 'https://host.ts.net', hostname: 'host.ts.net' }))).toBe('bypass')
  })

  it('tailnet hostnames match with and without the trailing dot', () => {
    expect(isTailnetHostname('laptop.tail-scale.ts.net')).toBe(true)
    expect(isTailnetHostname('laptop.ts.net.')).toBe(true)
    expect(isTailnetHostname('li.quoc.app')).toBe(false)
    expect(isTailnetHostname('ts.net.evil.example')).toBe(false)
  })

  it('isIndexPath covers both spellings of the shell document', () => {
    expect(isIndexPath('/')).toBe(true)
    expect(isIndexPath('/index.html')).toBe(true)
    expect(isIndexPath('/index.html.bak')).toBe(false)
    expect(isIndexPath('/assets/index.html')).toBe(false)
  })
})

describe('hashed / essential classification', () => {
  it('hashed assets carry an 8+ char hash segment before the extension', () => {
    expect(isHashedAssetPath('/assets/index-vJoIQEPE.js')).toBe(true)
    expect(isHashedAssetPath('/assets/logo-AbCd1234.png')).toBe(true)
    expect(isHashedAssetPath('/manifest.webmanifest')).toBe(false)
    expect(isHashedAssetPath('/icon.svg')).toBe(false)
    expect(isHashedAssetPath('/index.html')).toBe(false)
    expect(isHashedAssetPath('/assets/plain.js')).toBe(false)
    expect(isHashedAssetPath('/assets/chunk-abc123.js')).toBe(false)
  })

  it('essential = index document + hashed main-bundle JS/CSS only', () => {
    expect(isEssentialPrecachePath('/index.html')).toBe(true)
    expect(isEssentialPrecachePath('/assets/index-vJoIQEPE.js')).toBe(true)
    expect(isEssentialPrecachePath('/assets/index-BgTMgi2p.css')).toBe(true)
    expect(isEssentialPrecachePath('/assets/logo-AbCd1234.png')).toBe(false)
    expect(isEssentialPrecachePath('/manifest.webmanifest')).toBe(false)
    expect(isEssentialPrecachePath('/icon.svg')).toBe(false)
  })

  it('partitionPrecache splits the manifest into essential and optional', () => {
    expect(partitionPrecache(PRECACHE)).toEqual({
      essential: ['/index.html', '/assets/index-vJoIQEPE.js', '/assets/index-BgTMgi2p.css'],
      optional: ['/assets/logo-AbCd1234.png', '/manifest.webmanifest', '/icon.svg'],
    })
  })
})

describe('cacheNameForPrecache', () => {
  it('is deterministic and order-insensitive', () => {
    expect(cacheNameForPrecache(PRECACHE)).toBe(cacheNameForPrecache(PRECACHE))
    expect(cacheNameForPrecache([...PRECACHE].reverse())).toBe(cacheNameForPrecache(PRECACHE))
  })

  it('changes when a hashed bundle name changes (new deploy stages separately)', () => {
    const next = PRECACHE.map((p) => (p.includes('vJoIQEPE') ? '/assets/index-NEWBUNDLE.js' : p))
    expect(cacheNameForPrecache(next)).not.toBe(cacheNameForPrecache(PRECACHE))
  })

  it('never collides with the old fixed generation names', () => {
    const name = cacheNameForPrecache(PRECACHE)
    expect(name.startsWith(`${CACHE_NAME_PREFIX}-`)).toBe(true)
    expect(name).not.toBe('lix-web-precache-v2')
    expect(name).not.toBe('lix-web-precache')
  })
})

describe('installPrecache', () => {
  function fakeInstall(failUrls: ReadonlySet<string>) {
    // Previous good generation — must survive a failed install untouched.
    const previousGood = new Map([
      ['/index.html', 'OLD INDEX'],
      ['/assets/index-vJoIQEPE.js', 'OLD JS'],
    ])
    const staging = new Map<string, string>()
    const finalSeen = new Map<string, string>()
    let discarded = false
    let promoted = false
    return {
      previousGood,
      staging,
      finalSeen,
      wasDiscarded: () => discarded,
      wasPromoted: () => promoted,
      deps: {
        add: async (url: string) => {
          if (failUrls.has(url)) throw new Error(`fetch failed: ${url}`)
          staging.set(url, `NEW:${url}`)
        },
        discardPartialCache: async () => {
          discarded = true
          staging.clear()
        },
        promote: async () => {
          promoted = true
          await promoteStagedCache({
            listStagedUrls: async () => [...staging.keys()],
            readStaged: async (url) => staging.get(url) ?? null,
            putFinal: async (url, value) => {
              finalSeen.set(url, value as string)
            },
          })
          staging.clear()
        },
      },
    }
  }

  it('essential failure: install throws, staging is discarded, previous good cache survives', async () => {
    const fake = fakeInstall(new Set(['/assets/index-vJoIQEPE.js']))
    await expect(installPrecache(PRECACHE, fake.deps)).rejects.toThrow(/index-vJoIQEPE/)
    expect(fake.wasDiscarded()).toBe(true)
    expect(fake.wasPromoted()).toBe(false)
    expect(fake.staging.size).toBe(0)
    expect([...fake.previousGood.entries()]).toEqual([
      ['/index.html', 'OLD INDEX'],
      ['/assets/index-vJoIQEPE.js', 'OLD JS'],
    ])
  })

  it('index failure is essential too', async () => {
    const fake = fakeInstall(new Set(['/index.html']))
    await expect(installPrecache(PRECACHE, fake.deps)).rejects.toThrow(/\/index\.html/)
    expect(fake.wasDiscarded()).toBe(true)
    expect(fake.wasPromoted()).toBe(false)
    expect(fake.previousGood.get('/index.html')).toBe('OLD INDEX')
  })

  it('non-essential failure: install still succeeds and reports the optional failures', async () => {
    const fake = fakeInstall(new Set(['/icon.svg', '/manifest.webmanifest']))
    const result = await installPrecache(PRECACHE, fake.deps)
    expect(result.failedOptional.sort()).toEqual(['/icon.svg', '/manifest.webmanifest'])
    expect(fake.wasDiscarded()).toBe(false)
    expect(fake.wasPromoted()).toBe(true)
    expect(fake.finalSeen.get('/assets/index-vJoIQEPE.js')).toBe('NEW:/assets/index-vJoIQEPE.js')
    expect(fake.staging.size).toBe(0)
  })

  it('all-success installs everything with no failures', async () => {
    const fake = fakeInstall(new Set())
    const result = await installPrecache(PRECACHE, fake.deps)
    expect(result.failedOptional).toEqual([])
    expect(fake.wasPromoted()).toBe(true)
    expect(fake.finalSeen.size).toBe(PRECACHE.length)
  })
})

describe('install atomicity — same-manifest redeploy, sentinel final cache (round-3 F1)', () => {
  // The final generation cache PRE-EXISTS with sentinel entries because the
  // manifest (hence cache name) is unchanged — the exact case where writing
  // straight into it corrupted the live generation on a failed install.
  function fakeCacheStorage(failUrls: ReadonlySet<string>) {
    const finalName = cacheNameForPrecache(PRECACHE)
    const stagingName = stagingCacheNameFor(finalName, 'attempt-1')
    const sentinel = new Map([
      ['/index.html', 'SENTINEL INDEX'],
      ['/assets/index-vJoIQEPE.js', 'SENTINEL JS'],
      ['/assets/index-BgTMgi2p.css', 'SENTINEL CSS'],
      ['/sentinel-only.txt', 'KEEP ME'],
    ])
    const stores = new Map<string, Map<string, string>>([[finalName, new Map(sentinel)]])
    const open = (name: string): Map<string, string> => {
      if (!stores.has(name)) stores.set(name, new Map())
      return stores.get(name) as Map<string, string>
    }
    let promoteCalls = 0
    return {
      finalName,
      stagingName,
      sentinel,
      stores,
      promoteCalls: () => promoteCalls,
      deps: {
        add: async (url: string) => {
          if (failUrls.has(url)) throw new Error(`fetch failed: ${url}`)
          open(stagingName).set(url, `STAGED:${url}`)
        },
        discardPartialCache: async () => {
          stores.delete(stagingName)
        },
        promote: async () => {
          promoteCalls += 1
          const staging = open(stagingName)
          const finalCache = open(finalName)
          await promoteStagedCache({
            listStagedUrls: async () => [...staging.keys()],
            readStaged: async (url) => staging.get(url) ?? null,
            putFinal: async (url, value) => {
              finalCache.set(url, value as string)
            },
          })
          stores.delete(stagingName)
        },
      },
    }
  }

  it('essential fetch fails mid-install: final cache byte-intact, staging discarded, promote never runs', async () => {
    const fake = fakeCacheStorage(new Set(['/assets/index-BgTMgi2p.css']))
    await expect(installPrecache(PRECACHE, fake.deps)).rejects.toThrow(/index-BgTMgi2p/)
    expect(fake.promoteCalls()).toBe(0)
    expect(fake.stores.has(fake.stagingName)).toBe(false)
    expect([...(fake.stores.get(fake.finalName) as Map<string, string>).entries()]).toEqual([...fake.sentinel.entries()])
  })

  it('all essentials succeed: staged entries are promoted over the sentinel entries, staging removed', async () => {
    const fake = fakeCacheStorage(new Set())
    await installPrecache(PRECACHE, fake.deps)
    expect(fake.promoteCalls()).toBe(1)
    expect(fake.stores.has(fake.stagingName)).toBe(false)
    const finalCache = fake.stores.get(fake.finalName) as Map<string, string>
    expect(finalCache.get('/index.html')).toBe('STAGED:/index.html')
    expect(finalCache.get('/assets/index-vJoIQEPE.js')).toBe('STAGED:/assets/index-vJoIQEPE.js')
    expect(finalCache.get('/assets/index-BgTMgi2p.css')).toBe('STAGED:/assets/index-BgTMgi2p.css')
  })

  it('staging names are unique per attempt, ours, and never a generation cache', () => {
    const finalName = cacheNameForPrecache(PRECACHE)
    const a = stagingCacheNameFor(finalName, 'attempt-a')
    const b = stagingCacheNameFor(finalName, 'attempt-b')
    expect(a).not.toBe(finalName)
    expect(a).not.toBe(b)
    expect(a.startsWith(`${finalName}-staging-`)).toBe(true)
    expect(isStagingCacheName(a)).toBe(true)
    expect(isOurCacheName(a)).toBe(true)
    expect(isGenerationCacheName(a)).toBe(false)
    expect(() => stagingCacheNameFor(finalName, '')).toThrow(/unique suffix/)
  })
})

describe('hasAllEssentialCached (activate purge gate)', () => {
  const matchFrom =
    (store: ReadonlyMap<string, string>) =>
    async (url: string): Promise<string | undefined> =>
      store.get(url)

  it('true when every essential is cached, even if an optional asset is missing', async () => {
    const store = new Map(PRECACHE.filter((p) => p !== '/icon.svg').map((p) => [p, 'x']))
    expect(await hasAllEssentialCached(matchFrom(store), PRECACHE)).toBe(true)
  })

  it('false when the index or a bundle entry is missing — old caches must be retained', async () => {
    const noIndex = new Map(PRECACHE.filter((p) => p !== '/index.html').map((p) => [p, 'x']))
    const noBundle = new Map(PRECACHE.filter((p) => !p.endsWith('.css')).map((p) => [p, 'x']))
    expect(await hasAllEssentialCached(matchFrom(noIndex), PRECACHE)).toBe(false)
    expect(await hasAllEssentialCached(matchFrom(noBundle), PRECACHE)).toBe(false)
  })
})

describe('activate cleanup — prefix-only, retain previous generation (round-3 F2)', () => {
  const current = cacheNameForPrecache(PRECACHE)
  const olderGen = 'lix-web-precache-aaaa1111'
  const previousGen = 'lix-web-precache-bbbb2222'
  const stagingLeftover = stagingCacheNameFor(current, 'leftover')

  it('retains the captured previous generation, deletes older ours + staging leftovers, never foreign caches', () => {
    const existing = [olderGen, previousGen, current, stagingLeftover, META_CACHE_NAME, 'other-app-cache', 'firebase-messaging']
    expect(cachesToDelete(existing, current, previousGen)).toEqual([olderGen, stagingLeftover])
  })

  it('previous=null (first install, proven at install): every other OUR cache goes, foreign + meta stay', () => {
    const existing = [olderGen, current, META_CACHE_NAME, 'other-app-cache']
    expect(cachesToDelete(existing, current, null)).toEqual([olderGen])
  })

  it('previous unknown (undefined): falls back to retaining the newest other generation', () => {
    const newerGen = 'lix-web-precache-cccc3333'
    expect(cachesToDelete([olderGen, current, newerGen], current)).toEqual([olderGen])
  })

  it('keeps the current cache and deletes nothing when only it (and meta) exist', () => {
    expect(cachesToDelete([current], current)).toEqual([])
    expect(cachesToDelete([current, META_CACHE_NAME], current, null)).toEqual([])
    expect(cachesToDelete([], current)).toEqual([])
  })
})

describe('selectPreviousGeneration', () => {
  const current = cacheNameForPrecache(PRECACHE)
  const gen1 = 'lix-web-precache-aaaa1111'
  const gen2 = 'lix-web-precache-bbbb2222'

  it('returns the most recently created generation other than current (keys() creation order)', () => {
    expect(selectPreviousGeneration([gen1, gen2, current], current)).toBe(gen2)
    expect(selectPreviousGeneration([gen1, current], current)).toBe(gen1)
  })

  it('ignores staging, meta and foreign caches', () => {
    const staging = stagingCacheNameFor(current, 'attempt-9')
    expect(selectPreviousGeneration(['other-app-cache', gen1, META_CACHE_NAME, staging, current], current)).toBe(gen1)
  })

  it('null on first install and on same-manifest redeploy (current IS the previous generation)', () => {
    expect(selectPreviousGeneration([], current)).toBeNull()
    expect(selectPreviousGeneration([current], current)).toBeNull()
    expect(selectPreviousGeneration([stagingCacheNameFor(current, 'x'), META_CACHE_NAME], current)).toBeNull()
  })
})

describe('navigation network-first never poisons the offline fallback (round-3 F3)', () => {
  it('deploy-new-index + failed bundle install + offline: old CONSISTENT shell+bundle served', async () => {
    // Precached generation (the last fully-installed deploy). Its index pins the
    // OLD hashed bundle, which IS in the same cache — a consistent pair.
    const precacheGen = new Map([
      ['/index.html', 'OLD INDEX -> /assets/index-OLDHASH1.js'],
      ['/assets/index-OLDHASH1.js', 'OLD JS'],
    ])
    const before = [...precacheGen.entries()]
    const matchFallback = async (): Promise<string | null> => precacheGen.get('/index.html') ?? null

    // Online navigation after a new deploy whose bundle install FAILED: the new
    // shell is served for this request, but must NOT be written into the precache
    // (it references /assets/index-NEWHASH.js, which was never staged).
    const online = await networkFirstWithFallback(async () => 'NEW INDEX -> /assets/index-NEWHASH.js', matchFallback)
    expect(online).toBe('NEW INDEX -> /assets/index-NEWHASH.js')
    expect([...precacheGen.entries()]).toEqual(before)
    expect(precacheGen.has('/assets/index-NEWHASH.js')).toBe(false)

    // Offline now: fallback is the OLD consistent shell, whose bundle is cached.
    const offline = await networkFirstWithFallback(
      async (): Promise<string> => {
        throw new Error('offline')
      },
      matchFallback,
    )
    expect(offline).toBe('OLD INDEX -> /assets/index-OLDHASH1.js')
    expect(precacheGen.get('/assets/index-OLDHASH1.js')).toBe('OLD JS')
  })

  it('offline with no precached fallback resolves null (caller serves 503)', async () => {
    const resolved = await networkFirstWithFallback<string>(
      async () => {
        throw new Error('offline')
      },
      async () => null,
    )
    expect(resolved).toBeNull()
  })
})

describe('shouldReloadOnControllerChange', () => {
  it('reloads exactly once when a new worker replaces the page controller', () => {
    expect(shouldReloadOnControllerChange({ hadControllerAtInit: true, seenFirstTakeover: false, alreadyReloaded: false })).toBe(true)
    expect(shouldReloadOnControllerChange({ hadControllerAtInit: true, seenFirstTakeover: false, alreadyReloaded: true })).toBe(false)
  })

  it('never reloads on first-ever activation (page already runs the current bundle)', () => {
    expect(shouldReloadOnControllerChange({ hadControllerAtInit: false, seenFirstTakeover: false, alreadyReloaded: false })).toBe(false)
  })

  it('DOES reload on subsequent replacements after a no-controller init (round-3 F4)', () => {
    expect(shouldReloadOnControllerChange({ hadControllerAtInit: false, seenFirstTakeover: true, alreadyReloaded: false })).toBe(true)
    expect(shouldReloadOnControllerChange({ hadControllerAtInit: false, seenFirstTakeover: true, alreadyReloaded: true })).toBe(false)
  })
})

describe('createControllerChangeHandler', () => {
  it('reloads once when a controller existed at capture time', () => {
    const reload = vi.fn()
    const handler = createControllerChangeHandler(true, reload)
    handler()
    handler()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('two-event chain after no-controller init: first takeover no reload, second reloads once, third does not (F4)', () => {
    const reload = vi.fn()
    const handler = createControllerChangeHandler(false, reload)
    handler()
    expect(reload).not.toHaveBeenCalled()
    handler()
    expect(reload).toHaveBeenCalledTimes(1)
    handler()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('controllerchange during pending registration (finding 4)', () => {
  it('listener attached at module init reloads even before register() resolves', async () => {
    vi.resetModules()
    const listeners: Array<() => void> = []
    let resolveRegister: (registration: { update: () => Promise<void> }) => void = () => {}
    const pendingRegistration = new Promise<{ update: () => Promise<void> }>((resolve) => {
      resolveRegister = resolve
    })
    const fakeServiceWorker = {
      controller: { scriptURL: 'https://li.quoc.app/sw.js' },
      addEventListener: (_type: string, fn: () => void) => {
        listeners.push(fn)
      },
      register: vi.fn(() => pendingRegistration),
    }
    Object.defineProperty(navigator, 'serviceWorker', { value: fakeServiceWorker, configurable: true })
    // jsdom makes Location.reload non-configurable; swap window.location wholesale.
    const originalLocation = window.location
    const reload = vi.fn()
    Object.defineProperty(window, 'location', {
      value: { protocol: 'https:', reload },
      configurable: true,
    })
    try {
      const mod = await import('./sw-register')
      // Attached synchronously at module init — before registerServiceWorker()/register().
      expect(listeners).toHaveLength(1)
      mod.registerServiceWorker()
      window.dispatchEvent(new Event('load'))
      expect(fakeServiceWorker.register).toHaveBeenCalledWith('/sw.js', { updateViaCache: 'none' })

      // Registration is STILL pending; the new worker takes over now.
      for (const fn of listeners) fn()
      expect(reload).toHaveBeenCalledTimes(1)
      // Reload-once: a second controllerchange must not reload again.
      for (const fn of listeners) fn()
      expect(reload).toHaveBeenCalledTimes(1)

      resolveRegister({ update: () => Promise.resolve() })
      await pendingRegistration
    } finally {
      Object.defineProperty(window, 'location', { value: originalLocation, configurable: true })
      delete (navigator as { serviceWorker?: unknown }).serviceWorker
      vi.resetModules()
    }
  })
})
