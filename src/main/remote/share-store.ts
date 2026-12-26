import { createHash, randomBytes, scryptSync } from 'node:crypto'
import { base64UrlEncode, type HandshakeErrorCode, type Role } from '@shared/remote'
import { sameSecret } from './auth-store'
import type { RemoteHostPort } from './host-port'

export const SHARE_STORAGE_KEY = 'remote.shares'
export const SHARE_DEFAULT_TTL_MS = 24 * 60 * 60_000
export const SHARE_MIN_TTL_MS = 5 * 60_000
export const SHARE_MAX_TTL_MS = 7 * 24 * 60 * 60_000
export const SHARE_SCRYPT_N = 2 ** 15
export const SHARE_SCRYPT_R = 8
export const SHARE_SCRYPT_P = 1
export const SHARE_SCRYPT_KEY_LENGTH = 32
const SHARE_SCRYPT_MAXMEM = 64 * 1024 * 1024

/** Persisted share metadata. Bearer/pass plaintext is never part of this type. */
export type ShareRecord = {
  id: string
  tokenHash: string
  tokenSalt: string
  sessionKey: string
  mode: Role
  passHash?: string
  passSalt?: string
  passN?: number
  passR?: number
  passP?: number
  exp: number
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
  createdBy?: string
}

/** Safe metadata for admin list/create responses. No credential hashes or salts leave the store. */
export type ShareSummary = {
  id: string
  sessionKey: string
  mode: Role
  needPass: boolean
  exp: number
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
  guestCount: number
}

export type ShareVerification =
  | { ok: true; share: ShareRecord }
  | { ok: false; code: Extract<HandshakeErrorCode, 'share_invalid' | 'share_expired' | 'share_revoked' | 'share_pass_required'> }

export type CreateShareInput = {
  sessionKey: string
  mode: Role
  pass?: string
  expMinutes?: number
  createdBy?: string
}

const SHARE_ID_RE = /^sh_[A-Za-z0-9_-]{8,32}$/
export const isValidShareId = (id: string): boolean => SHARE_ID_RE.test(id)

const randomShareId = () => `sh_${base64UrlEncode(randomBytes(9))}`
const randomSalt = () => base64UrlEncode(randomBytes(16))
const secretDigest = (salt: string, secret: string) => createHash('sha256').update(salt, 'utf8').update(secret, 'utf8').digest('base64url')
const passDigest = (salt: string, pass: string) => scryptSync(pass, salt, SHARE_SCRYPT_KEY_LENGTH, {
  N: SHARE_SCRYPT_N,
  r: SHARE_SCRYPT_R,
  p: SHARE_SCRYPT_P,
  maxmem: SHARE_SCRYPT_MAXMEM,
}).toString('base64url')

export function shareTtlMs(expMinutes?: number): number {
  if (expMinutes === undefined || !Number.isFinite(expMinutes)) return SHARE_DEFAULT_TTL_MS
  return Math.min(SHARE_MAX_TTL_MS, Math.max(SHARE_MIN_TTL_MS, Math.trunc(expMinutes) * 60_000))
}

