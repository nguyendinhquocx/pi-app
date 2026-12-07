# Turn-start perf results — baseline + per-task đo (SPEC-2026-12-06-li-worker-turn-start-perf)

> EP scope CODE T1–T5 DONE @ `b014729` (7 commits: T1 `01ab0a7`, T2 `2bcb45c`, T3 `ec7e4d5`,
> T4 `344df5f`, T5 `cb641da` + 2 self-review fix `a64bc81`, `b014729`). Self-review 2 reviewer
> read-only (batch bb510910): P2 import-crash node <22.8 + P1 prompt-on-disposed-session +
> P1 heal-hook sai lớp event + P2 stale stamp — đã vá hết trong scope, verify xanh.
> Điền số liệu sau khi build packaged chạy trên máy owner. Mọi phép đo cần **restart LiX**
> (cold/gap) được chuẩn bị script + protocol; EP không tự restart (constraint task) —
> parent tổng điều phối bước chạy đo.

## Baseline protocol (config cũ 4/15, đo sau commit T1, trước T2)

- **Build candidate:** `pnpm package:win` → `dist/win-unpacked/resources/app.asar`.
- **Smoke:** `node scripts/smoke-packaged-asar.mjs dist/win-unpacked/resources/app.asar` — PASS trước khi install.
- **Install laptop candidate (owner/parent):** backup `app.asar.pre-<sha>` → swap → restart LiX.
- **Kịch bản + n (spec T1.5):**
  - cold: restart app → mở session lần đầu, **n=3** (boot 1 loại nếu OS cache cold-first-run);
  - warm: gửi prompt khi worker sống, **n=10**;
  - landing: web open session → chuỗi 4 RPC → send, **n=10**;
  - gap>15m: để idle >15 phút (config TTL=15) → gửi tiếp, **n=1**.
- **Thu evidence:** `%APPDATA%\PI-Desktop\logs\main.log` — mọi dòng `[perf]` (host + worker route).
- **Phân tích:** `node scripts/analyze-turn-start-perf.mjs --since "<thời điểm bắt đầu đo>" --json`
  → median/max; p90 chỉ khi n≥10. Window landing thiếu RPC (5s timeout) bị đánh dấu
  `complete:false` và loại khỏi wall stats.
- **Paired T4:** trước T4 (sau T3) chạy lại bộ đo SDK import (`worker-init.t_sdk_loaded_ms`)
  làm pre-T4 paired baseline; sau T4 đo lại boot 2-3 (boot 1 = populate, loại).
  Gate: median SDK import giảm ≥20% so pre-T4 paired — không đạt → `git revert` commit T4
  (hoặc dùng kill-switch `LIX_DISABLE_COMPILE_CACHE=1` như roll-forward runtime). Code T4 hiện:
  fork env `NODE_COMPILE_CACHE=<userData>/v8-compile-cache` (main env không bị mutate) +
  worker bootstrap `enableCompileCache()` làm import đầu tiên của `src/worker/index.ts` +
  kill-switch runtime; `[perf] worker-init` giờ mang `compile_cache` status + dir thật.
  Script đo: `node scripts/analyze-turn-start-perf.mjs --since ... --json` (đọc worker-init).

## Bảng kết quả

| Kịch bản | Metric | Baseline (config 4/15, build @T1) | Sau T2 | Sau T3 | Sau T4 | Sau T5 |
|---|---|---|---|---|---|---|
| cold (n=3) | fork→init-done median/max ms | _pending restart đo_ | | | | |
| cold (n=3) | tổng tới run started ms | _pending_ | | | | |
| warm (n=10) | accepted→run started median/p90 ms | _pending_ | | | | |
| landing (n=10) | wall median/p90 ms (complete windows) | _pending_ | | | | |
| gap>15m (n=1) | send→run started ms (không fork mới) | _pending_ | | | | |
| worker-init | SDK import median ms (pre/post T4 paired) | _pending_ | | | | |

## Ghi chú đo

- `[perf] worker-init` có `t_sdk_loaded_ms` (ms từ entry handleInit → dynamic import SDK resolve,
  cùng đồng hồ `performance.now` của process) và `t_init_done_ms`.
- `[perf] cold-init` / `[perf] cold-load-session` đo host side trong ensureSessionWorker cold path.
- `[perf] t_load_session` / `t_set_capabilities` / `t_send_prompt` đo trong remote-host `send()`
  với chung `perfId` per send; `[perf] run-started` từ worker app-event phase started/running.
- `[perf] landing-rpc` per method + `[perf] landing-cluster` correlation clustering in-process
  (cùng sessionKey, window ≤2s, timeout 5s → complete:false, loại khỏi wall).
- `compile_cache` luôn `off` ở baseline (T4 mới bật).

## Limitations (fix-commits review round, 2026-12-06)

- Perf `[perf]` lines reach `logs/main.log` only for NATIVE workers (utilityProcess stdio → host electron-log). WSL-branch workers don't route stdout to the host sink — WSL scenarios are OUT of the measurement protocol (matches spec: WSL compile cache excluded).
- Fresh-check residual: in-place edits of pre-existing session lines that preserve entry count + leaf id are undetectable by the stamp/leaf/count invariants (owner-protocol mutations go through RPC; raw same-shape file surgery is the only gap). Append/rewrite/truncate ARE caught.

