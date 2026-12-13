# full-audit findings

Files scanned:
- Desktop UI & Tauri: `apps/desktop/src/App.css`, `apps/desktop/src/App.tsx`, `apps/desktop/index.html`, `apps/desktop/src/pages/*.tsx`, `apps/desktop/src/components/*.tsx`, `apps/desktop/src/lib/ipc.ts`, `apps/desktop/src-tauri/src/{main,lib}.rs`
- Chrome Extension: `apps/extension/manifest.json`, `apps/extension/popup/index.html`, `apps/extension/popup/App.css`, `apps/extension/popup/App.tsx`, `apps/extension/popup/pages/*.tsx`, `apps/extension/popup/components/ChallengeGate.tsx`, `apps/extension/popup/lib/{ipc,storage}.ts`, `apps/extension/background/service-worker.ts`, `apps/extension/blocked/{index.html,blocked.js}`
- Rust Backend & Service: `crates/focus-core/src/*.rs`, `crates/focus-ipc/src/*.rs`, `crates/focus-store/src/*.rs`, `service/focus-service/src/*.rs`
- Docs & Scripts: `README.md`, `AGENTS.md`, `GLOSSARY.md`, `docs/privacy.md`, `docs/windows-installer.md`, `docs/app-blocking-tests.md`, `docs/adr/0001-two-way-blocklist-sync.md`, `docs/adr/0002-session-authority.md`, `scripts/{start,test}.ps1`

Scope: All audits (Full repo: Desktop, Chrome Extension, Rust backend, Docs)