function parseStoredRecord(value: unknown): ShareRecord | undefined {
  if (!value || typeof value !== 'object') return undefined
  const row = value as Partial<ShareRecord>
  if (
    typeof row.id !== 'string' || !isValidShareId(row.id) ||
    typeof row.tokenHash !== 'string' || typeof row.tokenSalt !== 'string' ||
    typeof row.sessionKey !== 'string' || !row.sessionKey ||
    (row.mode !== 'viewer' && row.mode !== 'operator') ||
    !Number.isSafeInteger(row.exp) || !Number.isSafeInteger(row.createdAt)
  ) return undefined
  const hasPassHash = typeof row.passHash === 'string'
  const hasPassSalt = typeof row.passSalt === 'string'
  const hasPassParams = row.passN !== undefined || row.passR !== undefined || row.passP !== undefined
  if (hasPassHash !== hasPassSalt || hasPassHash !== hasPassParams) return undefined
  if (hasPassHash && (row.passN !== SHARE_SCRYPT_N || row.passR !== SHARE_SCRYPT_R || row.passP !== SHARE_SCRYPT_P)) return undefined
  if (row.lastUsedAt !== undefined && !Number.isSafeInteger(row.lastUsedAt)) return undefined
  if (row.revokedAt !== undefined && !Number.isSafeInteger(row.revokedAt)) return undefined
  if (row.createdBy !== undefined && (typeof row.createdBy !== 'string' || !row.createdBy)) return undefined
  return {
    id: row.id,
    tokenHash: row.tokenHash,
    tokenSalt: row.tokenSalt,
    sessionKey: row.sessionKey,
    mode: row.mode,
    ...(hasPassHash ? {
      passHash: row.passHash,
      passSalt: row.passSalt,
      passN: row.passN,
      passR: row.passR,
      passP: row.passP,
    } : {}),
    exp: row.exp!,
    createdAt: row.createdAt!,
    ...(row.lastUsedAt !== undefined ? { lastUsedAt: row.lastUsedAt } : {}),
    ...(row.revokedAt !== undefined ? { revokedAt: row.revokedAt } : {}),
    ...(row.createdBy !== undefined ? { createdBy: row.createdBy } : {}),
  }
}

export class ShareStore {
  private records: ShareRecord[]

  constructor(
    private readonly port: RemoteHostPort,
    private readonly now: () => number = Date.now,
    private readonly creatorAllowed: (id: string) => boolean = () => true,
  ) {
    const raw = port.storage.get(SHARE_STORAGE_KEY)
    this.records = Array.isArray(raw) ? raw.flatMap((item) => {
      const parsed = parseStoredRecord(item)
      return parsed ? [parsed] : []
    }) : []
    let changed = false
    for (const share of this.records) {
      if (share.createdBy && share.revokedAt === undefined && !this.creatorAllowed(share.createdBy)) {
        share.revokedAt = this.now()
        changed = true
      }
    }
    if (this.prune() || changed) this.save()
  }

  private prune(): boolean {
    const cutoff = this.now() - 7 * 24 * 60 * 60_000
    const before = this.records.length
    this.records = this.records.filter((row) => !(row.exp <= cutoff || (row.revokedAt !== undefined && row.revokedAt <= cutoff)))
    return before !== this.records.length
  }

  private save(): void {
    this.port.storage.set(SHARE_STORAGE_KEY, structuredClone(this.records))
  }

  private find(id: string): ShareRecord | undefined {
    return this.records.find((share) => share.id === id)
  }

  create(input: CreateShareInput): { token: string; share: ShareSummary } {
    if (input.mode !== 'viewer' && input.mode !== 'operator') throw new Error('invalid_share_mode')
    if (input.pass !== undefined && input.pass.length === 0) throw new Error('invalid_pass')
    this.prune()
    if (this.records.filter((row) => row.revokedAt === undefined && row.exp > this.now()).length >= 20) throw new Error('share_quota')
    const token = base64UrlEncode(randomBytes(32))
    const tokenSalt = randomSalt()
    const passSalt = input.pass === undefined ? undefined : randomSalt()
    const now = this.now()
    let id = randomShareId()
    while (this.find(id)) id = randomShareId()
    const record: ShareRecord = {
      id,
      tokenHash: secretDigest(tokenSalt, token),
      tokenSalt,
      sessionKey: input.sessionKey,
      mode: input.mode,
      ...(input.pass !== undefined && passSalt ? {
        passHash: passDigest(passSalt, input.pass),
        passSalt,
        passN: SHARE_SCRYPT_N,
        passR: SHARE_SCRYPT_R,
        passP: SHARE_SCRYPT_P,
      } : {}),
      exp: now + shareTtlMs(input.expMinutes),
      createdAt: now,
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    }
    this.records = [...this.records, record]
    this.save()
    return { token, share: this.summary(record, 0) }
  }

