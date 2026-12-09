# Code Review — Issue #70 & Sub-Issues

This document consolidates the sub-agent code reviews for the commits addressing GitHub Issue #70 (`Map: getting FocusBlock from audit to publishable`) and its sub-issues.

**Review Status:**
- **Section 1 (Rust Backend, IPC, SQLite Store, Rust Dependencies):** Completed (`opencode/deepseek-v4.1-flash-free`)
- **Section 2 (NSIS Installer, Uninstaller, Windows ACL Hardening, Launcher):** Completed (`opencode/deepseek-v4.1-flash-free`)
- **Section 3 (Chrome Extension, Desktop UI, Icon Generator, CI / Supply Chain):** Completed (`antigravity/gemini-4-hydrogen`, medium)
- **Section 4 (Privacy Policy, Chrome Web Store, Domain Docs / Glossary / ADR):** Completed (`antigravity/gemini-4-hydrogen`, medium)

---

## Section 1: Rust Backend, IPC, SQLite Store, and Rust Dependency Upgrades

**Commits in scope:** `08af853` (Rust files only), `b907975`, `410278b`.

### Verdict

The `rusqlite` upgrade and the IPC pipe change are sound. The store cap is correct for the paths it covers, but it is not an actual invariant because preset lists bypass it. The process-watcher re-subscription logic is functionally correct, but it introduces a blocking retry inside the service's single mutex and its "bounded attempts" claim does not hold.

### Findings

#### F1 — Medium — The 2000-entry cap is bypassable through presets, which is exactly the payload the cap exists to bound

**Where:**
- `crates/focus-store/src/store.rs:187-223` — cap enforced only in `add_domain_to` (used by `add_blocklist` / `add_whitelist`).
- `crates/focus-store/src/store.rs:377-406` — `create_preset` stores `blocklist` / `whitelist` with no cap and no normalization.
- `service/focus-service/src/session_manager.rs:558-591` — a preset's lists become `session.blocklist_snapshot` / `whitelist_snapshot` verbatim.
- `service/focus-service/src/session_manager.rs:505-507` — `active_policy()` ships that snapshot to the browser.
- `apps/desktop/src/pages/Presets.tsx:21-23,54-60` — the Presets form splits a free-text paste with `parseDomains` and sends it straight to `createPreset`, with no cap in the UI.

**Why it is broken:**
The commit states the invariant as: "blocklist and whitelist writes are capped at 2000 entries … well inside Chrome's dynamic-rule ceiling and the 1 MB native-messaging frame." That holds for the two global tables and nothing else. A preset is a second, uncapped write path into the exact same enforcement payload, and it is reachable from the normal UI (pasting 20,000 domains into the preset field). Starting a session from that preset puts all 20,000 domains in the session snapshot.

Two concrete failure modes both end in the session showing as running while the browser is not blocked:
1. **Chrome rule ceiling:** `buildRules` emits two DNR rules per entry (`apps/extension/background/service-worker.ts:289-300`), so ~15,000 entries reach Chrome's 30,000 `MAX_NUMBER_OF_DYNAMIC_RULES`. `updateBlockingRules` (`service-worker.ts:362-378`) awaits `updateDynamicRules({ removeRuleIds, addRules })` with no try/catch and no pre-validation. Chrome rejects the whole batch atomically, the promise rejects, and `active_session` has already been written to storage (`service-worker.ts:1498` before `applyBlockingStateUnlocked()` at 1499). Old rules survive, and the new policy never lands.
2. **Native-messaging frame:** `service/focus-service/src/native_host.rs:14,369` rejects any response over 1 MiB, so a large enough preset causes the policy push to fail outright and the extension receives nothing.

**Fix:**
Enforce the ceiling where the list enters the session, not only where it enters a table:
- Apply `MAX_LIST_ENTRIES` (and `normalize_domain`) in `create_preset`, returning a clear error; and/or validate the snapshot in `start_session` (`session_manager.rs:596-603`) and refuse to start with a message telling the user to trim the preset.
- Defense in depth: have `syncNativePolicy` reject an oversized desktop snapshot with a logged error instead of letting `updateDynamicRules` throw after storage was already committed.
- Note: `MAX_LIST_ENTRIES` is `pub` in `store.rs` but not re-exported in `crates/focus-store/src/lib.rs:7` (which exports only `StoreError` and `FocusStore`), so no other crate can reference the limit and the extension carries a separate hard-coded `2000` (`service-worker.ts:183`). Re-export it if it is meant to be one shared constant.