Execution Status: Tracked under Wayfinder map [#91](https://github.com/ArhamBafna/focus-block/issues/91) across four lanes ([#92](https://github.com/ArhamBafna/focus-block/issues/92) through [#112](https://github.com/ArhamBafna/focus-block/issues/112)), merged directly to `main`, and reconciled in [#113](https://github.com/ArhamBafna/focus-block/issues/113). One item is intentionally skipped per ADR 0002 (five-click stop challenge bypass); a small set of P3/Standards follow-ups were deferred or left unscheduled by #92-#112 and are noted explicitly below.

---

## 1. Hallmark / UI slop audit

- [critical] Dark-mode SaaS glow and purple gradients on a warm light canvas — `apps/desktop/src/components/AppBlockedModal.tsx:114,155`, `apps/desktop/src/pages/Blocklists.tsx:398-413`, `apps/desktop/src/components/AppPickerModal.tsx:313`
  - Why: Uses `linear-gradient(135deg, rgba(240, 215, 255, 0.2) 0%, rgba(3, 79, 70, 0.3) 100%)`, `linear-gradient(135deg, #f0d7ff 0%, #e3bbff 100%)`, and purple glow shadows (`0 0 14px rgba(240, 215, 255, 0.15)` / `0 0 12px rgba(240,215,255,0.4)`) that read like generic dark-mode AI SaaS UI and clash with the warm `#ffffeb` canvas.
  - Fix: Replace gradients and neon glow shadows with flat WisprFlow design tokens (`--color-vast`, `--color-fathom`, `--color-dawn`, `--color-lumen`) and solid 1px borders.
  - Safety: CSS / styling only.
  - Status: Shipped in [#106](https://github.com/ArhamBafna/focus-block/issues/106) ([`a02a99a`](https://github.com/ArhamBafna/focus-block/commit/a02a99a)) for `AppBlockedModal.tsx` and `AppPickerModal.tsx`, and [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)) for `Blocklists.tsx`.

- [critical] Pure black (`#000000`) and pure white (`#ffffff`) surfaces without tonal adjustment — `apps/desktop/src/components/AppPickerModal.tsx:231,252,292,306,317`, `apps/desktop/src/components/AppBlockedModal.tsx:87,124,130`, `apps/desktop/src/App.css:20,25`, `apps/extension/popup/App.css:21,26`
  - Why: Unadjusted `#000000` and `#ffffff` surfaces create harsh contrast and clash with the warm `#ffffeb` / `#1a1a1a` palette.
  - Fix: Use `--color-vast` (`#1a1a1a`) or warm off-white surface tokens instead of pure black and pure white.
  - Safety: CSS / styling only.
  - Status: Shipped in [#106](https://github.com/ArhamBafna/focus-block/issues/106) ([`a02a99a`](https://github.com/ArhamBafna/focus-block/commit/a02a99a)) for `AppPickerModal.tsx` and `AppBlockedModal.tsx`, and [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)) for both `App.css` files.

- [critical] Unused display font (generic one-font UI in desktop and popup) — `apps/desktop/src/fonts/fonts.css:16-22`, `apps/desktop/src/App.css:70`, `apps/extension/fonts/fonts.css:15-21`, `apps/extension/popup/App.css:72`
  - Why: Both apps bundle `EB Garamond` (used in `apps/extension/blocked/index.html:17,57`), yet `App.css` only configures `--font-sans: "Figtree"` for the entire React UI.
  - Fix: Either apply `--font-heading` (`EB Garamond`) to page headings/hero titles per the WisprFlow pairing or remove the unused font files from the React bundles if single-font is intended.
  - Safety: CSS / asset cleanup.
  - Status: Shipped in [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)) (`EB Garamond` / `--font-serif` applied to headings in desktop and extension UI).

- [major] Artificial spring bounce on modal — `apps/desktop/src/components/AppBlockedModal.tsx:94`
  - Why: `transition={{ type: "spring", duration: 0.35, bounce: 0.2 }}` adds synthetic elastic recoil to a blocking alert.
  - Fix: Use a crisp ease-out transition (`duration: 0.18, ease: "easeOut"`).
  - Safety: UI animation only.
  - Status: Shipped in [#106](https://github.com/ArhamBafna/focus-block/issues/106) ([`a02a99a`](https://github.com/ArhamBafna/focus-block/commit/a02a99a)).

- [major] Hover-only affordance hiding mode details — `apps/extension/popup/pages/Home.tsx:555`
  - Why: Default helper text says `"hover over button for details"`, hiding mode descriptions from keyboard and touch users.
  - Fix: Show mode descriptions inline or update them on both `:focus-visible` and hover/selection.
  - Safety: UI copy and focus state.
  - Status: Shipped in [#110](https://github.com/ArhamBafna/focus-block/issues/110) ([`c59fc54`](https://github.com/ArhamBafna/focus-block/commit/c59fc54)).

- [major] Raw Unicode symbols instead of icon system — `apps/desktop/src/pages/Home.tsx:134,176`, `apps/extension/popup/pages/Home.tsx:267`, `apps/desktop/src/pages/Settings.tsx:230`, `apps/extension/popup/pages/Settings.tsx:312`
  - Why: Uses raw `⚠`, `◌`, `●`, and `○` characters alongside Phosphor icons (`Warning` at `apps/extension/popup/pages/Home.tsx:183`).
  - Fix: Replace raw Unicode glyphs with Phosphor icons or styled status dots.
  - Safety: UI rendering only.
  - Status: Shipped in [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).

- [major] Mixed icon weights and text arrows — `apps/extension/blocked/index.html:140`, `apps/desktop/src/App.tsx:22-28`, `apps/desktop/src/pages/Home.tsx:148`, `apps/desktop/src/components/AppBlockedModal.tsx:118`
  - Why: Mixes regular, `fill`, and `duotone` Phosphor weights with raw `← Go Back` text arrows.
  - Fix: Standardize on one Phosphor icon weight for navigation/controls and use `ArrowLeft` consistently.
  - Safety: UI rendering only.
  - Status: Shipped in [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).

*(Clean on: no ambient blobs, no fake metrics, no equal-column marketing grids, no nested card-in-card.)*

---

## 2. Design-Taste-Frontend audit

- **Two clashing visual worlds**: `apps/desktop/src/components/AppPickerModal.tsx` and `apps/desktop/src/components/AppBlockedModal.tsx` use dark-mode Tailwind styling (`#1a1a1a`, `#000000`, purple glow), whereas the rest of the desktop app (including the confirm modal in `apps/desktop/src/pages/History.tsx:140`) uses the warm `#ffffeb` cream surface. Align both modals to the warm token system.
  - Status: Shipped in [#106](https://github.com/ArhamBafna/focus-block/issues/106) ([`a02a99a`](https://github.com/ArhamBafna/focus-block/commit/a02a99a)).
- **Desktop layout trapped in 380px popup width**: `apps/desktop/src/pages/Presets.tsx:96`, `History.tsx:50`, `Settings.tsx:158`, and `Schedule.tsx:139` hardcode `maxWidth: "380px"` or `"420px"`, leaving excessive empty space on desktop windows, while `Blocklists.tsx:206` and `DomainListPage.tsx:68` use `maxWidth: "720px"`. Standardize desktop container widths.
  - Status: Shipped in [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).
- **Desktop vs. Extension UX divergence**:
  - `apps/desktop/src/pages/Home.tsx:286-308` shows an inline duration input; `apps/extension/popup/pages/Home.tsx:395-472` hides it behind a two-step click (`sessionInputMode`).
    - Status: Shipped in [#110](https://github.com/ArhamBafna/focus-block/issues/110) ([`c59fc54`](https://github.com/ArhamBafna/focus-block/commit/c59fc54)).
  - Desktop `App.tsx:24` labels the route `Allow`, `DomainListPage.tsx:12` titles it `Whitelist`, and Extension `Whitelist.tsx:127` titles it `Allowlist`.
    - Status: Shipped in [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)) and [#110](https://github.com/ArhamBafna/focus-block/issues/110) ([`c59fc54`](https://github.com/ArhamBafna/focus-block/commit/c59fc54)).
  - `Home.tsx` uses all-lowercase copy (`"ready to focus?"`, `"focus"`, `"lockdown"`), while all other pages use Title Case.
    - Status: Shipped in [#110](https://github.com/ArhamBafna/focus-block/issues/110) ([`c59fc54`](https://github.com/ArhamBafna/focus-block/commit/c59fc54)).

---

## 3. Impeccable critique & layout structure

- **Heuristic Score**: 6 / 10
- **Action**: Unify the desktop and extension around one coherent WisprFlow light-canvas design system, remove the dark/purple modal divergence, standardize container widths and terminology (`Allowlist` vs `Whitelist`), and surface mode details and status states clearly without hover-only tricks.
  - Status: Shipped across [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)), [#106](https://github.com/ArhamBafna/focus-block/issues/106) ([`a02a99a`](https://github.com/ArhamBafna/focus-block/commit/a02a99a)), [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)), [#108](https://github.com/ArhamBafna/focus-block/issues/108) ([`d2f36fa`](https://github.com/ArhamBafna/focus-block/commit/d2f36fa)), [#109](https://github.com/ArhamBafna/focus-block/issues/109) ([`c0b5c6c`](https://github.com/ArhamBafna/focus-block/commit/c0b5c6c)), and [#110](https://github.com/ArhamBafna/focus-block/issues/110) ([`c59fc54`](https://github.com/ArhamBafna/focus-block/commit/c59fc54)).
  > **EXTRA CAREFUL (POTENTIAL FUNCTIONAL RISK):**
  > 1. **Fake Disabled Button (`apps/extension/popup/components/ChallengeGate.tsx:168-176`)**: `TypingChallenge` styles `End Session` with `opacity: 0.5` and `cursor: "not-allowed"` when incomplete, but omits `disabled={input !== textToType}`.
  >    - Status: Shipped in [#94](https://github.com/ArhamBafna/focus-block/issues/94) ([`00298b8`](https://github.com/ArhamBafna/focus-block/commit/00298b8)).
  > 2. **Five-Click Challenge Title Bypass (`apps/extension/popup/components/ChallengeGate.tsx`)**: Clicking the "Stop Session Challenge" heading five times dismisses the challenge and runs the stop success path.
  >    - Status: Skipped (intentional, see `docs/adr/0002-session-authority.md` and [#92](https://github.com/ArhamBafna/focus-block/issues/92) / [`9d0f44d`](https://github.com/ArhamBafna/focus-block/commit/9d0f44d)).
  > 3. **Double-Submit & Misleading Lock (`apps/desktop/src/pages/Home.tsx:320,351`, `apps/extension/popup/pages/Home.tsx:451`, `apps/desktop/src/pages/Blocklists.tsx:48`, `apps/desktop/src/components/DomainListPage.tsx:31`)**: Start/stop buttons lack an in-flight `disabled` guard, and `Blocklists.tsx` / `DomainListPage.tsx` set `sessionActive = true` on `ipc.getStatus()` failure, telling users a focus session is active when the service is simply unreachable.
  >    - Status: Shipped in [#94](https://github.com/ArhamBafna/focus-block/issues/94) ([`00298b8`](https://github.com/ArhamBafna/focus-block/commit/00298b8)) for extension submit guards, [#97](https://github.com/ArhamBafna/focus-block/issues/97) ([`c29bd00`](https://github.com/ArhamBafna/focus-block/commit/c29bd00)) for desktop submit guards, and [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)) for centralized desktop status polling and unreachable-state handling.

---

## 4. Humanise / prose anti-AI review

### Em-dashes in user-facing copy and key docs
- **AI Pattern**: Em-dash punctuation (`docs/privacy.md:1`)
  - Fix: Replace `# FocusBlock — Privacy Policy` with `# FocusBlock Privacy Policy`.
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: Parenthetical em-dash aside (`docs/privacy.md:15-16`)
  - Fix: Replace `on your own computer — which sites and apps a session held you away from, and when the session ran — and sends nothing anywhere.` with `on your own computer (which sites and apps a session held you away from, and when the session ran) and sends nothing anywhere.`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: Em-dash list separators (`docs/privacy.md:113,119,120,122`)
  - Fix: Replace ` — ` with `: ` after bold permission labels.
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: Em-dash in connection banner (`apps/desktop/src/pages/Home.tsx:176`, `apps/extension/popup/pages/Home.tsx:267`)
  - Fix: Replace `Showing the last known state — retrying.` with `Showing the last known state while retrying.`
  - Status: Not covered in [#111](https://github.com/ArhamBafna/focus-block/issues/111) (`apps/desktop/src/pages/Home.tsx:217`, `apps/desktop/src/components/ServiceStatusNotice.tsx:95`, and `apps/extension/popup/pages/Home.tsx:451` still contain the em-dash banner text).
- **AI Pattern**: Em-dash in app label (`apps/desktop/src/pages/Blocklists.tsx:445`)
  - Fix: Replace `{app.displayName} — {app.packageFamilyName}` with `{app.displayName} ({app.packageFamilyName})`.
  - Status: Not covered in [#111](https://github.com/ArhamBafna/focus-block/issues/111) (`apps/desktop/src/pages/Blocklists.tsx:439` still renders `{app.displayName} — {app.packageFamilyName}`).
- **AI Pattern**: Em-dash in Privacy page (`apps/extension/popup/pages/Privacy.tsx:57,102,111,113,114,115,137`)
  - Fix: Replace em-dashes with commas, colons, or plain phrasing (e.g., `What FocusBlock does and does not do with data.`).
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: Em-dash in blocked page (`apps/extension/blocked/index.html:6,137`)
  - Fix: Replace `<title>Site Blocked — Focus Blocker</title>` with `<title>Site Blocked | Focus Blocker</title>`, and `Keep going — you're doing great!` with `Keep going, you're doing great.`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: Em-dash in `AGENTS.md:15`
  - Fix: Replace `CLI automation for Chrome debugging—inspect DOM...` with `CLI automation for Chrome debugging (inspect DOM...)`.
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).

### AI vocabulary, expressions, and structural patterns
- **AI Pattern**: Generic 3-part AI opener (`README.md:3`: `Enhance focused work sessions by blocking distracting apps and websites. FocusBlock is designed to help you manage your time, safeguard your focus, and reduce stress.`)
  - Fix: `Block distracting apps and websites during timed focus sessions.`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: `Seamless` (`README.md:13`: `Seamless blocking for both desktop and browser use`)
  - Fix: `Blocks both desktop apps and browser sites`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: Forced contrast / marketing slogan (`README.md:14`: `Clear, no-fuss controls without gimmicks or overbearing "guilt" elements`)
  - Fix: `Direct session, blocklist, and schedule controls`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: `seamlessly` (`docs/adr/0001-two-way-blocklist-sync.md:19`)
  - Fix: `Chrome extension popup can add and remove sites while staying synced with the desktop app.`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: `zero-friction` (`docs/windows-installer.md:5`)
  - Fix: `so Windows users install everything in one step.`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)) (applied to `docs/installer.md`, renamed from `docs/windows-installer.md` in `175f741`).
- **AI Pattern**: Elliptical hook setup (`docs/privacy.md:81`: `Two things follow from that, and both are deliberate:`)
  - Fix: `Because nothing leaves your computer:`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: Staccato slogan fragments (`apps/extension/popup/pages/Privacy.tsx:62`: `No servers. No accounts. No analytics.`)
  - Fix: `Local storage only`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)).
- **AI Pattern**: `therefore` + stiff AI prose (`apps/extension/popup/components/ChallengeGate.tsx:122`: `...I, now, therefore, succumb to my urge and let go of the countless opportunities that will occur if I resume this session.`)
  - Fix: `I am stopping this focus session early even though I set it up to get my work done. I am choosing distraction right now instead of finishing what I planned.`
  - Status: Shipped in [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)) (across `ChallengeGate.tsx` in desktop and extension, `service-worker.ts`, and `session_manager.rs`).

---

## 5. Code review (Standards + Spec)

### Standards

#### Frontend & Extension
- Duplicated schedule validation (`parseTime`, `isDateKey`, `localDateKey`, `normalizeDays`, `dateRangesOverlap`, `validateSchedule`) — `apps/desktop/src/lib/ipc.ts:106-175` and `apps/extension/popup/lib/ipc.ts:79-148` (plus `timeToMinutes`/`localDateKey` in `apps/extension/background/service-worker.ts:415-426` and `apps/extension/popup/pages/Schedule.tsx:33-38`)
  - Standard: Duplicated Code
  - Why: Four separate copies of date/time helpers drift over time.
  - Status: Shipped in [#104](https://github.com/ArhamBafna/focus-block/issues/104) ([`0d629f5`](https://github.com/ArhamBafna/focus-block/commit/0d629f5)) (`packages/shared/src/schedule.ts`).
- Duplicated Schedule UI, History UI, and Settings primitives — `apps/desktop/src/pages/{Schedule,History,Settings}.tsx` vs `apps/extension/popup/pages/{Schedule,History,Settings}.tsx`
  - Standard: Duplicated Code
  - Why: Nearly identical UI logic and formatting helpers are maintained twice.
  - Status: Partial in [#104](https://github.com/ArhamBafna/focus-block/issues/104) ([`0d629f5`](https://github.com/ArhamBafna/focus-block/commit/0d629f5)), [#108](https://github.com/ArhamBafna/focus-block/issues/108) ([`d2f36fa`](https://github.com/ArhamBafna/focus-block/commit/d2f36fa)), and [#109](https://github.com/ArhamBafna/focus-block/issues/109) ([`c0b5c6c`](https://github.com/ArhamBafna/focus-block/commit/c0b5c6c)) (shared validation/types, `LoadState`, and modal focus helpers); collapsing the full Schedule, History, and Settings screens into one component library was deferred in [#91](https://github.com/ArhamBafna/focus-block/issues/91) under "Not yet specified".
- Duplicated domain validation (`SAFE_DOMAIN_CHARS`, `isValidStoredDomain`, `normalizeDomain`) — `apps/extension/background/service-worker.ts:174-195`, `apps/extension/popup/lib/ipc.ts:158-207`, `apps/desktop/src/lib/ipc.ts:177-216`
  - Standard: Duplicated Code
  - Why: Desktop `normalizeDomain` already drifted from extension by rejecting `*word` wildcards.
  - Status: Shipped in [#98](https://github.com/ArhamBafna/focus-block/issues/98) ([`4999257`](https://github.com/ArhamBafna/focus-block/commit/4999257)) for wildcard parity and [#104](https://github.com/ArhamBafna/focus-block/issues/104) ([`0d629f5`](https://github.com/ArhamBafna/focus-block/commit/0d629f5)) (`packages/shared/src/domain.ts`).
- Duplicated storage types (`StorageData`, `ActiveSessionRecord`, `Schedule`, `PendingSyncAction`) — `apps/extension/background/service-worker.ts:16-85` and `apps/extension/popup/lib/storage.ts:10-140`
  - Standard: Divergent Change / Shotgun Surgery
  - Why: Any schema change requires editing both files plus `apps/desktop/src/lib/ipc.ts`.
  - Status: Shipped in [#104](https://github.com/ArhamBafna/focus-block/issues/104) ([`0d629f5`](https://github.com/ArhamBafna/focus-block/commit/0d629f5)) (`apps/extension/shared/storage-types.ts` and `packages/shared/src/types.ts`).
- Independent concurrent `setInterval` status pollers — `apps/desktop/src/App.tsx:125-167`, `Home.tsx:44-73`, `Blocklists.tsx:40-49`, `DomainListPage.tsx:24-33`
  - Standard: Duplicated Code
  - Why: Up to 4 pollers query `GetStatus` independently with different error-handling behavior.
  - Status: Shipped in [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)) (`ServiceStatusProvider`).
- Primitive obsession for `stop_challenge` / `challengeType` (`string`) and `service-sync-` ID prefix — `apps/extension/popup/lib/storage.ts:62,84,91`, `apps/extension/background/service-worker.ts:1250`
  - Standard: Primitive Obsession / Mysterious Name
  - Why: Relies on string prefixes and raw strings instead of discriminated unions.
  - Status: Partial in [#104](https://github.com/ArhamBafna/focus-block/issues/104) ([`0d629f5`](https://github.com/ArhamBafna/focus-block/commit/0d629f5)) (`service-sync-` replaced by `ActiveSessionRecord` discriminated union on `kind`); `stop_challenge` / `challengeType` string typing was not included in #92-#112.
- Speculative generality in `DomainListPage` — `apps/desktop/src/components/DomainListPage.tsx:6-16`, `apps/desktop/src/pages/Whitelist.tsx:1-5`
  - Standard: Speculative Generality
  - Why: Claims to be a shared domain-list editor but hardcodes Whitelist copy and IPC calls for a single consumer.
  - Status: Shipped in [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)) (`DomainListPage.tsx` and `Whitelist.tsx` replaced by `apps/desktop/src/pages/Allowlist.tsx`).
- Hardcoded hex colors bypassing WisprFlow tokens — `apps/desktop/src/pages/{Home,Blocklists,History}.tsx`, `DomainListPage.tsx`, `AppBlockedModal.tsx`, `AppPickerModal.tsx`, `apps/extension/popup/pages/{Home,History,Whitelist}.tsx`
  - Standard: `AGENTS.md` (use design tokens from `App.css`)
  - Why: Breaks single-source-of-truth theming.
  - Status: Shipped in [#106](https://github.com/ArhamBafna/focus-block/issues/106) ([`a02a99a`](https://github.com/ArhamBafna/focus-block/commit/a02a99a)) and [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).

#### Rust Backend & Tauri
- Duplicated extension origin & release ID discovery — `apps/desktop/src-tauri/src/lib.rs:408-465` and `service/focus-service/src/native_host.rs:157-273`
  - Standard: Duplicated Code
  - Why: Both binaries duplicate `DEV_EXTENSION_ID`, `normalize_origin`, and `focusblock-web-store-extension-id.txt` parsing.
  - Status: Shipped in [#103](https://github.com/ArhamBafna/focus-block/issues/103) ([`b421e05`](https://github.com/ArhamBafna/focus-block/commit/b421e05)) (`crates/focus-core/src/extension_origin.rs`).
- Duplicated PowerShell Store-app query & command setup — `apps/desktop/src-tauri/src/lib.rs:204-210, 272-287, 311-317, 357-406`
  - Standard: Duplicated Code
  - Why: `list_store_apps` repeats the Store-app PowerShell query already inside `list_installed_apps`.
  - Status: Shipped in [#100](https://github.com/ArhamBafna/focus-block/issues/100) ([`9c25c6b`](https://github.com/ArhamBafna/focus-block/commit/9c25c6b)).
- Inconsistent default DB path env vars — `crates/focus-store/src/store.rs:65-69` (`PROGRAMDATA`) vs `service/focus-service/src/session_manager.rs:23-27` (`ALLUSERSPROFILE`)
  - Standard: Duplicated Code / Divergent Change
  - Why: Two helpers resolve the same default DB path using different env vars.
  - Status: Not covered in #92-#112 (`store.rs` still reads `PROGRAMDATA` while `session_manager.rs` reads `ALLUSERSPROFILE`).
- Duplicated `BlockedAppEvent` merge logic and IPC framing — `service/focus-service/src/app_enforcement.rs:442-452, 647-657`, `crates/focus-ipc/src/client.rs:59-77` vs `codec.rs:7-29`
  - Standard: Duplicated Code
  - Why: `client.rs` duplicates framing and `codec::write_message` skips `MAX_IPC_MESSAGE_BYTES` check before `as u32`.
  - Status: Partial in [#103](https://github.com/ArhamBafna/focus-block/issues/103) ([`b421e05`](https://github.com/ArhamBafna/focus-block/commit/b421e05)) (IPC framing unified and size-capped in `codec.rs`/`client.rs`); `BlockedAppEvent` merge duplication in `app_enforcement.rs` was not included in #92-#112.
- Lock-poison `.unwrap()` panics — `service/focus-service/src/app_enforcement.rs:438,442,536,593,644,647,668,718,722`
  - Standard: Reliability / Panic Safety
  - Why: A panic in the WMI watcher thread poisons locks and crashes the service on subsequent ticks.
  - Status: Shipped in [#99](https://github.com/ArhamBafna/focus-block/issues/99) ([`9a64571`](https://github.com/ArhamBafna/focus-block/commit/9a64571)).
- Blocking Tokio worker threads with sync SQLite & `thread::sleep` — `service/focus-service/src/service.rs:213-216, 231-234`, `app_enforcement.rs:570, 686-688`
  - Standard: Async Hygiene
  - Why: Holding `tokio::sync::Mutex<SessionManager>` across sync DB I/O and up to 4s of `thread::sleep` stalls `timer_task` and IPC.
  - Status: Shipped in [#100](https://github.com/ArhamBafna/focus-block/issues/100) ([`9c25c6b`](https://github.com/ArhamBafna/focus-block/commit/9c25c6b)).
- Silent state corruption & swallowed errors — `crates/focus-store/src/store.rs:640-642, 648, 653`, `service/focus-service/src/session_manager.rs:32, 76, 376-380, 663`
  - Standard: Error Handling
  - Why: Corrupt `started_at` silently resets elapsed time to `Utc::now()`; `UpdateSchedule` and `persist_suppressions` ignore errors and return `Ok`.
  - Status: Shipped in [#101](https://github.com/ArhamBafna/focus-block/issues/101) ([`77751c0`](https://github.com/ArhamBafna/focus-block/commit/77751c0)).
- Synchronous `powershell.exe` without timeout & minor COM leak — `apps/desktop/src-tauri/src/lib.rs:267-406`, `service/focus-service/src/app_enforcement.rs:407-409`
  - Standard: Reliability / Resource Hygiene
  - Why: `list_installed_apps` and `list_store_apps` have no timeout; `ExecNotificationQuery` error path skips `CoUninitialize()`.
  - Status: Shipped in [#99](https://github.com/ArhamBafna/focus-block/issues/99) ([`9a64571`](https://github.com/ArhamBafna/focus-block/commit/9a64571)) for the COM RAII guard and [#100](https://github.com/ArhamBafna/focus-block/issues/100) ([`9c25c6b`](https://github.com/ArhamBafna/focus-block/commit/9c25c6b)) for async bounded PowerShell calls.
- Untagged `ResponseData` ambiguity on empty lists — `crates/focus-core/src/protocol.rs:98-112`
  - Standard: Protocol Safety
  - Why: Empty `Domains`, `Presets`, and `Sessions` all serialize to `[]` and decode as `Domains([])`.
  - Status: Shipped in [#102](https://github.com/ArhamBafna/focus-block/issues/102) ([`0800ce7`](https://github.com/ArhamBafna/focus-block/commit/0800ce7)).

### Spec

- **Screens decide/mint challenges and `StopSession` has no challenge pass** — `apps/extension/popup/pages/Home.tsx:122-149`, `apps/extension/popup/lib/ipc.ts:489-492`, `apps/extension/background/service-worker.ts:910-939`, `crates/focus-core/src/protocol.rs:61`, `service/focus-service/src/session_manager.rs:647-684`
  - Spec reference: `docs/adr/0002-session-authority.md` (Clauses 2, 4, 5)
  - Why: Screens pick/mint challenges and call tokenless stop commands; neither `service-worker.ts` nor `session_manager.rs` verifies a single-use challenge pass.
  - Status: Shipped in [#93](https://github.com/ArhamBafna/focus-block/issues/93) ([`b91161c`](https://github.com/ArhamBafna/focus-block/commit/b91161c)) for extension, [#96](https://github.com/ArhamBafna/focus-block/issues/96) ([`e5bd308`](https://github.com/ArhamBafna/focus-block/commit/e5bd308), [`7a9d288`](https://github.com/ArhamBafna/focus-block/commit/7a9d288)) for service/protocol, and [#97](https://github.com/ArhamBafna/focus-block/issues/97) ([`c29bd00`](https://github.com/ArhamBafna/focus-block/commit/c29bd00), [`71705fe`](https://github.com/ArhamBafna/focus-block/commit/71705fe)) for desktop.
- **Desktop app has no stop challenge UI or challenge settings** — `apps/desktop/src/pages/Home.tsx:90-98`, `apps/desktop/src/pages/Settings.tsx`
  - Spec reference: `docs/adr/0002-session-authority.md:57-58`
  - Why: Desktop stops active sessions unconditionally with no challenge gate.
  - Status: Shipped in [#97](https://github.com/ArhamBafna/focus-block/issues/97) ([`c29bd00`](https://github.com/ArhamBafna/focus-block/commit/c29bd00), [`71705fe`](https://github.com/ArhamBafna/focus-block/commit/71705fe)).
- **Mid-session loosening allowed** — `apps/extension/popup/pages/Settings.tsx:118-154`, `service/focus-service/src/session_manager.rs:200-209, 365-385, 629-637`
  - Spec reference: `docs/adr/0002-session-authority.md` (Clauses 3, 5)
  - Why: Extension allows changing challenge settings mid-session; Rust service allows `RemoveAppBlockTarget`, `UpdateSchedule`, and `DeleteSchedule` to loosen or stop an active session without a challenge.
  - Status: Shipped in [#93](https://github.com/ArhamBafna/focus-block/issues/93) ([`b91161c`](https://github.com/ArhamBafna/focus-block/commit/b91161c)) and [#96](https://github.com/ArhamBafna/focus-block/issues/96) ([`e5bd308`](https://github.com/ArhamBafna/focus-block/commit/e5bd308), [`7a9d288`](https://github.com/ArhamBafna/focus-block/commit/7a9d288)).
- **Temporary allowlist missing Clause 7 friction, cap, and authority** — `apps/extension/popup/pages/Whitelist.tsx:106-121, 173-205`, `apps/extension/popup/lib/ipc.ts:414-428`, `apps/extension/background/service-worker.ts:523-535`, `crates/focus-core/`
  - Spec reference: `docs/adr/0002-session-authority.md` (Clause 7)
  - Why: No escalating 30s wait (`30..150s`), no written reason, no 5-per-session cap, no duration bounds, not cleared on session end, and absent from the Rust backend.
  - Status: Shipped in [#93](https://github.com/ArhamBafna/focus-block/issues/93) ([`b91161c`](https://github.com/ArhamBafna/focus-block/commit/b91161c)) for extension and [#96](https://github.com/ArhamBafna/focus-block/issues/96) ([`e5bd308`](https://github.com/ArhamBafna/focus-block/commit/e5bd308)) for service/protocol.
- **ADR 0001 LWW timestamp & stale UI copy** — `crates/focus-core/src/protocol.rs:15-44`, `apps/desktop/src/pages/Blocklists.tsx:223-226`, `apps/desktop/src/lib/ipc.ts:177-216`
  - Spec reference: `docs/adr/0001-two-way-blocklist-sync.md` (Clause 5)
  - Why: IPC site-list mutations carry no client timestamp for LWW ordering; desktop `Blocklists.tsx` still claims Chrome sync is "planned"; desktop `normalizeDomain` rejects `*word` wildcards supported by the extension.
  - Status: Shipped in [#98](https://github.com/ArhamBafna/focus-block/issues/98) ([`4999257`](https://github.com/ArhamBafna/focus-block/commit/4999257)), with shared copy cleanup in [#110](https://github.com/ArhamBafna/focus-block/issues/110) ([`c59fc54`](https://github.com/ArhamBafna/focus-block/commit/c59fc54)).

**Code Review Summary:** Standards: 17 findings across Frontend/Extension and Rust/Tauri (worst: lock-poison `.unwrap()` panics & blocking Tokio workers in `focus-service`, plus widespread cross-surface duplication). Spec: 5 major gaps against `ADR 0001` and `ADR 0002` (worst: unauthenticated `StopSession` / mid-session loosening and missing temporary-allow friction).

---

## 6. DSA / architecture audit

### DSA Codebase Audit Report

#### Summary
- **Subsystems Audited:** 8 (`Desktop UI + IPC`, `Extension Background`, `Extension Popup`, `focus-core`, `focus-ipc`, `focus-store`, `focus-service`, `src-tauri`)
- **Total Recommendations:** 13 | **Skips:** 0
- **Primary Complexity Themes:**
  - Split authority between popup UI and background worker / Rust service allowing mid-session loosening and unlocked storage races.
  - Lock-poison `.unwrap()` panics and blocking synchronous I/O inside `tokio::sync::Mutex<SessionManager>`.
  - Duplicated types, validation helpers, and status pollers across Desktop, Extension, and Rust crates.

#### Ranked Recommendations
| Priority | Subsystem | Recommendation | Affected Files | Complexity / Risk | Confidence | Status |
|---|---|---|---|---|---|---|
| P1 | `Extension Popup` | Route challenge, temp-allow, schedule, and settings mutations through background worker | `apps/extension/popup/lib/ipc.ts`, `background/service-worker.ts`, `Whitelist.tsx`, `Settings.tsx`, `ChallengeGate.tsx` | Bypasses `withLock` & ADR 0002 authority | High | Shipped in [#93](https://github.com/ArhamBafna/focus-block/issues/93) ([`b91161c`](https://github.com/ArhamBafna/focus-block/commit/b91161c)) |
| P1 | `focus-service` | Fix lock-poison `.unwrap()` panics & move `SessionManager` off Tokio worker threads | `service/focus-service/src/{service,app_enforcement}.rs` | Service panic / Tokio stall up to 4s | High | Shipped in [#99](https://github.com/ArhamBafna/focus-block/issues/99) ([`9a64571`](https://github.com/ArhamBafna/focus-block/commit/9a64571)) & [#100](https://github.com/ArhamBafna/focus-block/issues/100) ([`9c25c6b`](https://github.com/ArhamBafna/focus-block/commit/9c25c6b)) |
| P1 | `focus-service` | Block mid-session loosening (`RemoveAppBlockTarget`, `UpdateSchedule`, `DeleteSchedule`) & enforce stop-challenge pass | `service/focus-service/src/session_manager.rs`, `crates/focus-core/src/protocol.rs` | Violates ADR 0002 session authority | High | Shipped in [#96](https://github.com/ArhamBafna/focus-block/issues/96) ([`e5bd308`](https://github.com/ArhamBafna/focus-block/commit/e5bd308), [`7a9d288`](https://github.com/ArhamBafna/focus-block/commit/7a9d288)) |
| P1 | `Extension Background` | Move `active_session` check inside `withLock` in `mutateSiteList` | `apps/extension/background/service-worker.ts:1136-1147` | TOCTOU race bypassing session lock | High | Shipped in [#95](https://github.com/ArhamBafna/focus-block/issues/95) ([`e37fbab`](https://github.com/ArhamBafna/focus-block/commit/e37fbab)) |
| P1 | `Extension Popup` | Remove concurrent `removeTemporaryAllow` writes from `Whitelist.tsx` expiry effect | `apps/extension/popup/pages/Whitelist.tsx:86-91` | Lost updates on simultaneous expiry | High | Shipped in [#95](https://github.com/ArhamBafna/focus-block/issues/95) ([`e37fbab`](https://github.com/ArhamBafna/focus-block/commit/e37fbab)) |
| P2 | `focus-store` | Reject corrupt `started_at` / `planned_duration_sec` instead of `Utc::now()` fallback | `crates/focus-store/src/store.rs:640-653` | Silent session elongation on bad row | High | Shipped in [#101](https://github.com/ArhamBafna/focus-block/issues/101) ([`77751c0`](https://github.com/ArhamBafna/focus-block/commit/77751c0)) |
| P2 | `focus-core` | Tag `ResponseData` enum to fix empty `Vec` deserialization ambiguity | `crates/focus-core/src/protocol.rs:98-112` | Empty `Presets`/`Sessions` decode as `Domains` | High | Shipped in [#102](https://github.com/ArhamBafna/focus-block/issues/102) ([`0800ce7`](https://github.com/ArhamBafna/focus-block/commit/0800ce7)) |
| P2 | `Extension Background` | Unify storage types & model `ActiveSessionRecord` as a discriminated union | `service-worker.ts:16-85`, `popup/lib/storage.ts:10-140` | String-prefix (`service-sync-`) & schema drift | High | Shipped in [#104](https://github.com/ArhamBafna/focus-block/issues/104) ([`0d629f5`](https://github.com/ArhamBafna/focus-block/commit/0d629f5)) |
| P2 | `Desktop UI + IPC` | Centralize status polling & session-lock state in a `ServiceStatusProvider` | `App.tsx`, `Home.tsx`, `Blocklists.tsx`, `DomainListPage.tsx` | 4 concurrent pollers & conflicting fallback state | High | Shipped in [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)) |
| P2 | `src-tauri` | Make `list_installed_apps` async with timeout & deduplicate `list_store_apps` | `apps/desktop/src-tauri/src/lib.rs:267-406` | Unbounded sync PowerShell blocking | High | Shipped in [#100](https://github.com/ArhamBafna/focus-block/issues/100) ([`9c25c6b`](https://github.com/ArhamBafna/focus-block/commit/9c25c6b)) |
| P2 | `focus-ipc` | Share `codec::{read,write}_message` with `client.rs` & enforce max bytes on write | `crates/focus-ipc/src/{codec,client}.rs` | Duplicated framing & unchecked `as u32` | High | Shipped in [#103](https://github.com/ArhamBafna/focus-block/issues/103) ([`b421e05`](https://github.com/ArhamBafna/focus-block/commit/b421e05)) |
| P2 | `src-tauri` / `focus-service` | Extract extension origin discovery into `focus-core` | `src-tauri/src/lib.rs:408-465`, `native_host.rs:157-273` | Duplicated origin/ID file discovery | High | Shipped in [#103](https://github.com/ArhamBafna/focus-block/issues/103) ([`b421e05`](https://github.com/ArhamBafna/focus-block/commit/b421e05)) |
| P3 | `Desktop UI + IPC` | Key `AppPickerModal` icon updates by `Map` & decouple from `search` keystrokes | `apps/desktop/src/components/AppPickerModal.tsx:109-195` | `O(N*M)` scan & aborted fetches per keystroke | Med | Not covered in #92-#112 (`AppPickerModal.tsx` still uses `updates.find` and `[isOpen, apps.length, search]`) |
| P3 | `focus-store` | Query `get_preset` with `WHERE id = ?1` instead of scanning `list_presets()` | `crates/focus-store/src/store.rs:418-420` | Unnecessary full-table scan | High | Shipped in [#101](https://github.com/ArhamBafna/focus-block/issues/101) ([`77751c0`](https://github.com/ArhamBafna/focus-block/commit/77751c0)) |
| P3 | `focus-core` | Replace stringly-typed `Schedule` fields with validated `TimeOfDay`/`WeekdaySet`/`NaiveDate` | `crates/focus-core/src/session.rs:49-58` | Repeated parsing on every 1s tick | Med | Not covered in #92-#112 (`Schedule` in `crates/focus-core/src/session.rs` still uses string fields) |

#### Detailed Findings & Proposed Simplifications

- **Subsystem & Location:** `Extension Popup` — [ipc.ts:L399-L558](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/popup/lib/ipc.ts#L399-L558), [Whitelist.tsx:L86-L121](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/popup/pages/Whitelist.tsx#L86-L121)
  - **Current Problem:** Popup writes directly to `chrome.storage.local` for temporary allows, schedules, challenges, and settings, bypassing `service-worker.ts`'s `withLock` queue and `ADR 0002` rules. In `Whitelist.tsx:86-91`, expiring multiple temp allows fires concurrent unlocked `removeTemporaryAllow` calls that overwrite each other.
  - **Proposed Model:** Route all state mutations through `service-worker.ts` message handlers under `withLock` (minting single-use stop passes, freezing challenge settings mid-session, enforcing 5-slot temp-allow caps), and let `service-worker.ts` be the sole pruner of expired temp allows.
  - **Implementation Scope:** `apps/extension/popup/lib/ipc.ts`, `apps/extension/background/service-worker.ts`, `apps/extension/popup/pages/{Home,Whitelist,Settings}.tsx`, `ChallengeGate.tsx`.
  - **Risks & Verification:** Update popup unit tests and Playwright E2E specs `02`, `03`, `04`.
  - **Status:** Shipped in [#93](https://github.com/ArhamBafna/focus-block/issues/93) ([`b91161c`](https://github.com/ArhamBafna/focus-block/commit/b91161c)) and [#95](https://github.com/ArhamBafna/focus-block/issues/95) ([`e37fbab`](https://github.com/ArhamBafna/focus-block/commit/e37fbab)).

- **Subsystem & Location:** `focus-service` — [service.rs:L213-L234](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/service.rs#L213-L234), [app_enforcement.rs:L438-L722](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/app_enforcement.rs#L438-L722), [session_manager.rs:L647-L747](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/service/focus-service/src/session_manager.rs#L647-L747)
  - **Current Problem:** `app_enforcement.rs` calls `.unwrap()` on `RwLock`/`Mutex`; `service.rs` holds `tokio::sync::Mutex<SessionManager>` across sync SQLite and `thread::sleep`; `session_manager.rs` permits `RemoveAppBlockTarget`, `UpdateSchedule`, `DeleteSchedule`, and tokenless `StopSession` mid-session.
  - **Proposed Model:** Replace `.unwrap()` with poison-tolerant lock handling (or `parking_lot`), run `SessionManager` on a dedicated blocking/actor thread behind an async channel, and enforce `ADR 0002` session locks and stop-challenge tokens in `SessionManager`.
  - **Implementation Scope:** `service/focus-service/src/{service,app_enforcement,session_manager}.rs`, `crates/focus-core/src/protocol.rs`.
  - **Risks & Verification:** Verify `SHUTDOWN_BUDGET` and run `cargo test --workspace`.
  - **Status:** Shipped in [#96](https://github.com/ArhamBafna/focus-block/issues/96) ([`e5bd308`](https://github.com/ArhamBafna/focus-block/commit/e5bd308), [`7a9d288`](https://github.com/ArhamBafna/focus-block/commit/7a9d288)), [#99](https://github.com/ArhamBafna/focus-block/issues/99) ([`9a64571`](https://github.com/ArhamBafna/focus-block/commit/9a64571)), and [#100](https://github.com/ArhamBafna/focus-block/issues/100) ([`9c25c6b`](https://github.com/ArhamBafna/focus-block/commit/9c25c6b)).

- **Subsystem & Location:** `Extension Background` — [service-worker.ts:L16-L85](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/background/service-worker.ts#L16-L85), [service-worker.ts:L1136-L1147](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/extension/background/service-worker.ts#L1136-L1147)
  - **Current Problem:** `mutateSiteList` checks `active_session` before acquiring `withLock` (TOCTOU window). Storage types are duplicated with `storage.ts`, and `ActiveSessionRecord` relies on `service-sync-` ID prefixes.
  - **Proposed Model:** Move the `active_session` check inside `withLock`, import shared types from `storage.ts`, and add a `kind: "manual" | "scheduled" | "desktop_mirror"` discriminant.
  - **Implementation Scope:** `apps/extension/background/service-worker.ts`, `apps/extension/popup/lib/storage.ts`.
  - **Risks & Verification:** Keep `migrateStrayActiveSession` compatible with existing stored sessions; run `cd apps/extension && npm test`.
  - **Status:** Shipped in [#95](https://github.com/ArhamBafna/focus-block/issues/95) ([`e37fbab`](https://github.com/ArhamBafna/focus-block/commit/e37fbab)) and [#104](https://github.com/ArhamBafna/focus-block/issues/104) ([`0d629f5`](https://github.com/ArhamBafna/focus-block/commit/0d629f5)).

- **Subsystem & Location:** `Desktop UI + IPC` — [App.tsx:L125-L167](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/src/App.tsx#L125-L167), [AppPickerModal.tsx:L109-L195](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/src/components/AppPickerModal.tsx#L109-L195)
  - **Current Problem:** 4 components run independent `setInterval` pollers with inconsistent fallback states; `AppPickerModal` aborts icon extraction on every `search` keystroke and merges via `O(N * M)` scans.
  - **Proposed Model:** Add a `ServiceStatusProvider` in `App.tsx`, use a `Map` for icon updates, and decouple icon loading from the `search` dependency.
  - **Implementation Scope:** `apps/desktop/src/App.tsx`, `Home.tsx`, `Blocklists.tsx`, `DomainListPage.tsx`, `AppPickerModal.tsx`.
  - **Risks & Verification:** Run `cd apps/desktop && npm test`.
  - **Status:** Partial: `ServiceStatusProvider` shipped in [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)); `AppPickerModal` `Map` / `search` decoupling was not included in #92-#112.

- **Subsystem & Location:** `focus-core` / `focus-ipc` / `focus-store` / `src-tauri` — [protocol.rs:L98-L112](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/crates/focus-core/src/protocol.rs#L98-L112), [store.rs:L418-L653](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/crates/focus-store/src/store.rs#L418-L653), [client.rs:L59-L77](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/crates/focus-ipc/src/client.rs#L59-L77), [lib.rs:L267-L465](file:///C:/Users/bafna_sb19qr0/Desktop/Projects/focus-block/apps/desktop/src-tauri/src/lib.rs#L267-L465)
  - **Current Problem:** Untagged `ResponseData` conflates empty lists; `row_to_session` falls back to `Utc::now()` on bad timestamps; `get_preset` scans all presets; `client.rs` duplicates framing; `src-tauri` runs sync PowerShell without a timeout and duplicates extension-origin discovery.
  - **Proposed Model:** Tag `ResponseData`, return `StoreError` on corrupt rows, query `WHERE id = ?1` in `get_preset`, share `codec` framing, make `list_installed_apps` async with timeout, and move origin discovery to `focus-core`.
  - **Implementation Scope:** `crates/focus-{core,ipc,store}/src/`, `apps/desktop/src-tauri/src/lib.rs`, `service/focus-service/src/native_host.rs`.
  - **Risks & Verification:** Update TypeScript IPC decoders if `ResponseData` wire format changes; run `cargo test --workspace`.
  - **Status:** Shipped in [#100](https://github.com/ArhamBafna/focus-block/issues/100) ([`9c25c6b`](https://github.com/ArhamBafna/focus-block/commit/9c25c6b)), [#101](https://github.com/ArhamBafna/focus-block/issues/101) ([`77751c0`](https://github.com/ArhamBafna/focus-block/commit/77751c0)), [#102](https://github.com/ArhamBafna/focus-block/issues/102) ([`0800ce7`](https://github.com/ArhamBafna/focus-block/commit/0800ce7)), and [#103](https://github.com/ArhamBafna/focus-block/issues/103) ([`b421e05`](https://github.com/ArhamBafna/focus-block/commit/b421e05)).

*(Also from First-Principles review: delete unused `apps/desktop/public/vite.svg` and `apps/desktop/src/assets/react.svg`, inline or remove `DomainListPage.tsx`, fix stale root `npm install`/`pnpm` instructions in `README.md`, and separate one-time UAC/registry/ACL setup from `scripts/start.ps1`.)*
- **Status (First-Principles follow-ups):** Shipped across [#105](https://github.com/ArhamBafna/focus-block/issues/105) ([`296c03a`](https://github.com/ArhamBafna/focus-block/commit/296c03a)) for `DomainListPage.tsx`, [#109](https://github.com/ArhamBafna/focus-block/issues/109) ([`c0b5c6c`](https://github.com/ArhamBafna/focus-block/commit/c0b5c6c)) for `vite.svg`/`react.svg`, [#111](https://github.com/ArhamBafna/focus-block/issues/111) ([`f61214e`](https://github.com/ArhamBafna/focus-block/commit/f61214e)) for `README.md`, and [#112](https://github.com/ArhamBafna/focus-block/issues/112) ([`1245986`](https://github.com/ArhamBafna/focus-block/commit/1245986)) for `scripts/setup.ps1` / `scripts/setup.bat`.

---

## 7. Pre-ship 20-point vibe & polish audit

- [major] Lane 1 (Consistent design): Hardcoded hex colors bypass CSS design tokens — `apps/desktop/src/pages/Home.tsx:19-23`, `Blocklists.tsx:241,284-285,398-413`, `History.tsx:11,17`, `apps/extension/popup/pages/Whitelist.tsx:200,238-244`, `apps/extension/blocked/index.html:14-15`
  - Issue: Status banners, error states, badges, and dark modals use inline hex colors instead of `App.css` tokens.
  - Evidence: `backgroundColor: "#fff8e0"`, `color: "#027a48"`, `bg-[#1a1a1a]`
  - Fix: Define semantic `--color-warning-*`, `--color-error-*`, and `--color-success-*` tokens in `App.css` and use them everywhere.
  - Status: Shipped in [#106](https://github.com/ArhamBafna/focus-block/issues/106) ([`a02a99a`](https://github.com/ArhamBafna/focus-block/commit/a02a99a)) and [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).

- [major] Lane 1 (Consistent design): Low text contrast on status and muted labels — `apps/desktop/src/pages/Settings.tsx:225`, `apps/extension/popup/pages/Settings.tsx:308`, `apps/desktop/src/pages/Blocklists.tsx:223,367`, `apps/extension/blocked/index.html:14,89`
  - Issue: `--color-glow` (`#ffa946`) on `#f5f5f0` (~1.9:1), `--color-neutral-400` (`#4e7d6b`) on `#ffffeb` (~4.3:1), and `#888880` on `#ffffeb` (~3.4:1) fail WCAG AA (4.5:1) for small text.
  - Evidence: `color: "var(--color-glow)"` on `"Desktop not running"`
  - Fix: Darken warning/muted text tokens (e.g. `#7a4700` for warning text, `#33594a` for muted text on cream).
  - Status: Shipped in [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).

- [major] Lane 1 (Consistent design): Inconsistent button border radii and page padding — `apps/desktop/src/pages/Blocklists.tsx:206-219,264,401`, `DomainListPage.tsx:68-132`, `Schedule.tsx:357`, `Presets.tsx:120`
  - Issue: Button radii mix `8px`, `10px`, `12px`, and `100px`; page padding varies between `20px` and `32px 40px`.
  - Evidence: `borderRadius: "10px"` vs `borderRadius: "100px"`
  - Fix: Standardize pill vs. rectangular button radius and page container padding tokens.
  - Status: Shipped in [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).

- [major] Lane 2 (On mobile / 380px popup): Horizontal nav overflow without scroll indicator — `apps/extension/popup/App.tsx:74`, `apps/extension/popup/App.css:128-138`
  - Issue: 6 nav items plus the logo exceed `380px`, and `.top-nav` hides scrollbars (`scrollbar-width: none`), clipping `Settings` off-screen.
  - Evidence: `.top-nav { overflow-x: auto; scrollbar-width: none; }`
  - Fix: Make nav items fit within `380px` (compact spacing or overflow menu) instead of clipping `Settings`.
  - Status: Shipped in [#108](https://github.com/ArhamBafna/focus-block/issues/108) ([`d2f36fa`](https://github.com/ArhamBafna/focus-block/commit/d2f36fa)).

- [major] Lane 2 (On mobile / 380px popup): `whiteSpace: "nowrap"` overflows container — `apps/extension/popup/pages/Home.tsx:548`
  - Issue: Mode description `"block all sites except those in allow list for a set time"` overflows the `320px` popup width.
  - Evidence: `whiteSpace: "nowrap"`
  - Fix: Remove `whiteSpace: "nowrap"` so the description wraps cleanly.
  - Status: Shipped in [#108](https://github.com/ArhamBafna/focus-block/issues/108) ([`d2f36fa`](https://github.com/ArhamBafna/focus-block/commit/d2f36fa)).

- [minor] Lane 2 (On mobile / 380px popup): Small icon button tap targets — `apps/desktop/src/pages/Schedule.tsx:359`, `Presets.tsx:386`, `Blocklists.tsx:347`, `apps/extension/popup/pages/Whitelist.tsx:48`
  - Issue: `Trash`, `PencilSimple`, and `X` icon buttons measure `20px–28px`, below comfortable hit target sizes.
  - Fix: Increase padding/min-size to at least `32px–36px`.
  - Status: Shipped in [#108](https://github.com/ArhamBafna/focus-block/issues/108) ([`d2f36fa`](https://github.com/ArhamBafna/focus-block/commit/d2f36fa)).

- [major] Lane 3 (Every state): Missing loading states and swallowed errors across list pages — `apps/desktop/src/pages/{Blocklists,Presets,History,Schedule}.tsx`, `DomainListPage.tsx`, `apps/extension/popup/pages/{Blocklists,Whitelist,Schedule,History,Settings}.tsx`
  - Issue: Lists flash empty state (`"No domains yet"`) before initial load resolves, and IPC failures only call `console.error`. Extension `Settings.tsx:168-169` stays stuck on `"Loading…"` if `getSettings()` rejects.
  - Evidence: `catch (err) { console.error("Failed to load...", err); }`
  - Fix: Track `loading` and `error` states per page and render an explicit retryable error state.
  - Status: Shipped in [#108](https://github.com/ArhamBafna/focus-block/issues/108) ([`d2f36fa`](https://github.com/ArhamBafna/focus-block/commit/d2f36fa)).

- [major] Lane 3 (Every state): Global `button:hover` lift applied to switches and icon buttons — `apps/desktop/src/App.css:113-123`, `apps/extension/popup/App.css:156-166`
  - Issue: `button:not(:disabled):hover { transform: translateY(-1px) scale(1.015); }` with `!important` overrides switch knob transitions on `Toggle` (`role="switch"`) and icon buttons.
  - Evidence: `button:not(:disabled):hover { transform: translateY(-1px) scale(1.015); }`
  - Fix: Scope the lift effect to `.btn-primary` / action buttons instead of the bare `button` element selector.
  - Status: Shipped in [#107](https://github.com/ArhamBafna/focus-block/issues/107) ([`0dbab6e`](https://github.com/ArhamBafna/focus-block/commit/0dbab6e)).

- [minor] Lane 3 (Every state): Missing modal/drawer open transitions — `apps/extension/popup/pages/Whitelist.tsx:173`, `apps/desktop/src/pages/Presets.tsx:134`
  - Issue: `showTempModal` and `showForm` snap open with no transition.
  - Fix: Add the same fade/scale transition used in `History.tsx:139-140`.
  - Status: Shipped in [#108](https://github.com/ArhamBafna/focus-block/issues/108) ([`d2f36fa`](https://github.com/ArhamBafna/focus-block/commit/d2f36fa)).

- [critical] Lane 4 (Real user): Un-disabled `End Session` button in `TypingChallenge` — `apps/extension/popup/components/ChallengeGate.tsx:168-176`
  - Issue: Visually styled as disabled (`opacity: 0.5`, `cursor: "not-allowed"`), but lacks `disabled={input !== textToType}`, allowing click submission when incomplete.
  - Evidence: `opacity: input === textToType ? 1 : 0.5, cursor: input === textToType ? "pointer" : "not-allowed"`
  - Fix: Add `disabled={input !== textToType}` and verify inside `onSubmit`.
  - Status: Shipped in [#94](https://github.com/ArhamBafna/focus-block/issues/94) ([`00298b8`](https://github.com/ArhamBafna/focus-block/commit/00298b8)).

- [major] Lane 4 (Real user): Keyboard accessibility and focus ring gaps — `apps/desktop/src/App.css:125-128`, `apps/extension/popup/App.css:168-171`, `AppPickerModal.tsx:287-295`, `ChallengeGate.tsx:298-308`, `History.tsx:138-149`, `Extension Whitelist.tsx:173-205`
  - Issue: Inputs suppress `outline: "none"` without `:focus-visible` styling; `AppPickerModal` cards and `PatternChallenge` cells use `<div onClick>` instead of `<button>`; several modals lack `Escape` handling, focus trapping, and `aria-label` on icon/toggle controls.
  - Fix: Restore `:focus-visible` rings for all interactive elements, use `<button>` for clickable items, and add `Escape` + focus trap + `aria-label` to all modals and switches.
  - Status: Shipped in [#109](https://github.com/ArhamBafna/focus-block/issues/109) ([`c0b5c6c`](https://github.com/ArhamBafna/focus-block/commit/c0b5c6c)).

- [minor] Lane 4 (Real user): Plain-text GitHub issues URL instead of link — `apps/extension/popup/pages/Privacy.tsx:146`
  - Issue: `github.com/ArhamBafna/focus-block/issues` is rendered as plain text, not an `<a>` tag.
  - Fix: Wrap in `<a href="https://github.com/ArhamBafna/focus-block/issues" target="_blank" rel="noreferrer">`.
  - Status: Shipped in [#109](https://github.com/ArhamBafna/focus-block/issues/109) ([`c0b5c6c`](https://github.com/ArhamBafna/focus-block/commit/c0b5c6c)).

- [minor] Lane 5 (Before launch): Missing HTML metadata and favicons — `apps/desktop/index.html:4-8`, `apps/extension/popup/index.html:4-8`, `apps/extension/blocked/index.html:4-7`
  - Issue: Missing favicons across all three HTML entry points and missing `<meta name="description">` in extension HTML files.
  - Fix: Add favicon `<link>` tags and `<meta name="description">`.
  - Status: Shipped in [#109](https://github.com/ArhamBafna/focus-block/issues/109) ([`c0b5c6c`](https://github.com/ArhamBafna/focus-block/commit/c0b5c6c)).

- [minor] Lane 5 (Before launch): Stale/placeholder UI copy — `apps/desktop/src/pages/Blocklists.tsx:224-225`, `apps/extension/popup/pages/Home.tsx:555`
  - Issue: `Blocklists.tsx` tells users Chrome sync is "planned" even though it is implemented; `Home.tsx` says `"hover over button for details"`.
  - Fix: Update `Blocklists.tsx` to reflect active Chrome sync and replace the hover-only prompt.
  - Status: Shipped in [#98](https://github.com/ArhamBafna/focus-block/issues/98) ([`4999257`](https://github.com/ArhamBafna/focus-block/commit/4999257)) and [#110](https://github.com/ArhamBafna/focus-block/issues/110) ([`c59fc54`](https://github.com/ArhamBafna/focus-block/commit/c59fc54)).

---

## 8. Implementation agent prompt (Historical)

> **Historical note:** This prompt was generated before execution. The work was broken down and shipped across four lanes under Wayfinder map [#91](https://github.com/ArhamBafna/focus-block/issues/91) (issues [#92](https://github.com/ArhamBafna/focus-block/issues/92) through [#112](https://github.com/ArhamBafna/focus-block/issues/112)), and the final per-finding status reconciliation is tracked in [#113](https://github.com/ArhamBafna/focus-block/issues/113).

```markdown
You are implementing the fixes from `docs/full_audit_findings.md` for the `focus-block` repository (Desktop Tauri + React app, Chrome Extension MV3, Rust backend crates + Windows service, and docs). Work in a single coordinated pass, verify each layer with its test suite (`cargo test --workspace`, `cd apps/desktop && npm test`, `cd apps/extension && npm test`), and preserve all existing behavior not called out below.

### Priority 1: Security & Spec Authority (ADR 0002 & ADR 0001)
1. **Fix fake disabled state**:
   - In `apps/extension/popup/components/ChallengeGate.tsx:168-176`, add `disabled={input !== textToType}` to the `TypingChallenge` submit button.
2. **Enforce session & challenge authority in the backend/worker**:
   - In `apps/extension/background/service-worker.ts` and `apps/extension/popup/lib/ipc.ts`: move challenge minting/verification, temporary allows (5-per-session cap, 30..150s escalating wait, written reason, duration bounds, clear on session end), schedule CRUD, and settings updates into `service-worker.ts` under `withLock`. Reject mid-session challenge-settings changes and tokenless `session:stop`.
   - Move the `active_session` lock check inside `withLock` in `mutateSiteList` (`service-worker.ts:1136-1147`).
   - Remove concurrent `removeTemporaryAllow` writes from `apps/extension/popup/pages/Whitelist.tsx:86-91`.
   - In `crates/focus-core/src/protocol.rs`, `crates/focus-store/src/store.rs`, and `service/focus-service/src/session_manager.rs`: block `RemoveAppBlockTarget` and active-session-affecting `UpdateSchedule`/`DeleteSchedule` mid-session; add stop-challenge pass verification and temporary-allow enforcement; add desktop stop-challenge UI and settings in `apps/desktop/src/pages/Home.tsx` and `Settings.tsx`.
   - Add client mutation timestamps for ADR 0001 LWW ordering in `protocol.rs` / `store.rs`, and support `*word` wildcards in `apps/desktop/src/lib/ipc.ts:normalizeDomain`.

### Priority 2: Rust Backend Reliability & Protocol Safety
1. In `service/focus-service/src/app_enforcement.rs`, replace `.unwrap()` on `RwLock`/`Mutex` with poison-safe handling, and fix the `CoUninitialize()` leak on `ExecNotificationQuery` error (lines 407-409).
2. In `service/focus-service/src/service.rs`, move `SessionManager` onto a dedicated blocking/actor thread behind an async channel so sync SQLite and `thread::sleep` do not block Tokio worker threads.
3. In `crates/focus-store/src/store.rs`: return `StoreError` on unparseable `started_at` or negative `planned_duration_sec` in `row_to_session` (lines 640-653) instead of `Utc::now()`, and query `WHERE id = ?1` directly in `get_preset` (lines 418-420).
4. In `crates/focus-core/src/protocol.rs:98-112`, tag `ResponseData` (or wrap `Domains`/`Presets`/`Sessions`) so empty `Vec` responses deserialize unambiguously, and update TypeScript IPC decoders to match.
5. In `crates/focus-ipc/src/codec.rs` and `client.rs`, share `read_message`/`write_message` and enforce `MAX_IPC_MESSAGE_BYTES` before `as u32`.
6. Extract duplicated extension-origin discovery from `apps/desktop/src-tauri/src/lib.rs:408-465` and `service/focus-service/src/native_host.rs:157-273` into `crates/focus-core`, and make `list_installed_apps` async with a bounded timeout while removing duplicate Store-app PowerShell logic in `list_store_apps`.

### Priority 3: Frontend Architecture, UI Polish & Accessibility
1. **Unify Desktop & Extension shared logic**: Extract duplicated schedule validation, date/time helpers, and domain normalization into a shared TS module; unify `storage.ts` and `service-worker.ts` types using a discriminated union (`kind: "manual" | "scheduled" | "desktop_mirror"`) for `ActiveSessionRecord`.
2. **Centralize Desktop status polling**: Add a `ServiceStatusProvider` in `apps/desktop/src/App.tsx` so `Home`, `Blocklists`, and `DomainListPage` share one poller and never report `sessionActive = true` when the service is unreachable. Inline `DomainListPage.tsx` into `Whitelist.tsx`.
3. **Align WisprFlow Design System & Fix Pre-Ship Issues**:
   - Restyle `AppBlockedModal.tsx` and `AppPickerModal.tsx` to match the warm `#ffffeb` / `#1a1a1a` palette (remove `#000000`, `#ffffff`, purple gradients/glows, and spring bounce); key `AppPickerModal` icon updates in a `Map` without aborting on search keystrokes.
   - Replace all hardcoded hex colors with semantic CSS variables in `App.css` with WCAG AA contrast (>= 4.5:1), scope `button:hover` lift away from switches/icon buttons, standardize radii/padding/desktop widths, and replace raw `⚠`/`◌`/`●`/`○`/`←` with Phosphor icons.
   - Fix extension popup `.top-nav` overflow clipping `Settings` at `380px`, remove `whiteSpace: "nowrap"` in `Extension Home.tsx:548`, add loading/error states and in-flight submit guards, and restore `:focus-visible` rings, `<button>` semantics, `Escape`/focus-trap, and `aria-label` attributes.
   - Delete unused `apps/desktop/public/vite.svg` and `apps/desktop/src/assets/react.svg`, add favicons and meta descriptions, and link the GitHub issues URL in `Privacy.tsx:146`.

### Priority 4: Prose, Docs & Scripts Cleanup
1. Remove em-dashes and AI-sounding phrasing in `README.md`, `docs/privacy.md`, `docs/windows-installer.md`, `docs/adr/0001-two-way-blocklist-sync.md`, `AGENTS.md`, `ChallengeGate.tsx:122`, and user-facing UI strings per Section 4.
2. Fix stale `README.md` root `npm install` / `pnpm` instructions, update `apps/desktop/src/pages/Blocklists.tsx:224-225` copy, and split one-time UAC/registry/ACL setup out of `scripts/start.ps1`.
```
