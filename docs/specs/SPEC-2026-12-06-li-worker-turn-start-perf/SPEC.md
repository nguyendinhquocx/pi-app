---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-06-li-worker-turn-start-perf"
status: "archived"
title: "Li worker turn-start perf — giữ ấm worker, bỏ double-init, song song hoá landing"
archived_at: "2026-12-07T13:34:12+07:00"
source_file: "SPEC-2026-12-06-li-worker-turn-start-perf.md"
source_sha256: "922e0e05aa4d724938961d239b7ff609a6a3b0368bd8ffed1591362b5908f1e9"
implementation_ref: "d2d56099e0d2b119923b466602d83743b10bb4cd"
working_tree: "dirty"
related_paths: ["src/worker/worker-runtime.ts", "src/main/worker-manager-pool.ts", "src/worker/worker-compile-cache.ts", "apps/web/src/workbench/Workbench.tsx", "apps/web/src/workbench/Timeline.tsx", "scripts/analyze-turn-start-perf.mjs"]
---

# Spec: Li worker turn-start perf — giữ ấm worker, bỏ double-init, song song hoá landing

> Rev 3 (2026-12-06) — absorb vòng re-review cuối (final-gate Terra: 4 P1 hợp đồng + 4 P2 đo lường/rollout). Round 1: test-lens + architect + Gemini (3 NEEDS REVISION). Theo policy review-spec, vòng re-review đã dùng hết — rev 3 là bản chốt trình owner.
> Scope: tối ưu **cả app LiX desktop lẫn web** — bottleneck chính ở host side (worker pool + runtime init thuộc desktop app); web hưởng lợi qua cùng worker pool, riêng landing flow là code web.

## Context Snapshot

- **Project:** `D:\pcloud\workspace\code\android\pi-app\pi-app`, branch `li-web/fix-create-open`, HEAD `6d8a8d8`. Electron ^43.7.7 (utilityProcess cho worker), electron-vite, pnpm, TypeScript, vitest. Web client `apps/web` deploy li.quoc.app (Cloudflare Pages, scripts `web:typecheck`/`web:build` ở root `package.json`); userData `%APPDATA%\PI-Desktop`; SDK builtin trong asar (laptop không có `sdk/current.json`).
- **Current behavior (đã verify, line ref rev 3):**
  - Worker pool idle TTL mặc định **15 phút**, capacity **4** (`src/main/worker-pool-config.ts:6-7`). Laptop KHÔNG dùng default — `pi-desktop.json` có key override tường minh `4`/`15`. Default hardcode ở **3 lớp**: `worker-pool-config.ts:6-7`, `config-store.ts:158-159` (electron-store defaults), `settings-draft.ts:207-218` (renderer fallback).
  - Worker bị dispose sau TTL → prompt kế đi **cold boot**: fork → init import SDK → `initSession(cwd)` tạo **blank runtime** (`src/worker/worker-runtime.ts:294-309`) → `loadSession` ×2 (`worker-manager.ts:259` cold-path không leaf, `worker-manager.ts:947` public có leaf) → `switchOrLoadSession` thấy `!st.promptSent` **dispose blank + tạo runtime thứ hai** (`worker-runtime.ts:314-357`) → extensions/adapters load 2 lần → `setCapabilities` → `sendPrompt`.
  - Code tự ghi nhận: *"force a full worker boot (measured 16–30s)"* (`src/main/worker-manager.ts:460-465`).
  - Landing web tuần tự: `refreshSessions` → `openSession` → 4 context RPC `session.stats → command.list → model.list → session.branches` (`apps/web/src/workbench/Workbench.tsx:232-289`) rồi mới `turn.send` (`:403-416`). `command.list` host handler mỗi lần: `awaitWslVm` + `getDesktopSkillOverrides` + `scanStaticSlashCommands` (fs scan) + clone probe result (`remote-host-electron.ts:305-314`); bước off-thread probe đã có cache mtime+TTL 60s riêng (`extension-probe-cache.ts:18-96`) — không đụng.
  - **Warm send bypass loadSession hoàn toàn**: `send()` thấy `hasLiveSessionWorker` → thẳng `setCapabilities → sendPrompt` (`remote-host-electron.ts:170-181`) — fast và cũng là đường stale-state đi qua nếu external tool sửa session file.
