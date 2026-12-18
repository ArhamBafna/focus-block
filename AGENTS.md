at start of each new chat, read "C:\Users\bafna_sb19qr0\Desktop\AGENTS.md" once and follow it throughout the chat.

a distraction blocking service.

The functionality should mimic apps like freedom.to + additional features not in those.

The UI/UX Design should be that of wisprflow.com (design tokens and palettes are implemented in `apps/desktop/src/App.css` and `apps/extension/popup/App.css`). When creating any visual modifications, those must be used as reference.

For Chrome extensions, use:

- `.agents\skills\chrome-extension\SKILL.md`: Manifest V3 architecture, background service worker, `declarativeNetRequest` blocking rules, storage, and TypeScript/Vite build.

- There are two user-facing parts: desktop app `apps/desktop/` and Chrome extension `apps/extension/`. For feature request, find which part(s) affected and change.
- Shared IPC TypeScript types in `packages/shared/src/generated/ipc.ts` are auto-generated from `crates/focus-core/src/{protocol,session}.rs` by `cargo test -p focus-core`. Never edit `generated/ipc.ts` by hand; edit the Rust structs and re-run `cargo test -p focus-core`.

## Launch & Test Scripts

All runnable scripts live in `scripts/`:
- **Start App**: `.\scripts\start.bat`
  - Default: Starts all (service + extension build + desktop app)
  - `-DesktopOnly` (or `-d`): Starts desktop app + service
  - `-ExtensionOnly` (or `-e`): Builds Chrome extension only
  - `-ServiceOnly` (or `-s`): Starts background service only
- **Run Verification (Isolated Service)**: `.\scripts\verify.bat` (no Admin UAC; runs `focus-service` in practice mode against a temp DB & pipe). See `docs/verify-map.md` for feature entry points.
- **Run Tests**: `.\scripts\test.bat`
  - Default: Runs all 4 test suites (Rust backend, Extension unit, Desktop UI, Extension E2E)
  - `-RustOnly` (or `-r`): Runs Rust backend tests only
  - `-ExtensionOnly` (or `-e`): Runs Chrome extension unit tests only
  - `-DesktopOnly` (or `-d`): Runs Desktop UI tests only
  - `-E2EOnly` (or `-e2e`): Runs Chrome Extension Playwright E2E suite
  - `-Headed` (or `-v`): Runs E2E Playwright tests visibly in a live browser window (can be combined with `-E2EOnly`, e.g. `.\scripts\test.bat -E2EOnly -Headed`)

### Script Architecture Standards
- All shell automation logic resides in dedicated, pure `.ps1` files (e.g. `start.ps1`, `test.ps1`).
- `.bat` files are thin shims that invoke their `.ps1` counterpart with `-ExecutionPolicy Bypass`.
- Validate script syntax and `.bat` shim rules via `.\scripts\lint-scripts.ps1` (enforced in CI).

## Agent skills

### Issue tracker

Issues live in GitHub Issues (`ArhamBafna/focus-block`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `GLOSSARY.md` + `docs/adr/` at the repo root, written by `/domain-modeling` (directly or via `/grill-with-docs`). See `docs/agents/domain.md`.

## Test Map

- Extension E2E: `cd tests/e2e && npx playwright test`
  - Specs: `tests/e2e/specs/` (`01-focus-blocking`, `02-lockdown-whitelist`, `03-schedule`, `04-presets-and-challenges`)
- Extension Unit: `cd apps/extension && npm test`
  - Background: `apps/extension/background/__tests__/` (`rules`, `schedule`, `scheduled-stop-suppression`, `session-brain`)
  - Popup: `apps/extension/popup/` (`lib/__tests__/ipc`, `lib/__tests__/schedule-crud`, `lib/__tests__/singleFlight`, `lib/__tests__/storage`, `components/__tests__/ChallengeGate`, `pages/__tests__/Whitelist`)
- Desktop UI: `cd apps/desktop && npm test`
  - `apps/desktop/src/pages/Home.test.tsx`, `apps/desktop/src/lib/ipc.*.test.ts`
- Rust Backend: `cargo test --workspace`
  - `crates/focus-core/src/`, `crates/focus-store/src/`, `apps/desktop/src-tauri/src/lib.rs`