  list(guestCount: (shareId: string) => number = () => 0): ShareSummary[] {
    return [...this.records]
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((share) => this.summary(share, guestCount(share.id)))
  }

  private summary(share: ShareRecord, guestCount: number): ShareSummary {
    return {
      id: share.id,
      sessionKey: share.sessionKey,
      mode: share.mode,
      needPass: share.passHash !== undefined,
      exp: share.exp,
      createdAt: share.createdAt,
      ...(share.lastUsedAt !== undefined ? { lastUsedAt: share.lastUsedAt } : {}),
      ...(share.revokedAt !== undefined ? { revokedAt: share.revokedAt } : {}),
      guestCount,
    }
  }

  get(id: string): ShareRecord | undefined {
    const share = this.find(id)
    return share ? structuredClone(share) : undefined
  }

  isActive(id: string): boolean {
    const share = this.find(id)
    if (share?.createdBy && share.revokedAt === undefined && !this.creatorAllowed(share.createdBy)) this.revoke(id)
    return !!share && share.revokedAt === undefined && share.exp > this.now()
  }

  revokeByCreator(id: string): string[] {
    const ids = this.records.filter((row) => row.createdBy === id && row.revokedAt === undefined).map((row) => row.id)
    for (const shareId of ids) this.revoke(shareId)
    return ids
  }

  async verify(
    id: string,
    token: string,
    pass: string | undefined,
    sessionExists: (sessionKey: string) => Promise<boolean>,
  ): Promise<ShareVerification> {
    if (!isValidShareId(id)) return { ok: false, code: 'share_invalid' }
    const share = this.find(id)
    // A generated 32-byte base64url token is exactly 43 URL-safe characters; reject oversized or
    // malformed values before hashing so an unauthenticated peer cannot force large string work.
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false, code: 'share_invalid' }
    if (!share || !sameSecret(share.tokenHash, secretDigest(share.tokenSalt, token))) return { ok: false, code: 'share_invalid' }
    if (share.revokedAt !== undefined) return { ok: false, code: 'share_revoked' }
    if (share.exp <= this.now()) return { ok: false, code: 'share_expired' }
    if (share.passHash !== undefined) {
      if (pass === undefined || pass.length === 0) return { ok: false, code: 'share_pass_required' }
      if (!sameSecret(share.passHash, passDigest(share.passSalt!, pass))) return { ok: false, code: 'share_invalid' }
    }
    if (!await sessionExists(share.sessionKey)) return { ok: false, code: 'share_invalid' }
    // A revoke or expiry may race the asynchronous session check; never finish auth on stale state.
    const current = this.find(id)
    // Recheck creator after the asynchronous lookup as well as at connection registration.
    if (current?.createdBy && current.revokedAt === undefined && !this.creatorAllowed(current.createdBy)) this.revoke(id)
    if (!current || current.revokedAt !== undefined) return { ok: false, code: 'share_revoked' }
    if (current.exp <= this.now()) return { ok: false, code: 'share_expired' }
    return { ok: true, share: structuredClone(current) }
  }

  markUsed(id: string): boolean {
    const share = this.find(id)
    if (!share || share.revokedAt !== undefined || share.exp <= this.now()) return false
    share.lastUsedAt = this.now()
    this.save()
    return true
  }

  revoke(id: string): boolean {
    const share = this.find(id)
    if (!share || share.revokedAt !== undefined) return false
    share.revokedAt = this.now()
    this.save()
    return true
  }

  /** IDs whose expiry has passed. The caller owns connection cleanup; records remain auditable. */
  expiredIds(): string[] {
    const now = this.now()
    return this.records.filter((share) => share.exp <= now && share.revokedAt === undefined).map((share) => share.id)
  }
}