- **Đo đạc 2026-12-06:** SDK import laptop 1279–3160ms / ProDesk 856ms; worker bundle import 88–178ms / 51–53ms; session 17MB open+branch ~180ms (lazy). Baseline "16–30s" từ comment code; đo lại tại T1.
- **Constraints:** giữ nguyên WSS tailnet-only + pair/auth/endpoint + wire protocol (`packages/shared/remote/*` không đổi — laptop mới + ProDesk R8 cũ tương thích); KHÔNG tắt Defender; KHÔNG sửa `pi-mono-li`; ProDesk giữ build R8 (owner quyết deploy riêng); WSL compile cache loại trừ (env không sang WSL).

## Objective

1. Warm send (worker sống): host-side ≤1.5s; context không stale khi external tool sửa file.
2. Gap dài không còn cold boot 16–30s (TTL=0, capacity 6, eviction LRU).
3. Cold boot thật: 1 runtime thay vì 2 + compile cache ≥20% SDK import phase.
4. Landing không chờ chuỗi 4 RPC tuần tự trước khi gửi turn.

## Scope

**In scope:** pool defaults đồng bộ 3 lớp + fixtures + eviction LRU; cold path single-init với sequence epoch/leaf/typed-conflict tường minh; fresh-check tại worker send-entry (không phải chỉ loadSession); landing parallel + `listCommands` cache có invalidation liệt kê đủ; `NODE_COMPILE_CACHE` qua fork env + `enableCompileCache` bootstrap; instrumentation log-only vào `main.log`; per-tier rollback; web deploy flow.
**Out of scope:** `pi-mono-li`; pair/auth/endpoint; provider TTFB; deploy ProDesk; WSL compile cache; recursive file-watch cho cache listCommands (chấp nhận stale ≤30s với external edit — ghi nhận trade-off).

## Task ID (duy nhất xuyên suốt — P1-3 final review)

| ID | Nội dung | Commit độc lập revert? |
|----|----------|------------------------|
| **T1** | Instrumentation + baseline đo (config cũ 4/15) — log-only, không đổi behavior | Yes |
| **T2** | Pool defaults 3 lớp (`idle=0`, `max=6`) + eviction LRU — **behavioral change đầu tiên** | Yes |
| **T3** | Single-init cold path + sequence epoch/leaf/typed-conflict + fresh-check send-entry | Yes |
| **T4** | NODE_COMPILE_CACHE (fork env + bootstrap enable + kill-switch) | Yes (gate revert) |
| **T5** | Landing parallel + `listCommands` cache + invalidation | Yes |
| **T6** | Đo tổng + extension profile + Final Gate + deploy laptop/web + UAT | — |

Mọi tham chiếu "T0/T1a/T1b/T2a/T2b" của rev cũ đều dead — rev 3 chỉ dùng bảng trên. Baseline rule: đo sau T1, **trước T2** (behavioral change đầu); A4 và mọi nhắc "trước merge" hiểu là trước T2.

## Technical approach

### T1 — Instrumentation + baseline

1. Worker: log JSON 1 dòng `[perf] init` lúc init-done: `t_sdk_loaded` (định nghĩa: ms từ entry `handleInit` đến dynamic import SDK resolve, cùng đồng hồ `performance.now` của process), `t_init_done`, `runtime_count`, `compileCache: off` (trước T4 luôn là off), `rss`, `pid`, `poolKey`. Cấm log prompt nội dung.
2. **Sink bắt buộc:** host parse prefix trong `onStdoutChunk` của worker transport → `electron-log` `log.info` → evidence `%APPDATA%\PI-Desktop\logs\main.log` (pattern `audio-trace`). Không dựa stderr.
3. Host `send` + worker events: log `t_load_session|t_set_capabilities|t_send_prompt|t_run_started` theo `sessionFile` + `perfId`.
4. **AC4 evidence:** host log arrival/duration cho 4 landing RPC theo `sessionKey` + **`ctxRefreshId`** — correlation bằng clustering: cùng `sessionKey`, arrival trong cửa sổ ≤2s, đếm trong host process; window thiếu RPC/timeout 5s → loại khỏi tính wall, báo riêng. Không đổi wire protocol.
5. **Baseline checkpoint (pin):** sau commit T1, build packaged, đo với config 4/15: **cold** (trigger = restart app, n=3, boot 1 loại nếu OS cache cold-first-run), **warm** (n=10), **landing** (n=10), **gap>15m** (n=1 kịch bản). Báo median + max; p90 chỉ nơi n≥10 (n=3 là smoke, không coi là tail statistics). Ghi `turn-start-perf-results.md`. Mỗi task T1–T5 một commit riêng.

