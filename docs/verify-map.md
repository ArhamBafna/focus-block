# Verification & Entry-Point Map

Use this map to verify changes against real FocusBlock behavior without needing Admin UAC or touching `C:\ProgramData\FocusBlock\data.db`.

## Quick Commands

| What you changed | Verification command | What counts as proof |
| --- | --- | --- |
| Background service, SQLite store, IPC, session/lock rules | `.\scripts\verify.bat` | Clean transcript of `Health -> AddBlocklist -> StartSession -> Lock Refusal -> StopChallenge -> StopSession -> GetActivePolicy` over an isolated named pipe + temp DB |
| Rust workspace logic | `cargo test --workspace` | All workspace unit & integration tests pass |
| Chrome extension popup / background worker / blocking rules | `.\scripts\test.bat -e` and `.\scripts\test.bat -e2e` | Vitest unit tests + Playwright real-Chromium extension E2E (`tests/e2e/specs/`) pass |
| Desktop UI (`apps/desktop`) | `.\scripts\test.bat -d` | Vitest + React Testing Library checks pass |
| PowerShell automation scripts | `.\scripts\lint-scripts.ps1` | All `.ps1` scripts parse cleanly |

## Practice Mode Flags (`focus-service`)

`focus-service --console` supports isolated flags for local and CI verification:

- `--db-path <path>` — uses a temporary SQLite file instead of `C:\ProgramData\FocusBlock\data.db`.
- `--pipe-name <name>` — binds an isolated Windows named pipe instead of `\\.\pipe\focusblock`.
- `--no-app-enforce` — uses `NoopEnforcement` so no host processes are terminated.

## Feature-to-Entry-Point Map

| Feature | Rust / Backend Entry | Desktop UI Entry | Extension Entry |
| --- | --- | --- | --- |
| Session & Lock Authority | `service/focus-service/src/session_manager.rs` | `apps/desktop/src/pages/Home.tsx` | `apps/extension/background/service-worker.ts` |
| Stop Challenges | `service/focus-service/src/session_manager.rs` | `apps/desktop/src/components/ChallengeGate.tsx` | `apps/extension/popup/components/ChallengeGate.tsx` |
| Two-Way Sync & Native Bridge | `service/focus-service/src/native_host.rs` | `apps/desktop/src/lib/ipc.ts` | `apps/extension/background/service-worker.ts` |
| App Blocking (Windows) | `service/focus-service/src/app_enforcement.rs` | `apps/desktop/src/pages/Blocklists.tsx` | — |
| Schedules | `service/focus-service/src/session_manager.rs` | `apps/desktop/src/pages/Schedule.tsx` | `apps/extension/popup/pages/Schedule.tsx` |
