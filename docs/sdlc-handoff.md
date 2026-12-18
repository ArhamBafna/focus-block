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

---

## 2. What Is Left To Do

Ordered roughly from **highest value / lowest effort** to **larger architectural cleanups**:

### Quick Wins (Small, High-Leverage)
1. **Add a Triage-to-Evidence PR template (Section 5 of audit):**
   * Create `.github/pull_request_template.md` requiring every PR to include:
     * Proof artifact (screenshot, `.\scripts\verify.bat` output, or test output).
     * *"What bad example, missing lint rule, or verification gap allowed this bug?"* (the meta-loop).
2. **Ban `Invoke-Expression` in `.bat` files mechanically (Section 4 of audit):**
   * Extend [lint-scripts.ps1](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/scripts/lint-scripts.ps1) to scan `scripts/*.bat` for `Invoke-Expression` / multi-line PowerShell, then remove that prose rule from [AGENTS.md](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/AGENTS.md).
3. **Extract `handleMockRequest` out of `desktop/src/lib/ipc.ts` (Section 1 of audit):**
   * Move the ~480-line browser `localStorage` mock (lines 181–659 of [ipc.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/src/lib/ipc.ts)) into a separate dev/test file so agents reading `ipc.ts` don't confuse mock logic with real IPC.

### Larger Cleanups (Feature-Free Week / Planned Slices)
4. **Split the two "God files" (Section 1 of audit):**
   * [session_manager.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/session_manager.rs) (~4,082 lines) -> split into focused modules (e.g., `session_lifecycle`, `challenges`, `temp_allow`, `schedules`, `site_lists`).
   * [service-worker.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/background/service-worker.ts) (~2,365 lines) -> split into focused modules (e.g., `rules`, `sync`, `schedules`, `challenges`, `temp_allow`).
5. **Share/generate IPC types from Rust (Section 1 of audit):**
   * Generate TypeScript types from [protocol.rs](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/crates/focus-core/src/protocol.rs) (e.g. via `ts-rs` or `schemars`) instead of hand-mirroring them in [desktop ipc.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/src/lib/ipc.ts) and [extension ipc.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/popup/lib/ipc.ts).
6. **Enforce WisprFlow UI tokens mechanically (Section 1 & 4 of audit):**
   * Add a lint/style check banning `#000000`, `#ffffff`, purple gradients, and raw Unicode warning symbols (`⚠`, `●`) in `.tsx`/`.css` files.
7. **Wire real `focus-native-host` into Playwright E2E (Section 2 of audit):**
   * Currently [05-two-way-sync.spec.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/tests/e2e/specs/05-two-way-sync.spec.ts) still uses [native-storage-mock.ts](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/tests/e2e/native-storage-mock.ts). Connecting Chrome's native host directly to the isolated `focus-service` pipe would close the last cross-process gap.
8. **Optional ablation test on `graphify`-first rule (Section 4 of audit):**
   * Compare agent speed/accuracy with vs. without the `graphify` pre-read rule on 2 representative tasks.