### T2 — Pool defaults 3 lớp + eviction LRU

1. Defaults `idle=0`, `max=6` đồng bộ `worker-pool-config.ts:6-7` + `config-store.ts:158-159` + `settings-draft.ts:207-218`; cập nhật fixtures `worker-manager-pool.test.ts:88-90`, `custom-theme-draft.test.ts:51-52`, `appearance-theme-editor.test.tsx:60-61`.
2. `evictIdleWorkers` victim = `max(lastIdleAt, lastForegroundAt)` cũ nhất (LRU); giữ guard `agentTurnActive`/foreground. TTL=0: mọi idle slot sống đến capacity evict (không có lane prune riêng — A2).
3. Vận hành laptop: xoá 2 key override trong `pi-desktop.json` khi LiX đã thoát hẳn (electron-store ghi đè khi chạy).

### T3 — Single-init cold path + sequence epoch/leaf (P1-2 contract)

Init payload `{cwd, sdkPath, sessionFile?, leafOverride?}` (`worker-port-types.ts`; fork đã nhận `sessionFile`, hiện bỏ qua khi post — `worker-manager-pool.ts:363`).

**Sequence contract — đúng 1 disk-open per cold path, RPC count tường minh per đường:**

- **Cold (ensure fork, `worker-manager.ts:249-290`):** trước fork ghi `prevEpoch` (cached). Init mở file trong runtime đầu (không blank): `SessionManager.open(file)` + `sm.getCwd?.() || cwd`, đi qua `worker-path-bridge.ts` translateIncomingPaths. `init-done` trả `ownerEpoch`. Manager: `changed = noteSessionOwnerEpoch(initEpoch)`.
  - `changed=true` (handoff xảy ra trong fork window): **drop cached leaf override**, gửi `loadSession` với flag `forceReload` (mới, skip same-file fast-path) không leaf → disk re-read canonical.
  - `changed=false`: sau init gửi **đúng 1** `loadSession` mang `leafId` của caller (nếu có) — đây là call giữ lại từ `:290`, đã dọn double-call `:259` (những đường khác đi qua ensure mà không có public loadSession giữ behavior hiện tại). Fast-path cùng file → không tạo runtime thứ hai, chỉ áp leaf.
- **Existing/reusable slot (không fork):** ensure KHÔNG tự load khi slot đã bound đúng file (chỉ public `loadSession` khi cần đổi file/leaf) — giữ behavior, RPC count = như hiện tại.
- **Public `loadSession` (`:947`):** note epoch từ reply; `changed=true` → drop cached leaf + `forceReload` không leaf; `changed=false` → áp caller leaf.
- **Quy tắc leaf:** chỉ áp leaf SAU khi note epoch của lần mở đó; cached override (không phải explicit caller leaf) không bao giờ áp vào runtime mở từ init khi `changed=true`.

**Typed owner-conflict (architect F1):** `attachWorkerHandlers` reject init bằng Error giữ `code`/`ownerPid` (`isWorkerOwnerConflict` → `workerOwnerConflictFromReply`); mọi đường init (cold) map lên `WorkerOwnerConflictError` — cold fork vào session owned phải cho banner writer_conflict như đường loadSession.

**promptSent:** `st.promptSent = true` khi init bind file — không thì `newSession` ghi tiếp vào file cũ (`worker-handlers-session.ts:107`).

**Fresh-check tại send-entry (P1-1 redesign — KHÔNG đặt ở loadSession):**
- Vị trí: worker handler `sendPrompt`/`steer`/`followUp` entry (`worker-handlers-turn.ts`) — warm send đi qua đây kể cả khi host bypass loadSession.
- Stamp = mtimeMs+size ghi lúc bind.
- **Turn đang active (`st.isStreaming`): bỏ qua check hoàn toàn** — không stat, không reload, không đổi runtime giữa stream; mismatch (nếu có) tự xử ở send kế tiếp.
- Idle: 1 `stat`; khớp → đi tiếp (0 chi phí đáng kể). Lệch → **full reload từ disk bằng đường loadSession non-fast-path** trước khi gửi prompt (external edit case: context mới cho prompt này); reload fail → typed error `session_file_missing`/`session_reload_failed`, KHÔNG tự continuation mù.
- **Own writes tự heal:** sau khi turn settled (worker tự biết), refresh stamp từ disk 1 stat — own append không bao giờ trigger reload false-positive.
- ENOENT giữa chừng → typed error, prompt web/desktop reopen tường minh.
- Tests: own append → warm send 0 reload 0 runtime bump; external edit → warm send thấy context mới; busy turn không bị reload; ENOENT typed; epoch handoff giữa idle → send thấy canonical.

