/**
 * Registers the precache service worker in production HTTPS contexts only. Local dev and
 * plain HTTP (no secure context) skip registration — no SW to avoid stale-dev confusion, and
 * `crypto.subtle`-adjacent APIs already require HTTPS for the app to matter anyway.
 *
 * UAT3 update flow (the stale-bundle trap): installing/activating a new worker does NOT
 * reload the already-running page — a long-lived tab would keep executing the old bundle
 * indefinitely while the server serves the new one. So:
 * - `updateViaCache: 'none'` — the browser must re-fetch `/sw.js` over the network when
 *   checking for updates instead of trusting a stale HTTP-cached copy;
 * - periodic `registration.update()` checks (on focus / tab-visible, throttled, plus a
 *   slow interval for always-focused tabs);
 * - when a NEW worker takes control of this already-controlled page
 *   (`controllerchange` with a previous controller), reload exactly once so the fresh
 *   (network-first) shell and bundle take over. After a no-controller init the FIRST
 *   takeover does not reload (page already runs that bundle), but SUBSEQUENT
 *   replacements reload once — otherwise a long-lived first-install tab goes stale.
 *
 * The `controllerchange` listener is attached SYNCHRONOUSLY at module init (and
 * re-asserted at the top of `registerServiceWorker()`), capturing whether a
 * controller existed at page load BEFORE any async `register()` can resolve. A
 * worker that takes over while registration is still pending therefore still
 * triggers the reload instead of being silently missed (UAT3 review finding 4).
 *
 * Accepted first-deploy limitation (UAT3 review finding 1): a tab running the
 * PRE-fix bundle has no such listener and cannot be reached by code shipped now.
 * Its escape is one user reload/navigation — navigations are network-first in
 * the SW, so the first hard-refresh after deploy picks up the new bundle. No
 * reload loops: they cannot help a tab that never runs this code.
 */

const UPDATE_CHECK_THROTTLE_MS = 60_000
const UPDATE_CHECK_INTERVAL_MS = 30 * 60_000

export interface ControllerChangeState {
  /** A controller already existed when this page loaded. */
  hadControllerAtInit: boolean
  /** The first takeover after a no-controller init was already observed (no reload then). */
  seenFirstTakeover: boolean
  /** This handler already reloaded the page once. */
  alreadyReloaded: boolean
}

/**
 * Reload when an existing controller is replaced by a newer worker — never on the
 * first-ever activation after a no-controller init (that page already runs the
 * current bundle), but DO reload on subsequent replacements (round-3 F4: a
 * long-lived first-install tab must not stay stale forever), and never twice.
 */
export function shouldReloadOnControllerChange(state: ControllerChangeState): boolean {
  if (state.alreadyReloaded) return false
  return state.hadControllerAtInit || state.seenFirstTakeover
}

/** Build the reload-once handler for a captured pre-registration controller state. */
export function createControllerChangeHandler(hadControllerAtInit: boolean, reload: () => void): () => void {
  let seenFirstTakeover = false
  let reloaded = false
  return () => {
    if (shouldReloadOnControllerChange({ hadControllerAtInit, seenFirstTakeover, alreadyReloaded: reloaded })) {
      reloaded = true
      reload()
      return
    }
    // First takeover after a no-controller init: no reload now, but REMEMBER it —
    // the NEXT controllerchange is a real replacement and must reload once.
    if (!hadControllerAtInit) seenFirstTakeover = true
  }
}

// Captured synchronously at module init — the controller state of THIS page load,
// decided before register() is even called, let alone resolved.
const hadControllerAtInit =
  typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? !!navigator.serviceWorker.controller : false

let controllerListenerAttached = false

/** Attach the controllerchange→reload listener exactly once, synchronously. */
export function attachControllerChangeReload(): void {
  if (controllerListenerAttached) return
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  controllerListenerAttached = true
  navigator.serviceWorker.addEventListener(
    'controllerchange',
    createControllerChangeHandler(hadControllerAtInit, () => location.reload()),
  )
}

// Attach at module init so no controllerchange during registration is missed.
attachControllerChangeReload()

export function registerServiceWorker(): void {
  // Synchronous, before the load listener and register() below: a takeover that
  // happens while registration is pending must still reload this page.
  attachControllerChangeReload()
  if (!('serviceWorker' in navigator)) return
  if (location.protocol !== 'https:') return
  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((registration) => {
        let lastCheck = 0
        const checkForUpdate = (): void => {
          const now = Date.now()
          if (now - lastCheck < UPDATE_CHECK_THROTTLE_MS) return
          lastCheck = now
          void registration.update().catch(() => {
            /* offline or transient failure — the next check retries */
          })
        }
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') checkForUpdate()
        })
        window.addEventListener('focus', checkForUpdate)
        window.setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS)
      })
      .catch(() => {
        /* SW is a progressive enhancement; the app works without it */
      })
  })
}
