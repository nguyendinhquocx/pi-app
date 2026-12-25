import { base64UrlDecode, base64UrlEncode } from '@shared/remote'
import { generateKeyPair, keyPairFromPrivate } from '@shared/remote/crypto'

/** Guest identities are tab-independent but never share the paired-device IndexedDB namespace. */
const GUEST_KEY_PREFIX = 'li-web-guest-key:'

export type GuestDeviceKey = { priv: string; pub: string }
export type GuestKeyStorage = Pick<Storage, 'getItem' | 'setItem'>

/** Reuse a host-specific ephemeral identity across reloads without creating a paired device. */
export function getOrCreateGuestKey(hostId: string, storage: GuestKeyStorage = localStorage): GuestDeviceKey {
  const key = `${GUEST_KEY_PREFIX}${encodeURIComponent(hostId)}`
  try {
    const raw = storage.getItem(key)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GuestDeviceKey>
      if (typeof parsed.priv === 'string' && typeof parsed.pub === 'string') {
        // Re-derive the public key from the private key so corrupted/stale localStorage
        // cannot make the client send a mismatched static identity.
        const pair = keyPairFromPrivate(base64UrlDecode(parsed.priv))
        const device = { priv: base64UrlEncode(pair.priv), pub: base64UrlEncode(pair.pub) }
        storage.setItem(key, JSON.stringify(device))
        return device
      }
    }
  } catch {
    // Invalid local state is replaced below. If storage itself is unavailable, the write
    // will throw and surface a useful error rather than silently claiming reload support.
  }
  const pair = generateKeyPair()
  const device = { priv: base64UrlEncode(pair.priv), pub: base64UrlEncode(pair.pub) }
  storage.setItem(key, JSON.stringify(device))
  return device
}