Giữ nguyên: blank path cho session mới chưa có file + unbound workspace bind-after; thứ tự owner protocol (claim + strict TRƯỚC tạo runtime); log warn nếu rơi nhánh dispose-and-recreate.

### T4 — NODE_COMPILE_CACHE (fork env + bootstrap enable)

1. Truyền `env: { ...process.env, NODE_COMPILE_CACHE: <userData>/v8-compile-cache }` trong `utilityProcess.fork(..., { env })` — **không mutate `process.env` main** (tránh rò sang preview.mjs/PTY/bash). mkdir trước lần fork đầu. Kill-switch `LIX_DISABLE_COMPILE_CACHE=1`.
2. Worker bootstrap gọi `node:module` `enableCompileCache()` **trước mọi dynamic import SDK** (module load order — fallback muộn thì bỏ lỡ graph đã load); log status API trả về (không suy cache-hit từ non-empty dir).
3. **Đo tách bạch (P2-1):** pre-T4 baseline đo ngay sau T3 (cùng SDK/session/OS state), sau T4 đo paired: boot 1 = populate (loại), boot 2-3 = measured, restart độc lập; gate: median SDK import phase giảm ≥20% so pre-T4 paired baseline; không đạt → revert commit + evidence. Baseline T1 vẫn giữ làm tổng gain.

### T5 — Landing parallel + listCommands cache

Web (`Workbench.tsx`):
1. `refreshSessionContext` → `Promise.allSettled` 4 RPC; **giữ `stillSelected()` trước MỖI setState**; `model.list` về trễ không đè model vừa chọn qua `onSetModel` (functional updater tách field + guard — Gemini P2-5).
2. `turn.send` không đợi context; `refreshSessions` (`:402`) giữ trước send landing đầu (cần sessionKey).
3. Web test: `command.list` hang → `turn.send` vẫn fire.

Host (`remote-host-electron.ts` `listCommands`):
4. Cache TTL 30s. **Stamp:** mtimes extensions dir + prompts dir + skills dir + `.pi/settings.json` + skill overrides revision. Bước probe off-thread giữ cache riêng 60s (không đụng).
5. **Invalidation hooks:** `setSkillEnabled` (`:377`), `setSkillEnabledInGlobal` (`:350-352`), skill transfer/write-description, settings save, desktop mutation nguồn `skills-resources.ts` / `extensions.ts` / `pi-sdk.ts` (nếu cùng process — nếu cross-process thì phụ thuộc TTL, ghi rõ). In-flight refresh dedupe promise. **Trade-off ghi nhận: external file edit stale ≤30s** (không recursive watch trong scope).
6. `listSkills` (`:366`) + desktop `ipc:commands.list` KHÔNG dùng cache này trong scope.

### T6 — Đo tổng + profile + Final Gate + deploy + UAT (thứ tự tường minh — P1-4)

1. Đo lại acceptance cùng protocol T1 (cold n=3 restart-trigger, warm/landing n=10, gap kịch bản 1) sau khi T2–T5 đã merge; extension profile từ instrumentation: adapter catalog + extension registration ≥1s trong cùng worker → cache trong pi-app (task phụ); cần chạm `pi-mono-li` → STOP report riêng.
2. **Build candidates:** laptop asar + web build local (`pnpm web:typecheck` + `pnpm web:build`) — chưa deploy production.
3. **Install laptop candidate:** `node scripts/smoke-packaged-asar.mjs <asar>` → backup `app.asar.pre-<sha>` → swap → restart. (Laptop = máy owner, install candidate không phải production gate.)
4. **Owner UAT trên candidate:** web local preview/candidate build kết nối laptop đã install — theo flow full-webđã dùng ở serve-refresh. **UAT TRƯỚC, production deploy SAU.**
5. **UAT PASS → deploy web production li.quoc.app** (authorized action; rollback = redeploy commit trước, cache-bust + verify 200). UAT FAIL → sửa/lặp trên candidate, không đụng production.
6. Knowledge profile `lix.md` + spec-archive sau gates.

## Acceptance + verify per task

