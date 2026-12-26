import { useEffect, useRef, useState } from 'react'
import type { ShareSummary } from '@shared/remote'
import type { HostConnection } from '../transport/host-connection'
import { ShareRowItem } from './ShareRowItem'

/**
 * Settings panel (spec T4 parity v1): skills on/off per session, masked extensions inventory,
 * host status, cache warming — with per-host version differences shown, never synced.
 * Host-local settings excluded from the matrix render as excluded pointers.
 */

export type SettingsData = {
  capabilities: { id: string; available: boolean; reason?: string; promptTokens: number; tools: number; enabled: boolean }[]
  skills: { name: string; description?: string; enabled: boolean; source?: string }[]
  extensions: { name: string; version?: string; loaded: boolean }[]
  hostStatus: { appVersion: string; platform: string; sdkVersion: string; ownerProtocol?: number } | null
  cacheWarming: 'off' | 'streaming' | 'idle' | null
}

export async function loadSettings(conn: HostConnection, sessionKey: string): Promise<SettingsData> {
  const [capabilities, skills, extensions, hostStatus, cacheWarming] = await Promise.all([
    conn.request('capability.list', { sessionKey }),
    conn.request('skills.list', { sessionKey }),
    conn.request('extensions.list', {}),
    conn.request('host.status', {}),
    conn.request('settings.cacheWarming.get', {}),
  ])
  return { capabilities: capabilities.capabilities, skills: skills.skills, extensions: extensions.extensions, hostStatus, cacheWarming: cacheWarming.mode }
}

type ShareRow = ShareSummary & { sessionLabel: string }

function fallbackSessionLabel(sessionKey: string): string {
  const leaf = sessionKey.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || sessionKey
  return leaf.replace(/\.jsonl$/i, '') || sessionKey
}