## Baseline (commit 01ab0a7 asar b9fd7b31, config cũ 4/15, đo 2026-12-07 11:21-11:50)

Analyzer: `node scripts/analyze-turn-start-perf.mjs --since "2026-12-07T11:21:00+07:00" --json`

- COLD (n=3, restart 11:21:22): forkToInitDone median **39.9s** (max 57.0s); loadSession median **45.4s** (max 69.0s). Tệ hơn comment code 16-30s nhiều.
- WARM send (n=5): loadSession median **107.7s** (!), setCapabilities 2.35s, sendPrompt 720ms, acceptedToRunStarted 2.0s. Warm send vẫn đi qua full reload ~2 phút — đúng double-init/reload path T3 đánh sập.
- UX vỡ đo được: 2x t_send_prompt-failed "No session" (sends khi worker chưa init), Worker init timeout 60s khi session.create (fork 57s gần trần), socket close 4001.
- LANDING (production web cũ, tuần tự): 68 clusters / 4 complete, wall median 1.9s — RPC phân tán, model.list tới 2.9s.

## Incident T6 apply (2026-12-07 11:53): BOM + elevated child

- `Set-Content -Encoding UTF8` (PS 5.1) ghi UTF-8 WITH BOM; electron-store/conf `JSON.parse` không strip BOM → main process nổ `SyntaxError: Unexpected token` ngay khi khởi động. Data không mất; fix = rewrite bằng Python `json.dump(ensure_ascii=True)` (thuần ASCII, không BOM). Lesson: script đụng file electron-store phải ghi `[IO.File]::WriteAllText` với `UTF8Encoding($false)` hoặc Python ASCII.
- Script apply chạy elevated → `Start-Process LiX` inherit admin token → process LiX elevated, shell thường Stop-Process bị Access denied. Fix = kill bằng elevated task riêng, start app từ shell non-elevated.
- Apply final lặp lại an toàn: asar `FEEDA018` còn nguyên, config sạch, LiX restart non-elevated 12:07.

## FINAL (commit a922294 asar FEEDA018 + overrides removed, đo 2026-12-07 12:07-12:35)

Analyzer: `node scripts/analyze-turn-start-perf.mjs --since "2026-12-07T12:07:00+07:00" --json` (108 events)

- FORK 1 (populate compile cache): forkToInitDone **48.7s** — ngang baseline cold, kỳ vọng đúng (lần này chỉ để ghi cache).
- FORK 2 (compile cache ấm): forkToInitDone **38.5s** — **-21% vs fork 1** (n=2; not a robust median). Cache dir non-empty: 841 files / 3MB, 2 node versions v24.21 native + v22.22 WSL. T4 code retained after this directional evidence + successful tests; formal paired median gate remains under-sampled.
- WARM sends (worker ấm): remote-turn-send **14ms / 1174ms / 1556ms**; setCaps 136ms; sendPrompt 6-118ms; run-started <=2.3s sau gửi. Baseline warm loadSession 107.7s biến mất hoàn toàn — fresh-check fast path hoạt động (không còn reload, không còn "No session").
- IDLE=0 (T2): observed gaps 2.5–9 minutes did not cause a new cold-init; worker stayed alive and sends used the fast path. Required >15m scenario was not observed, so AC5d remains unverified.
- LANDING: đo trên production web CŨ (tuần tự, chưa có T5) — wall median 1.89s; đo lại sau khi deploy web mới.

## Acceptance disposition (spec rev 3)

Owner explicitly authorized push + production deployment after UX UAT. This is **ship with acceptance debt**, not a claim that every quantitative AC passed.

- AC5a warm `turn.send → run started` <=1.5s (n=10): **NOT MET / insufficient evidence**. Analyzer `acceptedToRunStartedMedianMs=1872.5` (n=8; target n=10), so sample median exceeds threshold by ~0.37s and is short 2 samples. `remote-turn-send` duration 14–1556ms is a different metric and must not be used as AC5a evidence.
- AC5b cold fork→init <=6s median (n=3): **NOT MET / incomplete sample**. Laptop fork2 38.5s (fork1 48.7s), only n=2; exceeds 6s and is short 1 run.
- AC5c landing -40%: **NOT MEASURED** after deploying T5; final landing entries still came from old production web, not the candidate.
- AC5d gap>15m no new fork: **NOT VERIFIED**. Observed gaps were 2.5–9 minutes; these do not substitute for the required >15m scenario.
- AC4/T5 landing median reduction >=40% on same fixture: **NOT VERIFIED**; no post-deploy n=10 complete windows.
- AC6 tests: web 212/212 + web:typecheck PASS; scoped combined suite 356/357 because of one known pre-existing `worker-http-connect.test.ts` failure on Node >=22 (file outside diff). Do not call the entire suite green.
- AC7 RAM (6 bound workers <=3GB): **NOT MEASURED**.
- AC8: owner accepted desktop/local-web UX after feedback; observed evidence confirms prompt echo/live stream/default-open visuals, but no explicit receipt for both required scenarios (gap >15m and external TUI edit → web prompt). Mark as UX UAT PASS, not scenario-complete AC8.