- **AC1 (T3):** cold bind → **đúng 1** `createAgentSessionRuntime` (counter + test mock pattern `worker-runtime-session-bind.test.ts:42`); RPC count per đường khớp Sequence contract (cold = 1 init + 1 loadSession max; existing/reusable giữ nguyên).
- **AC2 (T2):** defaults nhất quán 3 lớp + fixtures; normalize tests pass; Settings chỉnh được.
- **AC3 (T4):** `compileCache` log = status API enabled + cache dir non-empty **sau boot 2**; SDK import phase median ≥20% giảm so **pre-T4 paired baseline** (không so với T1); không đạt → evidence revert.
- **AC4 (T5):** `turn.send` không chặn context (code + web hang-test); landing wall median giảm ≥40% so baseline T1 trên **cùng session fixture + laptop**, chỉ tính window đủ 4 RPC (n=10, hang báo riêng).
- **AC5 (T6, laptop, median):** warm send `turn.send → run started` ≤1.5s host-side (n=10); cold fork→init-done ≤6s (n=3, p90 không áp vì n nhỏ — báo max), tổng đến run started ≤8s; gap>15m không fork mới cho session đó — **điều kiện: capacity không vượt, không restart, không dispose tường minh** (log từ main.log).
- **AC6:** Regression: scoped vitest (`gateway-admin`, `gateway`, `serve-route-refresher`, `worker-manager*`, `worker-pool*`) + test mới (tên file liệt kê trong task T3/T5) + `pnpm vitest run apps/web/src/` + `pnpm typecheck` + `pnpm web:typecheck` + ESLint (`pnpm exec eslint <changed files>`).
- **AC7 (RAM):** checkpoint riêng — 6 worker bound + mỗi worker đã chạy ≥1 turn settled + idle 60s → đọc RSS per worker trong **cùng cửa sổ thời gian** (perf-request, correlate PID/poolKey), báo sum + caveat shared-page double-count; >3GB → owner quyết max trước ship.
- **AC8 (UAT):** owner dùng web candidate + laptop candidate: gap dài → gửi prompt bắt đầu gần như ngay; external sửa file (mở bằng `li` TUI) rồi gửi từ web → context không stale; screenshot + main.log.

## Rollback per tier

- **T2:** không rebuild — Settings/pi-desktop.json về 15/4 (LiX thoát hẳn khi sửa file).
- **T3/T4/T5:** 1 commit/task → `git revert`; T4 thêm kill-switch runtime. Lưu ý dependency: revert T3 sau khi T5 merge cần kèm T5 revert nếu web phụ thuộc fresh-check — kiểm khi revert.
- **Laptop asar:** restore `app.asar.pre-<sha>` + restart.
- **Web production:** redeploy commit trước + cache-bust.

## Verify commands

```
pnpm vitest run src/main/remote/__tests__/ src/main/__tests__/worker-manager-lifecycle-hardening.test.ts src/main/__tests__/worker-send-idle-refresh.test.ts src/main/__tests__/worker-manager-pool.test.ts
pnpm vitest run apps/web/src/
pnpm typecheck
pnpm web:typecheck
node scripts/smoke-packaged-asar.mjs dist/win-unpacked/resources/app.asar
```
ESLint: `pnpm exec eslint <changed files>`. Đo runtime: theo protocol T1 + `turn-start-perf-results.md`.

## External Review Brief — lịch sử review (đã đóng theo policy)

- Round 1 (3 reviewer độc lập): test-lens / architect / Gemini — đủ NEEDS REVISION, findings P1 absorb rev 2.
- Round 2 final-gate (Terra, rev 2): NEEDS REVISION — P1-1 mtime guard sai entry point + own-write/busy-turn risk; P1-2 sequence epoch/leaf mơ hồ đa đường; P1-3 task ID collision; P1-4 UAT/deploy vòng tròn; P2-1..4 đo/verify. **Rev 3 absorb hết 4 P1 + 4 P2 ở trên.**
- Vòng re-review đã dùng hết theo policy (tối đa 1 vòng) — rev 3 chốt, owner duyệt là gate cuối.

## Implementation Handoff

- Checkout `li-web/fix-create-open` @ 6d8a8d8; commit thẳng theo policy owner; **KHÔNG push** trước Final Gate + owner OK.
- Backpressure: scoped vitest sau mỗi task; evidence thiếu = PARTIAL, không DONE.
- Cấm: đụng pair/auth/endpoint, `pi-mono-li`, Defender, deploy ProDesk, mutate `process.env` main, bỏ `loadSession` sau init, reload khi turn đang streaming.
- Deploy: đúng thứ tự T6 — install laptop candidate → UAT candidate → PASS mới production web. Không archive spec trước đủ gates.