---

#### F2 — Medium — Re-subscription blocks the service's async tick while the manager mutex is held

**Where:**
- `service/focus-service/src/app_enforcement.rs:615-635` — `tick` calls `self.apply(&targets)` inline.
- `service/focus-service/src/app_enforcement.rs:570` — `apply` blocks on `init_rx.recv_timeout(Duration::from_millis(2000))`.
- `service/focus-service/src/service.rs:226-236` — the timer task holds `timer_mgr.lock().await` for the whole `guard.tick().await`, and the IPC handler (`service.rs:211-217`) locks the same mutex.

**Why it is risky:**
`AppEnforcer::tick` is synchronous and is awaited from the timer task while the single `Mutex<SessionManager>` is held. If WMI hangs instead of erroring (the exact case the 2 s `recv_timeout` exists for), each re-subscribe attempt parks that mutex for up to 2 s. Up to three attempts per death means up to ~6 s in which every IPC request queues: `StopSession`, `GetStatus`, the desktop UI, and the session-expiry check all stall. The desktop client has no request timeout (`apps/desktop/src/lib/ipc.ts`), so the UI freezes. Because the timer uses the default `MissedTickBehavior::Burst`, catch-up ticks fire back to back, compressing the retries into near-continuous mutex holding.

**Fix:**
Do not re-subscribe inline in `tick`. Record a deadline (`next_resubscribe_at: Option<Instant>`), spawn the watcher attempt without waiting for readiness, and have subsequent ticks poll `handle.is_finished()` / a readiness flag. At minimum, make the readiness wait non-blocking (`try_recv` + state machine) so the manager mutex is never held across it.

---

#### F3 — Low — The attempt budget is refunded by a single liveness sample, so `MAX_RESUBSCRIBE_ATTEMPTS` is not a real bound

**Where:** `service/focus-service/src/app_enforcement.rs:601-608` (refund) vs. `:54-57` (comment claiming unbounded retries are prevented).

