---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-01-gateway-serve-refresh"
status: "archived"
title: "Gateway Serve refresh cho admin API (pair link không stale)"
archived_at: "2026-12-02T00:25:55+07:00"
source_file: "SPEC-2026-12-01-gateway-serve-refresh.md"
source_sha256: "9bcebec39a8385d98ef689fd3cd28dc8976f483bd3b8a17481a7cd4626ba9754"
implementation_ref: "a02a83f3a062129532b88b37fee10e02043f7022"
working_tree: "dirty"
related_paths: ["src/main/remote/**", "src/main/remote-host-electron.ts", "src/main/remote-gateway-service.ts"]
---

# Spec: Gateway Serve refresh cho admin API (pair link không stale)

> Rev 2 (2026-12-01) — sau review 3 lens Terra (architect/test/refactor, tất cả NEEDS REVISION). Findings đã kiểm chứng và fold hết; rationale ở cuối file.

## Context Snapshot

- 2026-12-01 UAT Li Web: LNA gate `40d089e` PASS; re-pair prodesk-home PASS; pair **laptop** fail vì offer chỉ có `ws://` → trang HTTPS chặn mixed-content.
- Root cause: `serveHostname` là biến module trong `src/main/remote-gateway-service.ts`, chỉ refresh khi gateway start hoặc desktop UI gọi `remoteStatus()`. Route admin HTTP (`/admin/v1/status`, `/admin/v1/regenerate`) mà pair panel TUI dùng **không trigger refresh** → link sinh ra từ cache cũ.
- Bằng chứng: `tailscale serve status --json` khớp 100% điều kiện detector, nhưng admin status trả `serveHostname=null`, endpoints chỉ `ws://…`.
- Workaround hiện dùng: mở màn Remote trong LiX → refresh chạy → link mới có wss.

## Objective (freshness contract, best-effort)

Link pair từ admin API phản ánh Serve route trong các bound sau:

| Trạng thái cache | Hành vi khi admin status/regenerate | Stale tối đa |
|---|---|---|
| `null` (chưa thấy route) | probe lại, cách nhau ≥ `NULL_PROBE_BACKOFF_MS` = 5000ms | ≤ 5s |
| non-null | probe lại nếu quá `SERVE_TTL_MS` = 60000ms | ≤ 60s |
| probe lỗi/slow | giữ last-known, fail-soft | như dòng trên |

Mỗi lần probe bị **budget 1500ms** (`SERVE_PROBE_BUDGET_MS`) — hết budget response vẫn trả ngay bằng cache, probe chạy tiếp nền (single-flight). Budget này nằm dưới client timeout của pair panel (3s, `pair-panel/api.ts:12`) và remote curl (2s) để admin call không tự gây timeout client.

## Approach

1. `RemoteHostPort` (src/main/remote/host-port.ts:145) thêm hook optional: `refreshServeConfig?(): Promise<void>`.
2. **Wiring một chiều, không import cycle:** service (`remote-gateway-service.ts`) truyền closure vào adapter — adapter chỉ expose callback, KHÔNG import service. Trong closure: `const gw = instance(); if (gw.listening) await refresh(gw)`.
3. TTL/backoff/single-flight tách thành **factory test được**, ví dụ `createServeRouteRefresher({ detect, now, nullBackoffMs, ttlMs })` trả `{ refresh }` — inject detector + clock để unit test policy (xem T2). `refreshTailnet` hiện giữ single-flight map; factory thay logic TTL nội bộ.
4. Gateway routes (src/main/remote/gateway.ts):
   - `/admin/v1/status` (:424): sau bearer gate → `try { await withBudget(this.port.refreshServeConfig?.()) } catch {}` → `adminPayload()`.
   - `/admin/v1/regenerate` (:428): **sau validate method/body, TRƯỚC `newPairToken()`** mới await refresh — client timeout không thể đốt token mà không nhận response. Sau đó burn token + respond liền.
   - Bắt lỗi bằng `try/catch` quanh lời gọi (sync throw + rejected promise), KHÔNG dùng `.catch()`.
   - Hook budget wrap: `Promise.race([hook(), sleep(BUDGET)])`.
5. Signature adapter giữ 2-arg, ít diff nhất (refactor review): `createElectronRemoteHost(serveConfig = () => null, refreshServeConfig?)`. Chỉ 1 caller thật: `remote-gateway-service.ts:16`; `scripts/remote/dev-host.ts:118` dùng `new RemoteGateway` trực tiếp — optional field không phá structural typing.

## Non-goals

- Không interval/periodic refresh; không đổi endpoint policy web; không đổi origin allowlist (`gateway.ts:303`).
- Hook KHÔNG nằm trong `gateway.regeneratePairing()`/`setRemotePort()` (path desktop UI đã refresh qua `remoteStatus()`; gọi trực tiếp method không được ngầm đổi expectation).
- Hook KHÔNG chạy trên route chưa qua bearer gate (không có unauthenticated probe trigger).
- Không xử lý lifecycle race "gateway stop trong lúc hook pending" — ghi nhận là risk, không dựng acceptance.

## Tasks

| # | Việc | Files |
|---|------|-------|
| T1 | Thêm `refreshServeConfig?` vào `RemoteHostPort` + fake-host (optional field để test gán callback có type) | host-port.ts, testing/fake-host.ts |
| T2 | Refresher factory (inject detect/now/backoff/TTL) + adapter 2-arg + service truyền closure | remote-gateway-service.ts, remote-host-electron.ts |
| T3 | Gateway: budget wrap + try/catch + thứ tự refresh-trước-burn-token ở regenerate | gateway.ts |
| T4 | Tests: admin suite (case chính) + gateway regression + service policy test | `__tests__/gateway-admin.test.ts`, `__tests__/gateway.test.ts`, test mới cho refresher factory |