## Verification & Deployment Evidence (T6, 2026-12-07)

- Laptop candidate: asar `FEEDA018` @ `a922294` (T1-T5 + fix round), cài có backup `app.asar.pre-t6baseline`; LiX non-elevated sau khi sửa 2 sự cố apply (BOM ghi file cấu hình + child process kế thừa admin token).
- Baseline `b9fd7b31` @ `01ab0a7` (config cũ 4/15): cold fork→init median 39.9s (max 57.0s), warm loadSession median 107.7s, 2× "No session", Worker init timeout 60s.
- Final: fork 1 48.7s (populate compile cache) → fork 2 38.5s (-21% directional, n=2; cache 841 files/3MB); warm remote-turn-send 14ms–1556ms, `acceptedToRunStartedMedianMs=1872.5` (n=8), observed run-start <=2.3s; observed 2.5–9m gaps did not cause cold-init. These do NOT prove AC5a/b/d: AC5a median is above 1.5s and n<10; AC5b exceeds 6s and n<3; >15m gap not observed. AC4 landing reduction + AC7 RAM were not measured; AC8 UX UAT pass, but both required scenario receipts were not captured. See `MEASUREMENTS.md` for explicit acceptance debt.
- Fix round review-focused `a922294` (P1/P2 soi-fix-commits): heal stamp verify leaf-id + entry-count, baseline missing = conservative resync qua `runtime.switchSession` (không dispose), compile-cache status map đúng Node constants (0=FAILED/1=ENABLED/2=DISABLED).
- UAT feedback web `70706bc` + `c78de2e` + `306caf9` + `d2d5609`: thinking/prose/answer stream live, thinking + tool detail mở sẵn mặc định (auto-fetch khi mở), optimistic prompt echo tự huỷ 20s, jump-to-latest pill tròn 34px Tabler arrow-down, thinking text italic xám nhạt (light `#6b7280`/dark `#8a8f98`).
- Deploy production: Cloudflare Pages direct upload `li-quoc-app` branch `main` → `li.quoc.app` serve bundle mới (`index-PxEtMcSv.js`), root 200, unknown path 404; CSS production chứa `font-style:italic` + `min-height:34px` evidence. CF Pages token (Pages:Edit) lưu Bitwarden item `dash.cloudflare.com`.
- Push: `li-web/fix-create-open` through `2d5c85f` lên `origin/nguyendinhquocx/pi-app`; web code/UI commits through `d2d5609`, archive/measurements receipt at `2d5c85f`. ProDesk giữ nguyên build R8 — owner deploy riêng.
- Release disposition: owner explicitly authorized push + production deploy after UX UAT despite outstanding quantitative ACs; do not represent T6 as all-acceptance PASS. Residual gates are recorded in `MEASUREMENTS.md`.
- Measurement artifacts: kết quả đầy đủ trong [`MEASUREMENTS.md`](./MEASUREMENTS.md); raw analyzer JSON tại `.agent-workbench/li-web/t6-baseline-raw.json`, `t6-final-raw.json` (local workbench, không commit).

### Maintenance Context

- Đọc trước: `src/main/worker-manager-pool.ts` (pool defaults/LRU/compile-cache fork env), `src/worker/worker-runtime.ts` (single-init + fresh-check + stamp/heal + resync), `src/worker/worker-compile-cache.ts`, `apps/web/src/workbench/Workbench.tsx` (landing parallel + pending echo), `apps/web/src/workbench/Timeline.tsx` (streaming + default-open), `scripts/analyze-turn-start-perf.mjs` (analyzer).
- Invariants: sequence epoch/leaf contract T3 — stamp chỉ trusted khi disk leaf-id == runtime leaf-id và entry count khớp; ENOENT = typed `session_file_missing`; turn streaming bỏ qua fresh-check; heal chỉ chạy khi settle.
- Tests: `pnpm vitest run src/worker/__tests__/worker-fresh-check.test.ts src/worker/__tests__/worker-compile-cache.test.ts src/worker/__tests__/worker-single-init-cold-path.test.ts` + `pnpm vitest run apps/web/src/` + `pnpm typecheck` + `pnpm web:typecheck`.
- Known limitation: in-place edit cùng count+leaf-id không phát hiện được (owner-protocol mutations đi RPC); WSL worker không route `[perf]` vào `logs/main.log` (measurement chỉ native); laptop cold fork 38.5s là trần thực tế của máy.