**Why:**
The refund condition is "handle not finished at this tick." A re-subscribed watcher that lives just past one tick boundary then dies refunds the attempt it just consumed, so the counter oscillates `0 -> 1 -> 0 -> 1` and never reaches 3. During such a loop the enforcer also keeps reporting `EnforcementMode::KernelEvents` between deaths instead of settling on `PollingFallback` (though `apply`'s sweep means there is no actual enforcement gap).

**Fix:**
Refund only after proven uptime: record `subscription_started_at` on a successful `apply` and refund one attempt per full `2 * FALLBACK_POLL_INTERVAL` of continuous liveness, not per tick observation.

---

#### F4 — Informational — `reject_remote_clients(true)` is a no-op; the pipe already rejected remote clients

**Where:** `crates/focus-ipc/src/server.rs:52-55`.

**Why:**
In the pinned `tokio 1.54.1` (`Cargo.lock:3965`), `ServerOptions::new()` already sets `reject_remote_clients: true`, and `create_with_security_attributes_raw` honors it (`tokio-1.54.1/src/net/windows/named_pipe.rs:1779, 2323-2327`). Keeping the explicit call is reasonable, but the comment ("Without this flag the AU and IU ACEs below also admit network principals over SMB") is factually wrong. The real residual exposure is that the SDDL at `server.rs:25` still grants `GRGW` to `AU` and `IU`, allowing every local account to drive every IPC verb.

---

### Adjacent Pre-Existing Issue (Interacts with Snapshot Work)

- `service/focus-service/src/session_manager.rs:149-157` + `:752-772`: `AddBlocklist` is not covered by `session_locked_message` (`:732-747` only blocks removals and whitelist edits), and `sync_active_site_lists` replaces the session snapshot with the **global** list rather than merging. During a preset session whose custom blocklist is not in the global table, adding any single domain from the popup or desktop rewrites `blocklist_snapshot` to the global list and silently drops the preset's entries.

### Verified Clean & Test Gaps (Section 1)

- `cargo check --workspace --all-targets` passed with no warnings in touched files; `cargo test -p focus-store` passed 19/19; `test_enforcement_mode_never_claims_kernel_events_while_degraded` passed.
- `rusqlite 0.43.0` / `libsqlite3-sys 0.40.0` / bundled SQLite `3.54.1` confirmed; `url 2.5.9` and `cookie 0.18.3` confirmed patch-level; `i64`/`u64` conversions at `store.rs:433-435, 648` are safe.
- **Test gaps:** No test covers the 2000-entry cap (at limit, over limit, duplicate at limit), and the re-subscription / refund logic (F2/F3) is untested.

---

## Section 2: NSIS Installer, Uninstaller, Windows ACL Hardening, and Launcher

**Commits in scope:** `08af853` (installer parts), `350da7c`, `5ccb8c4` (`apps/desktop/src-tauri/nsis-hooks.nsi`, `service/focus-service/install/install-focusblock.ps1`, `scripts/start.ps1`, `docs/installer.md`).

### Summary Table

| # | Severity | Where | Issue |
|---|----------|-------|-------|
| 1 | **Critical** | `nsis-hooks.nsi:90-119` | Every upgrade deletes `data.db` and the whole folder; history is wiped |
| 2 | **High** | `nsis-hooks.nsi:96-97,101-103,106,115-116` | Fixed 3 s sleep vs. an 8 s shutdown budget; deletion failures are silent, so history can survive uninstall |
| 3 | **High** | `install-focusblock.ps1:47-51` | Still strips inheritance before granting; on non-English Windows the grant always fails and leaves an empty DACL |
| 4 | Medium | `nsis-hooks.nsi:50-53`, `start.ps1:411` | ACL failure detection ignores the child `/T` steps that actually protect `data.db` |
| 5 | Medium | `start.ps1:398-419` | After a real install, a non-elevated `-DesktopOnly` run cannot write the DB, and the warning blames the wrong cause |
| 6 | Low | `docs/installer.md:42-47` | Uninstall section was never updated for the database/folder deletion |
| 7 | Low | `start.ps1:404` vs `nsis-hooks.nsi:38-48` | The dev account's explicit Full Control ACE survives a later real install |
| 8 | Low | `start.ps1:288-329`, `lib.rs:39-46` | `%LOCALAPPDATA%\FocusBlock` (dev manifest, dev exes, icon cache) survives uninstall |

### Detailed Findings

#### 1. Critical — An upgrade wipes the history database

**Location:** `apps/desktop/src-tauri/nsis-hooks.nsi:90-119` (`NSIS_HOOK_PREUNINSTALL`), especially lines `96-106` and `115-116`.

**Mechanism:**
Tauri inserts `NSIS_HOOK_PREUNINSTALL` unconditionally as the first thing in `Section Uninstall`. On an upgrade, the new installer runs the previously installed `uninstall.exe` in place (with `/UPDATE` for auto-updates, or with `_?=$PreviousInstallDir` on manual reinstalls where the default radio option is "uninstall before installing"). Because `NSIS_HOOK_PREUNINSTALL` is unguarded, every upgrade runs:
`sc stop` -> `Sleep 3000` -> `Delete data.db` / `-wal` / `-shm` -> `sc delete` -> `DeleteRegKey` -> `Delete manifest` -> `RMDir /r "$APPDATA\FocusBlock"`.

The new install then recreates an empty database, silently destroying the user's focus history on both manual upgrades and `/UPDATE` auto-updates. Additionally, Tauri's `CheckIfAppIsRunning "$INSTDIR\desktop.exe"` runs *after* this hook, so if the user has the app open and cancels the prompt, the upgrade aborts with the service, manifest, and database already deleted.

**Fix:**
Keep the service stop/delete and registry cleanup, and gate the destructive data/folder deletion on this not being a reinstall/upgrade (checking `$UpdateMode = 1` or `_?=` in `$CMDLINE`, verified against `@tauri-apps/cli` 2.12.x's NSIS template). Add an end-to-end upgrade test: install v1, create a session, install v2, and assert `data.db` still contains the session.

---

#### 2. High — The uninstaller races the service stop, and every failure is silent

**Location:** `nsis-hooks.nsi:96-97`, `101-103`, `106`, `115-116`.

**Mechanism:**
`sc.exe stop` returns immediately once SCM enters `STOP_PENDING`. The service's own `SHUTDOWN_BUDGET` is 8 seconds (`service.rs:12`), so `Sleep 3000` is insufficient during an active session. If the service is in `START_PENDING` (e.g., restarted by recovery actions at `install-focusblock.ps1:77`), `sc stop` fails with 1061. While SQLite holds `data.db` open without `FILE_SHARE_DELETE`, `Delete` fails silently and `RMDir /r` skips the locked file, leaving history behind after uninstall. The live process also locks `$INSTDIR\focus-service.exe`, leaving an orphaned install directory.

**Fix:**
Query `sc.exe query FocusBlockService` and poll until `STOPPED` (up to ~30 s) instead of a fixed `Sleep 3000`, falling back to `taskkill /f /im focus-service.exe` if needed. Verify `data.db` is gone after deletion and surface an error if it remains.

---

#### 3. High — `install-focusblock.ps1` still strips before granting, and its grants fail on non-English Windows

**Location:** `service/focus-service/install/install-focusblock.ps1:47-51`.

**Mechanism:**
1. **Ordering:** Line 47 calls `/inheritance:r` *before* line 48 calls `/grant:r`. On a folder whose ACEs are inherited, `/inheritance:r` empties the DACL first, locking the running SYSTEM service out of `data.db` (and leaving an empty DACL if line 48 fails or is interrupted).
2. **Localized names:** `NT AUTHORITY\SYSTEM`, `BUILTIN\Administrators`, and `BUILTIN\Users` fail to resolve on non-English Windows (`LookupAccountName` is localized), so `icacls` fails and throws *after* line 47 has already emptied the DACL — deterministically bricking service access to the database on non-English Windows.

**Fix:**
Mirror `nsis-hooks.nsi:33-40` using SIDs (`*S-1-5-18`, `*S-1-5-32-544`, `*S-1-5-32-545`) and grant-before-strip ordering, including `*S-1-5-32-545:(R)` for the manifest grant at line 61.

---

#### 4. Medium — ACL failure detection ignores the child `/T` steps that actually protect `data.db`

**Location:** `nsis-hooks.nsi:50-53`, `scripts/start.ps1:411`.

Both scripts only check exit codes on the folder-level grants and discard the exit codes of `/remove:g`, `/inheritance:r`, and the child `/T /C` steps (`nsis-hooks.nsi:47-48`, `start.ps1:417-418`). If stripping inheritance on `data.db` fails, `data.db` remains readable by all local accounts while the installer reports success.

**Fix:**
Accumulate all `ExecWait` / `$LASTEXITCODE` results and warn on any non-zero, or verify `icacls "$APPDATA\FocusBlock\data.db"` contains no `S-1-5-32-545` entry.

---

#### 5. Medium — Dev launcher breaks after a real install and blames the wrong cause

**Location:** `scripts/start.ps1:398-419`.

After a real install, running `.\scripts\start.bat -DesktopOnly` from a non-elevated terminal fails every `icacls` call with access denied, prints a misleading warning ("Another local account may be able to read the focus history"), and then the dev service fails immediately because it cannot open `data.db` for writing.

**Fix:**
Check elevation and write access to `$dataDir\data.db` before starting, and print an accurate message (re-run elevated or use a per-user dev database).

---

#### 6. Low — `docs/installer.md` uninstall section is stale

**Location:** `docs/installer.md:42-47`.

Still omits deletion of `data.db`, `-wal`, `-shm`, and `%ProgramData%\FocusBlock`.

---

#### 7. Low — Dev account's explicit Full Control ACE survives a later real install

**Location:** `scripts/start.ps1:404` vs. `nsis-hooks.nsi:38-48`.

`start.ps1` grants the signed-in developer account `(OI)(CI)(F)` explicitly. The installer only strips `Users` and inherited ACEs, so that explicit ACE survives a later production install. Long-term fix: give the dev console service a per-user data directory instead of writing into `%ProgramData%`.

---

#### 8. Low — `%LOCALAPPDATA%\FocusBlock` survives uninstall

**Location:** `scripts/start.ps1:288-329`, `apps/desktop/src-tauri/src/lib.rs:39-46`.

Dev launcher artifacts (`focus-service.exe`, `focus-native-host.exe`, `com.focusblock.bridge.json`, icon cache) under `%LOCALAPPDATA%\FocusBlock` are not removed on uninstall.

---

### Pre-Existing Issues Flagged in Section 2

1. **`nsis-hooks.nsi:87`:** `SetShellVarContext current` at the end of `NSIS_HOOK_POSTINSTALL` causes Tauri's finish-page desktop shortcut (`CreateOrUpdateDesktopShortcut`) to be created on the elevated admin's desktop instead of `C:\Users\Public\Desktop`.
2. **`nsis-hooks.nsi:66, 75-76`:** `focusblock-web-store-extension-id.txt` is never bundled into `%ProgramData%\FocusBlock` by `prepare-bundle.js`, so the Web Store extension ID substitution branch is dead if the Store ID differs from the dev manifest key.

---

## Section 3: Chrome Extension, Desktop UI, Icon Generator, and CI / Supply Chain

**Commits in scope:** `08af853` (extension, desktop, and CI parts), `410278b`. *(Reviewed against current workspace files on disk.)*

### Findings

#### 1. High — 2,000-entry cap exceeds Chrome MV3's 1,000 `regexFilter` rule limit (`MAX_NUMBER_OF_REGEX_RULES`)

**Where:** `apps/extension/background/service-worker.ts` (`MAX_STORED_LIST_ENTRIES` at L183; `addDomainRules` at L221-L266; `startSession` at L886-L902).

**Why it is broken:**
`MAX_STORED_LIST_ENTRIES` is set to `2000` with the comment that two rules per entry stay inside Chrome's 30,000 dynamic-rule ceiling. However, `addDomainRules` generates `regexFilter` rules for **every** blocklist (`RuleActionType.REDIRECT`) entry: 2 `regexFilter` rules per plain domain (`example.com` and `www.example.com`) and 1 `regexFilter` rule per `*` wildcard.

In Chrome MV3 `declarativeNetRequest`, `MAX_NUMBER_OF_REGEX_RULES` is **1,000** (not 30,000). A blocklist with **501 plain domains** produces **1,002 regex rules**, causing `chrome.declarativeNetRequest.updateDynamicRules()` to reject the entire batch. `startSession` then throws `"Blocking rules could not be installed, so the session was not started"`, breaking Focus mode well below the advertised 2,000-entry limit. Moreover, `regexSubstitution` no longer uses any capture group (`${action.redirect.url}?url=${noticeLabel}` is a static URL string), so `regexFilter` is unnecessary here.

**Fix:**
Switch blocklist redirect rules in `addDomainRules` from `regexFilter` + `regexSubstitution` to `urlFilter` (`||${domain}^` / `||www.${domain}^` and `*${matchText}*`) with `redirect: { url: "${action.redirect.url}?url=${noticeLabel}" }`. That consumes zero regex rules and scales to the 30,000 dynamic-rule ceiling.

---

#### 2. Medium — Scheduled and desktop-mirrored sessions still write `active_session` before rule installation and do not verify `installed.length`

**Where:** `apps/extension/background/service-worker.ts` (`activateScheduledSession` at L606-L635, L739-L740; `syncNativePolicy` at L1415-L1515; `requestReconcile` at L157-L163).

**Why it is broken:**
`startSession` (L886-L905) installs rules and checks `installed.length < rules.length` before writing `active_session`. However, `activateScheduledSession` and `syncNativePolicy` still write `active_session` to `chrome.storage.local` **first**, then call `applyBlockingStateUnlocked()` -> `updateBlockingRules(rules)` without checking `installed.length < rules.length` or rolling back `active_session` on failure. Because `requestReconcile()` catches and logs errors from `applyBlockingStateUnlocked()` (L159-L163), a rejected rule batch (such as >1,000 regex rules from Finding 1, or >2,000 entries pushed from desktop) leaves `active_session` marked `"active"` in storage with **no blocking rules installed**. Additionally, `syncNativePolicy` (L1427-L1468) does not enforce `MAX_STORED_LIST_ENTRIES` on `policy.blocklist` / `policy.whitelist` pushed from the desktop service.

**Fix:**
Extract the rule-install + `installed.length < rules.length` verification into a shared helper used by `startSession`, `activateScheduledSession`, and `syncNativePolicy`, or roll back `active_session` if `updateBlockingRules` fails during reconcile. Enforce `MAX_STORED_LIST_ENTRIES` on synced lists as well.

---

### Verified Clean (Section 3)

- `apps/extension/blocked/blocked.js` (L1-L41): Uses `domainElement.textContent = label` (no `innerHTML`/XSS); `noticeLabel` is constrained by `isValidStoredDomain` (`^[a-z0-9.-]+$`).
- `apps/extension/scripts/generate-icons.js` & `apps/extension/package.json`: `canvas` native dependency removed; PNG signature, `IHDR`, `IDAT` (`zlib.deflateSync`), `IEND`, scanline filter bytes, and IEEE 802.3 CRC-32 (`0xedb88320`) are implemented correctly.
- `apps/desktop/src/App.css` & `apps/desktop/src/fonts/fonts.css`: Outbound Google Fonts request removed; `@font-face` rules load local `./figtree-latin.woff2` and `./eb-garamond-latin.woff2`.
- `.github/workflows/ci.yml` & `.github/dependabot.yml`: Top-level `permissions: contents: read` is set; all actions are pinned to 40-character commit SHAs; Dependabot is configured for `github-actions` weekly.
- `apps/desktop/package.json` & `apps/extension/package.json`: Dependency versions are aligned across both packages.

---

## Section 4: Privacy Policy, Chrome Web Store, and Domain Docs / Glossary / ADR

**Commits in scope:** `ca4cce5`, `8d14a47`, `cb31ba8`, `b5d5fb2`, `1202292`. *(Reviewed against current workspace files on disk.)*

### 1. `docs/privacy.md` — Inaccurate & Contradictory Claims

1. **False claim that installed app data is "not stored" and uninstall removes everything**
   - **Where:** `docs/privacy.md` L29-31 ("This list is read when the picker opens; it is not stored and not sent anywhere") and L97-100 ("Uninstalling the desktop app stops and removes the background service, deletes `data.db`, and removes the machine-wide folder...").
   - **Actual code:** `apps/desktop/src-tauri/src/lib.rs` L39-47, L95-98, L126-128 persists extracted application icons (`*.b64`) and failed-extraction markers (`*.b64.miss`) in `%LOCALAPPDATA%\FocusBlock\IconCache`, with filenames containing a sanitized prefix of the executable path or `package_family_name`. Meanwhile, `apps/desktop/src-tauri/nsis-hooks.nsi` L90-119 never removes `%LOCALAPPDATA%\FocusBlock\IconCache`.
   - **Fix:** Document `%LOCALAPPDATA%\FocusBlock\IconCache` in `docs/privacy.md` and remove it in `NSIS_HOOK_PREUNINSTALL`, or stop persisting icon cache files to disk.

2. **False claim that schedule deletions sync between extension and desktop**
   - **Where:** `docs/privacy.md` L95-96 ("**Lists and schedules:** remove an entry and it is gone from both surfaces the next time they sync.").
   - **Actual code:** `apps/extension/background/service-worker.ts` L63-68, L1427-1458 and `apps/extension/popup/lib/storage.ts` L131-136 only sync `blocklist` and `whitelist`. Schedules are stored independently in `chrome.storage.local` (`apps/extension/popup/lib/ipc.ts` L442-487) and SQLite (`crates/focus-store/src/migrations.rs` L50-58) and never sync between surfaces.
   - **Fix:** State that blocklist/allowlist entries sync between surfaces, whereas schedules are managed per surface (or implement schedule sync).

3. **Backwards data-flow description in "Where it lives"**
   - **Where:** `docs/privacy.md` L42-44 ("the extension hands your block and allow lists, **and the settings of a session the desktop started**, to the desktop program on the same computer.").
   - **Actual code:** The desktop service (`crates/focus-core/src/protocol.rs` L215-226, `BlockingPolicySnapshot`) sends the active desktop session state/settings *to* the extension (`apps/extension/background/service-worker.ts` L1415-1515), not the other way around.
   - **Fix:** Correct the direction: the extension sends block/allow list edits to the desktop program, and the desktop program shares active session status/lists with the extension.

4. **Incomplete description of what `data.db` stores & browser storage when desktop is installed**
   - **Where:** `docs/privacy.md` L45-46.
   - **Actual behavior:** `crates/focus-store/src/migrations.rs` L14-58 also stores `presets`, `schedules`, and `settings` in `data.db`. Even when the desktop app is installed, the extension still stores its own `schedules`, `settings`, `temporary_allowlist`, `pending_sync_actions`, and popup-session `history` in `chrome.storage.local` (`apps/extension/popup/lib/storage.ts` L119-140).

---

### 2. `CHROMEWEBSTORE.md` — Store Compliance & Accuracy Risks

1. **Invalid CWS Privacy Tab data category & out-of-scope "apps" claim**
   - **Where:** `CHROMEWEBSTORE.md` L131 ("Data usage disclosures: **User activity** (session start/end times and how each session ended), and **user-provided lists** (the sites and apps the user chose to block or allow).").
   - **Why it is risky:** "user-provided lists" is not one of Chrome Web Store's fixed Privacy tab disclosure categories, and claiming the *extension* collects "apps the user chose to block or allow" is inaccurate (only the Windows desktop app handles app targets).
   - **Fix:** Disclose **User activity** (and **Website content** / **Web history** = No, etc.) accurately for the extension only.

2. **Checklist item 161 fails against `Privacy.tsx`**
   - **Where:** `CHROMEWEBSTORE.md` L161 and `docs/privacy.md` L9-10.
   - **Discrepancy:** `apps/extension/popup/pages/Privacy.tsx` omits blocked apps / installed applications disclosure (`docs/privacy.md` L27-31), session list snapshots and outcomes (`docs/privacy.md` L25-26), the database filename `data.db` (`Privacy.tsx` L92 only says `%ProgramData%\FocusBlock`), and desktop manual deletion instructions (`docs/privacy.md` L103-106).
   - **Fix:** Align `Privacy.tsx` with `docs/privacy.md` or explicitly scope `Privacy.tsx` as the extension-only summary without claiming full parity.

---

### 3. `apps/extension/popup/pages/Privacy.tsx` — UI / Accessibility

- **GitHub Issues contact URL is plain text, not a link (`Privacy.tsx` L144-147):** Unlike `docs/privacy.md` L139, `github.com/ArhamBafna/focus-block/issues` is rendered inside `<p style={bodyStyle}>` instead of an `<a>` tag. Render it as `<a href="https://github.com/ArhamBafna/focus-block/issues" target="_blank" rel="noreferrer">`.

---

### 4. `GLOSSARY.md` & `docs/adr/0002-session-authority.md` — Contradictions & Codebase Mismatches

1. **Direct internal contradiction in `GLOSSARY.md`: `Session Lock` vs `Temporary Allow`**
   - **Where:** `GLOSSARY.md` L26 (`Session Lock`: "...no app-block target removed, **no temporary allow created**...") vs. `GLOSSARY.md` L38 (`Temporary Allow`: "**It is the one frictioned door in the session lock**...").
   - **Fix:** Update `Session Lock` (L26) to state that temporary allows are only permitted through the frictioned Temporary Allow door.

2. **Target-design specs in `GLOSSARY.md` / `ADR 0002` not yet implemented in code**
   *(Important so no reader mistakes target design for shipped behavior):*
   - **Wildcard minimum length & desktop support (`GLOSSARY.md` L44; `ADR 0002` L66-67):** Docs require 4+ chars after `*` on every list, but `apps/extension/popup/lib/ipc.ts` L164-166 accepts 1-char `*a` and `crates/focus-core/src/domain.rs` L30 rejects all `*` entries.
   - **Temporary Allow rules (`GLOSSARY.md` L38; `ADR 0002` clause 7):** Docs specify wait timer, written reason, 5-per-session cap, and history recording across sites and apps; `apps/extension/popup/lib/ipc.ts` L414-428 and `Whitelist.tsx` L106-121 only take `durationMinutes` with none of those guards, and `crates/focus-core` / `apps/desktop` have no temporary-allow support.
   - **Desktop Stop Challenge & Authority-minted `Challenge Pass` (`GLOSSARY.md` L32, L35; `ADR 0002` clauses 2, 4, 5):** `apps/desktop/src/pages/Home.tsx` L93 calls `ipc.stopSession()` with no challenge, `crates/focus-core/src/protocol.rs` L61 `StopSession` takes no pass, and `apps/extension/popup/lib/ipc.ts` L489-497 writes `active_challenge` directly from the popup UI.
   - **Clock Extension (`GLOSSARY.md` L29):** Not yet present in `crates/focus-core/src/session.rs`, `crates/focus-store/src/migrations.rs`, or `apps/extension/popup/lib/storage.ts`.
   - **Per-schedule Stop Suppression (`GLOSSARY.md` L41; `ADR 0002` Consequences):** `apps/extension/popup/lib/storage.ts` L126 stores one global `schedule_suppressed_until: number | null`, and `crates/focus-store/src/migrations.rs` has no suppression storage.

---

### 5. `docs/agents/domain.md` — Stale ADR Inventory

- **Where:** `docs/agents/domain.md` L13 and L23.
- **Discrepancy:** L13 only lists `0001-two-way-blocklist-sync.md` in the directory tree, and L23 states `(there is one today)` even though `docs/adr/0002-session-authority.md` now exists.
- **Fix:** Update L13 and L23 to include `0002-session-authority.md`.