## Acceptance

- AC1: hook deferred flip null→hostname — response chỉ hoàn tất sau hook resolve; 200 chứa `wss://h.tail1234.ts.net/ws` trong `status.endpoints` (`toContainEqual({url, kind:'tailscale'})`) **và** trong offer decode từ `body.webPairing.link` (`decodePairLink`).
- AC2: regenerate — refresh hoàn tất trước burn token; link mới decode có wss; token cũ bị thay.
- AC3: hook sync-throw và rejected promise (parametrized, cả 2 route): 200 + cache cũ, không 500, không lộ error/secret.
- AC4: adapter không khai báo hook (persisted serve fallback `gateway.ts:546-560`): hành vi y như trước.
- AC5: auth/validation trước probe — sai bearer → 403, sai method → 405, body regenerate lỗi → 400/413, hook **không được gọi** (assert call count).
- AC6: policy tại service boundary (clock kiểm soát): null cách nhau ≥ backoff; non-null TTL; concurrent callers chờ cùng 1 probe (single-flight).
- AC7: budget — hook pending > 1500ms → response trả cache trong budget, không kéo đến timeout client 3s.
- AC8: `gateway-admin.test.ts` + `gateway.test.ts` + service test + `pnpm typecheck` pass toàn bộ.

## Verify

```
pnpm vitest run src/main/remote/__tests__/gateway-admin.test.ts src/main/remote/__tests__/gateway.test.ts <service-refresher-test>
pnpm typecheck
```

E2E tay sau ship: bật Serve trên host → `/login-li laptop` → trong ≤5s link mới có `wss://…/ws` (không cần mở Remote UI) → dán vào li.quoc.app ghép nối OK.

## Branch / ship

- Commit thẳng lên branch hiện hành `li-web/fix-create-open` (owner chốt 2026-12-01).
- Sau merge: build lại LiX desktop **laptop**; ProDesk R8 giữ nguyên khi còn hoạt động ổn (serveHostname đúng từ start) — owner chốt 2026-12-01.

## External Review Brief

- **Architect:** budget 1500ms + backoff 5s có đủ hạ tải spawn khi panel poll 2s không; ordering regenerate còn lỗ nào; contract freshness đã sát thực tế chưa?
- **Test:** AC1-AC8 đủ phủ case reviewer đề xuất chưa (decode link, parametrized throw/reject, auth-before-probe call count, policy clock, single-flight); case nào vẫn thiếu?
- **Refactor:** wiring closure service→adapter đã tránh cycle chưa; 2-arg signature còn caller nào vỡ?

## Review log

- Round 1 (3 lens, đồng loạt NEEDS REVISION): probe vượt client timeout (budget 1500ms); null-probe × poll 2s (backoff 5s); objective "luôn hiện tại" overpromise (freshness contract bảng); sync-throw `.catch()` không bắt (try/catch); regenerate burn token trước await (đổi thứ tự); import cycle adapter→service (wiring 1 chiều); sai suite test (chuyển vào gateway-admin + service policy test); thiếu test TTL production (factory injectable). Tất cả đã fold vào rev 2.

## Verify evidence

- Commit `a02a83f` (pushed `li-web/fix-create-open`, local = remote): 8 file +416/−24.
- Tests: 85/85 PASS (`gateway-admin.test.ts` + `gateway.test.ts` + `serve-route-refresher.test.ts`), `pnpm typecheck` PASS, ESLint PASS trên 8 file đổi.
- Build laptop: `pnpm package:win` PASS, asar candidate SHA `B048CAEE…` chứa đủ symbol mới (`refreshServeConfig`/`refreshWithBudget`/`createServeRouteRefresher`).
- Apply laptop 2026-12-01: elevated swap + backup `app.asar.pre-a02a83f`, LiX restart 5 processes; log `D:\tmp\lix-serve-refresh-apply.log`.
- Live check sau apply: admin status trả `serveHostname = x.tailff3893.ts.net` + endpoint `wss://x.tailff3893.ts.net/ws` ngay khi gateway start (trước fix: `null`, chỉ ws://).
- **UAT owner PASS 2026-12-01**: pair panel sinh link có wss, ghép nối hoạt động.

## Maintenance Context

- Đọc trước: `src/main/remote/serve-route-refresher.ts` (policy pure), `src/main/remote-gateway-service.ts` (wiring closure service→adapter, KHÔNG import ngược), `src/main/remote/gateway.ts` (`refreshWithBudget` + 2 admin routes).
- Invariant: hook luôn optional — adapter không khai báo vẫn chạy (persisted serve hint fallback `gateway.ts`); refresh chỉ chạy sau bearer gate; regenerate refresh trước `newPairToken()`.
- Test command: `pnpm vitest run src/main/remote/__tests__/gateway-admin.test.ts src/main/remote/__tests__/gateway.test.ts src/main/remote/__tests__/serve-route-refresher.test.ts` + `pnpm typecheck`.
- Failure mode đã biết: detector lỗi → giữ last-known route (advertising stale-but-plausible beats ws-only, vốn làm vỡ pairing); gateway stop giữa hook pending là lifecycle race chưa xử lý (risk ghi nhận, không có acceptance).
- Rollback laptop: copy `C:\Program Files\LiX\resources\app.asar.pre-a02a83f` về `app.asar` + restart.