/** Host-local share controls. The RPC boundary remains authoritative for operator/guest access. */
export function SharesPanel({ conn }: { conn: HostConnection | null }) {
  const [shares, setShares] = useState<ShareRow[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const generationRef = useRef(0)

  useEffect(() => {
    let disposed = false
    let inFlight = false
    let firstLoad = true
    generationRef.current += 1
    if (!conn) {
      setShares(null)
      setError(null)
      setRevokingId(null)
      setRowErrors({})
      return
    }
    // Connection identity changed: never show the previous host's rows/errors under the new conn.
    setShares(null)
    setError(null)
    setRevokingId(null)
    setRowErrors({})
    const refresh = async () => {
      if (disposed || inFlight || !conn.online) return
      inFlight = true
      if (firstLoad) setLoading(true)
      setError(null)
      try {
        const [listed, sessions] = await Promise.all([
          conn.request('share.list', {}),
          conn.request('session.watchList', {}).catch(() => ({ sessions: [] })),
        ])
        if (disposed) return
        const labels = new Map(sessions.sessions.map((session) => [session.sessionKey, session.title]))
        setShares(listed.shares.map((share) => ({ ...share, sessionLabel: labels.get(share.sessionKey) ?? fallbackSessionLabel(share.sessionKey) })))
      } catch (e) {
        if (!disposed) setError(`Không tải được link chia sẻ: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        inFlight = false
        firstLoad = false
        if (!disposed) setLoading(false)
      }
    }
    const unsubscribe = conn.subscribeState((state) => { if (state === 'online') void refresh() })
    if (conn.online) void refresh()
    const timer = setInterval(() => { void refresh() }, 5000)
    return () => {
      disposed = true
      unsubscribe()
      clearInterval(timer)
    }
  }, [conn])

  const revoke = async (shareId: string) => {
    if (!conn || revokingId) return
    const generation = generationRef.current
    const targetConn = conn
    setRevokingId(shareId)
    setRowErrors((current) => { const next = { ...current }; delete next[shareId]; return next })
    try {
      const result = await targetConn.request('share.revoke', { shareId })
      if (!result.ok) throw new Error('Link không còn hoặc đã được thu hồi.')
      if (generationRef.current !== generation) return
      // Mutation succeeded server-side: reflect it immediately; report refresh problems separately.
      setShares((current) => current?.map((share) => share.id === shareId ? { ...share, revokedAt: share.revokedAt ?? Date.now() } : share) ?? current)
      try {
        const [listed, sessions] = await Promise.all([
          targetConn.request('share.list', {}),
          targetConn.request('session.watchList', {}).catch(() => ({ sessions: [] })),
        ])
        if (generationRef.current !== generation) return
        const labels = new Map(sessions.sessions.map((session) => [session.sessionKey, session.title]))
        setShares(listed.shares.map((share) => ({ ...share, sessionLabel: labels.get(share.sessionKey) ?? fallbackSessionLabel(share.sessionKey) })))
      } catch (refreshError) {
        if (generationRef.current === generation) {
          setError(`Đã thu hồi link nhưng đồng bộ danh sách thất bại: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`)
        }
      }
    } catch (e) {
      if (generationRef.current === generation) {
        setRowErrors((current) => ({ ...current, [shareId]: e instanceof Error ? e.message : String(e) }))
      }
    } finally {
      if (generationRef.current === generation) setRevokingId(null)
    }
  }

  const live = shares?.filter((share) => share.revokedAt === undefined && share.exp > now) ?? null

  return (
    <section className="shares-panel" aria-label="Link chia sẻ">
      <h4>Link chia sẻ</h4>
      {error && <p className="notice error" role="alert">{error}</p>}
      {!conn && <div className="empty">Kết nối host để quản lý link.</div>}
      {conn && live === null && <div className="empty">{loading ? 'Đang tải…' : error ? 'Không tải được.' : 'Đang chờ host kết nối…'}</div>}
      {live && (
        <ul className="share-list">
          {live.map((share) => (
            <ShareRowItem
              key={share.id}
              share={share}
              now={now}
              title={share.sessionLabel}
              online={!!conn?.online}
              busy={revokingId !== null}
              revoking={revokingId === share.id}
              error={rowErrors[share.id]}
              onRevoke={() => void revoke(share.id)}
            />
          ))}
          {live.length === 0 && <li className="empty">Chưa có link nào đang mở.</li>}
        </ul>
      )}
    </section>
  )
}

export function SettingsPanel({
  hostId,
  conn,
  sessionKey,
  data,
  hostVersions,
  onDataRefresh,
}: {
  hostId: string
  conn: HostConnection | null
  sessionKey: string
  data: SettingsData | null
  /** appVersion of OTHER paired hosts, for the per-host difference display (never auto-synced). */
  hostVersions: { hostId: string; appVersion: string; sdkVersion: string }[]
  onDataRefresh(): Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const others = hostVersions.filter((h) => h.hostId !== hostId)
  const versionDiff = data?.hostStatus && others.some((o) => o.appVersion !== '?' && o.appVersion !== data.hostStatus?.appVersion)

  return (
    <div className="settings-panel" aria-label={`Cài đặt host ${hostId}`}>
      <h3>Host: {hostId}</h3>
      {versionDiff && (
        <p className="notice">Hosts khác phiên bản khác nhau — settings là host-local, không tự đồng bộ.</p>
      )}
      {others.length > 0 && (
        <details className="host-version-diff">
          <summary>So sánh phiên bản các host</summary>
          <ul>
            <li>{hostId}: app {data?.hostStatus?.appVersion ?? '?'} · sdk {data?.hostStatus?.sdkVersion ?? '?'}</li>
            {others.map((o) => (
              <li key={o.hostId}>{o.hostId}: app {o.appVersion} · sdk {o.sdkVersion}</li>
            ))}
          </ul>
        </details>
      )}
      {error && <p className="notice error" role="alert">{error}</p>}
      {!data && <div className="empty">{busy ? 'Đang tải…' : 'Chưa tải settings.'}</div>}
      {data && (
        <>
          <section>
            <h4>Host status</h4>
            <p className="muted">
              app {data.hostStatus?.appVersion ?? '?'} · sdk {data.hostStatus?.sdkVersion ?? '?'} · owner protocol {data.hostStatus?.ownerProtocol ?? 'n/a'}
            </p>
          </section>
          <section>
            <h4>Capabilities (this session)</h4>
            <ul>
              {data.capabilities.map((cap) => (
                <li key={cap.id}>
                  <label title={cap.available ? `${cap.tools} tools · ${cap.promptTokens} prompt tokens` : cap.reason}>
                    <input
                      type="checkbox"
                      checked={cap.enabled}
                      disabled={!conn || busy || !cap.available}
                      onChange={(event) =>
                        void run(async () => {
                          if (!conn) return
                          await conn.request('capability.set', { sessionKey, id: cap.id, on: event.currentTarget.checked })
                          await onDataRefresh()
                        })
                      }
                    />
                    {cap.id}
                    {!cap.available && <span className="muted"> — {cap.reason ?? 'không khả dụng'}</span>}
                  </label>
                </li>
              ))}
              {data.capabilities.length === 0 && <li className="empty">Không có capability nào.</li>}
            </ul>
          </section>
          <section>
            <h4>Skills (theo session)</h4>
            <ul>
              {data.skills.map((s) => (
                <li key={s.name}>
                  <label>
                    <input
                      type="checkbox"
                      checked={s.enabled}
                      disabled={!conn || busy}
                      onChange={() =>
                        void run(async () => {
                          if (!conn) return
                          await conn.request('skills.setEnabled', { sessionKey, name: s.name, on: !s.enabled })
                          await onDataRefresh()
                        })
                      }
                    />
                    {s.name} <span className="muted">{s.source ?? ''}</span>
                  </label>
                </li>
              ))}
              {data.skills.length === 0 && <li className="empty">Không có skill nào.</li>}
            </ul>
          </section>
          <section>
            <h4>Extensions (masked inventory)</h4>
            <ul>
              {data.extensions.map((e) => (
                <li key={e.name}>
                  {e.name} {e.version ? `v${e.version}` : ''} <span className="muted">{e.loaded ? 'loaded' : 'not loaded'}</span>
                </li>
              ))}
              {data.extensions.length === 0 && <li className="empty">Không có extension nào.</li>}
            </ul>
          </section>
          <section>
            <h4>Cache warming</h4>
            <select
              aria-label="Cache warming mode"
              value={data.cacheWarming ?? 'off'}
              disabled={!conn || busy}
              onChange={(event) =>
                void run(async () => {
                  if (!conn) return
                  const mode = event.currentTarget.value as 'off' | 'streaming' | 'idle'
                  await conn.request('settings.cacheWarming.set', { mode })
                  await onDataRefresh()
                })
              }
            >
              <option value="off">off</option>
              <option value="streaming">streaming</option>
              <option value="idle">idle</option>
            </select>
          </section>
          <p className="notice">
            Cài đặt SDK/models/MCP/extensions-install là host-local (loại trừ trong parity matrix) — chỉ xem được trên desktop.
          </p>
        </>
      )}
      <SharesPanel conn={conn} />
    </div>
  )
}
