# SDLC Reinvention Handoff

Written: 2026-12-17  
Baseline before this work: `5410087`  
Current `main` HEAD: `7b9722c`  
Latest all-green GitHub Actions run: [Run 50196631909](https://github.com/ArhamBafna/focus-block/actions/runs/50196631909) (5 / 5 jobs passed)

This handoff tracks everything from the **Phase 1 SDLC Audit**: what is already **Done**, what is **Left To Do**, and what **Next Steps** give the highest return.

---

## 1. What We Fixed (Done)

### A. Automatic Quality Checks & Clean Codebase (`#1`)
Commits: `a498a79`, `7b9722c`
* **Rust CI gates:** [ci.yml](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/.github/workflows/ci.yml) now runs `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, and `cargo test --workspace` on `windows-latest` (matching your real local OS instead of Linux stubs).
* **TypeScript / React linting:** Added flat ESLint configs ([desktop eslint.config.js](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/eslint.config.js), [extension eslint.config.js](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/eslint.config.js)) banning `any` (`@typescript-eslint/no-explicit-any: error`) and enforcing `react-hooks/exhaustive-deps: error`. Both are wired into `npm run lint` and CI.
* **Stricter extension TypeScript:** Enabled `noUnusedLocals: true` and `noUnusedParameters: true` in [apps/extension/tsconfig.json](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/tsconfig.json).
* **Removed existing shortcuts:** Cleaned up all 41 `any` escapes, 5 phantom `eslint-disable` comments, and the `@ts-expect-error` in [vite.config.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/vite.config.ts).

### B. Agent Rules & Skills Cleanup (`#2`)
Commits: `0dea844`, `b8e11c0`
* Removed the broken `chrome-devtools-cli` reference from [AGENTS.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/AGENTS.md).
* Removed the redundant `.agents/skills/chrome-extensions/` folder and kept `.agents/skills/chrome-extension/` (which matches FocusBlock's Manifest V3 + Vite + `declarativeNetRequest` setup).
* Kept your hardcoded Desktop `AGENTS.md` path, `graphify` auto-rebuild hook, and `unslop` reference per your instructions.

### C. Isolated "Practice Mode" & Windows CI Verification (`#3`)
Commits: `b8e11c0`, `046267d`
* **Unprivileged practice mode:** `focus-service --console` now supports `--db-path <path>`, `--pipe-name <name>`, and `--no-app-enforce` ([main.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/main.rs), [service.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/service.rs), [enforcement.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/enforcement.rs)).
* **One-command verification:** Added [verify_flow.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/examples/verify_flow.rs), [verify.ps1](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/scripts/verify.ps1), and [verify.bat](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/scripts/verify.bat) to test real named-pipe IPC, session locks, and stop challenges against a temp DB without Admin UAC.
* **Entry-point map:** Created [verify-map.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/docs/verify-map.md) and linked it in [AGENTS.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/AGENTS.md).
* **CI E2E:** Added the `windows-verify` job in [ci.yml](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/.github/workflows/ci.yml) running `./scripts/verify.ps1` and Playwright extension E2E. Fixed the service-worker startup race in [helpers.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/tests/e2e/helpers.ts) and updated [03-schedule.spec.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/tests/e2e/specs/03-schedule.spec.ts) to match ADR-0002's active-schedule delete lock.

### D. Realistic Property-Based Tests & Visual Statechart (`#4`)
Commit: `0c7a2ee`
* **Rust (`proptest`):** Added [session_properties.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/session_properties.rs) testing realistic user action sequences against ADR-0002 invariants (challenge settings frozen mid-session, single-use session-bound stop passes, 5-allow cap & 30–150s wait ladder, and schedule suppression until window end).
* **Extension (`fast-check`):** Added [properties.test.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/background/__tests__/properties.test.ts) testing realistic offline edits, LWW sync convergence, lock refusals, and temp-allow caps.
* **Visual statechart:** Created [session-statechart.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/docs/session-statechart.md) showing the full session lifecycle from the user's perspective.

### E. Triage-to-Evidence PR Template, Script & UI Token Lints, IPC Split & Typegen
* **Triage-to-Evidence PR template:** Added [.github/pull_request_template.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/.github/pull_request_template.md) requiring a proof artifact and root-cause meta-loop answer on every PR.
* **Batch `.bat` shim enforcement:** Updated [lint-scripts.ps1](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/scripts/lint-scripts.ps1) to ban `Invoke-Expression` / `iex` in `scripts/*.bat`, and removed the redundant prose rule from [AGENTS.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/AGENTS.md).
* **Desktop mock IPC extraction:** Moved `handleMockRequest` and `MockRequestData` out of [ipc.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/src/lib/ipc.ts) into [ipc-mock.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/src/lib/ipc-mock.ts).
* **Rust-to-TypeScript IPC type generation:** Added `ts-rs` to [session.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/crates/focus-core/src/session.rs) and [protocol.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/crates/focus-core/src/protocol.rs) so `cargo test -p focus-core` generates [generated ipc.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/packages/shared/src/generated/ipc.ts), consumed via [types.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/packages/shared/src/types.ts) in desktop and extension IPC layers. Documented this in [AGENTS.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/AGENTS.md).
* **WisprFlow UI token linter:** Added [lint-ui-tokens.ps1](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/scripts/lint-ui-tokens.ps1) (wired into [ci.yml](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/.github/workflows/ci.yml) and [test.ps1](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/scripts/test.ps1)) banning `#000000`, raw `#ffffff` outside `--color-white` in `App.css`, CSS gradients, and raw `⚠` / `●` Unicode symbols in `.tsx`/`.css` files.

### F. Split `session_manager.rs` and `service-worker.ts` into Focused Modules
* **Rust service session manager (`service/focus-service/src/session_manager/`):** Split `session_manager.rs` into `mod.rs`, `session_lifecycle.rs`, `challenges.rs`, `temp_allow.rs`, `schedules.rs`, `site_lists.rs`, and `tests.rs`, re-exporting the exact same public interface (`SessionManager`, `default_db_path`, `parse_time_hh_mm`, `schedule_is_active_at`, `schedule_overlaps_active_session`, `validate_schedule`) with zero behavior change.
* **Extension background service worker (`apps/extension/background/`):** Split `service-worker.ts` into `storage.ts`, `rules.ts`, `challenges.ts`, `temp_allow.ts`, `schedules.ts`, `sync.ts`, and `session.ts`, keeping `service-worker.ts` as the entry point with all public exports, Chrome message handlers, storage listeners, and alarm handlers preserved identically.
* **Verification:** `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, `apps/extension` (`npm run lint`, `npx tsc --noEmit`, `npm test`, `npm run build`), `.\scripts\test.bat` (all 5 suites including Playwright E2E), and `.\scripts\verify.bat` all passed unchanged.

---

## 2. What Is Left To Do

1. **Wire real `focus-native-host` into Playwright E2E (Section 2 of audit):**
   * Currently [05-two-way-sync.spec.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/tests/e2e/specs/05-two-way-sync.spec.ts) still uses [native-storage-mock.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/tests/e2e/native-storage-mock.ts). Connecting Chrome's native host directly to the isolated `focus-service` pipe would close the last cross-process gap, though it requires careful Windows Registry / temp-profile isolation and pre-built Rust binaries.

---

## 3. To Do Later

These items are intentionally deferred for a dedicated cleanup or experiment pass. Any agent picking them up should follow the exact scope and verification rules below:

1. **Optional ablation test on the `graphify`-first rule:**
   * **Goal:** Measure whether requiring `graphify query` before `Read`/`Grep`/`Glob` in `AGENTS.md` actually improves agent speed, token/tool efficiency, or answer accuracy.
   * **Method:** Pick 2 representative codebase tasks (for example: tracing a desktop UI button to its `focus-service` handler, and tracing a setting from UI to SQLite persistence). Run two fresh agent sessions per task — one with the `graphify`-first rule active, and one with it removed — and compare wall-clock duration, number of file reads/tool calls, and final answer accuracy.
   * **Decision rule:** Keep the `graphify`-first rule only if it measurably wins on speed, cost, or accuracy; otherwise simplify or remove it.
