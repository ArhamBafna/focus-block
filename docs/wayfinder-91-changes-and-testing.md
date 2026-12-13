# Wayfinder Map #91: Changes and Manual Testing Guide

This document lists every change landed from [Wayfinder map #91](https://github.com/ArhamBafna/focus-block/issues/91) (#92 through #113, plus the follow-up review fixes) and explains how to test each one by hand.

## Before You Start Testing

1. Run `.\scripts\setup.bat` once (as prompted) if you have not run it since the launcher split.
2. Run `.\scripts\start.bat` to launch the background service, build the Chrome extension, and open the desktop app.
3. Reload the unpacked FocusBlock extension in `chrome://extensions` if Chrome was already open.

---

## Lane 1: Session Authority and Enforcement (#92 to #99)

### #92: Audit report and intentional five-click bypass
- **What changed:** Added the full audit report to the repository and documented the five-click title bypass on the stop challenge as an intentional feature.
- **How to test:** Start a Lockdown session, click **Stop Session** to open the challenge screen, and click the challenge heading five times in a row. The session should stop right away.

### #93: Extension background worker owns all session rules
- **What changed:** Moved challenge creation, stop passes, temporary allows, schedules, and settings saves into the extension's background worker so the popup cannot bypass rules or overwrite storage directly.
- **How to test:**
  1. Start a Lockdown session in the extension popup with the Lockdown challenge enabled.
  2. Open **Settings** and try turning off the stop challenge while the session is active. Confirm the popup refuses the change with an error message.
  3. Open **Schedule** and try creating a schedule that starts right now or overlaps the running session. Confirm it is refused.

### #94: Disabled submit buttons and double-click protection
- **What changed:** Disabled challenge submit buttons until the input is valid (such as finishing the typing paragraph or reflection), and blocked rapid double-clicks on **Start** and **Stop**.
- **How to test:**
  1. Start a Lockdown session and open a Typing or Reflection challenge.
  2. Type only half the text and confirm the submit button stays disabled and cannot be clicked.
  3. On the Home screen, double-click **Start** or **Stop** quickly and confirm only one action runs without duplicate errors.

### #95: Safer list updates and live temporary-allow cleanup
- **What changed:** Made blocklist and allowlist edits wait their turn in the background worker so concurrent edits do not overwrite each other, and refreshed the Allowlist page as soon as a short temporary allow expires.
- **How to test:**
  1. Start a Focus or Lockdown session and open the extension **Allowlist** tab.
  2. Grant a short temporary allow (for example, 10 seconds).
  3. Leave the popup open and watch the countdown reach `0s`. Confirm the entry disappears automatically instead of staying stuck on screen.

### #96: Service-enforced stop passes, mid-session locks, and temporary allows
- **What changed:** Enforced single-use stop-challenge passes, frozen challenge settings during active sessions, schedule overlap refusals, and temporary allows (5 per session, 30s to 150s wait, written reason, duration limits) inside the Windows background service. Also kept temporary allow reasons on ended sessions so they show up in History.
- **How to test:**
  1. Start a Lockdown session in the desktop app.
  2. Go to **Settings** and try toggling the Lockdown stop challenge off. Confirm the app refuses it with a clear message.
  3. Go to **Schedule** and try creating a schedule whose window overlaps the running session. Confirm it is refused.

### #97: Stop challenges and toggles in the desktop app
- **What changed:** Added the five stop-challenge screens (countdown, typing, pattern, math, reflection) and the Lockdown / Focus challenge toggles to the desktop app.
- **How to test:**
  1. In the desktop app **Settings**, turn on the Lockdown challenge toggle and turn off the Focus challenge toggle.
  2. Start a Focus session and click **Stop**. Confirm it stops immediately with no challenge.
  3. Start a Lockdown session and click **Stop**. Confirm a challenge screen opens and that completing it stops the session.

### #98: Timestamped site-list sync and matching domain rules
- **What changed:** Added timestamps to blocklist and allowlist edits so older queued changes cannot overwrite newer ones during sync, and aligned wildcard (`*word`, at least 4 characters after `*`) and plain-domain validation rules across desktop and extension.
- **How to test:**
  1. On desktop **Allowlist** or **Blocklists**, try adding `*abc` (too short) and `a!b.com` (invalid character). Confirm both are refused.
  2. Add `*game` and `example.com`. Confirm both are accepted and appear in the Chrome extension lists as well.

### #99: Atomic state writes and single-flight sync
- **What changed:** Cleaned up race conditions in extension storage updates and sync queues so rapid edits stay consistent.
- **How to test:** Add and remove several sites in a row on the desktop app while the Chrome extension popup is open. Confirm both lists settle on the exact same entries without missing or resurrected items.

---

## Lane 2: Service Reliability and IPC (#100 to #103)

### #100: Dedicated service thread and bounded app discovery
- **What changed:** Moved session management onto a dedicated thread in the Windows service so slow app blocking checks cannot stall IPC requests, and added timeouts to Windows app discovery.
- **How to test:** Start an app-blocking session in the desktop app, then open **Settings** or click **Add Apps** to open the app picker. Confirm the UI stays responsive and loads installed apps without freezing.

### #101: Strict row loading and atomic error handling
- **What changed:** Stopped the store from guessing timestamps on corrupt session rows, fixed preset lookup by ID, and made schedule create/delete and session stop roll back cleanly if saving fails.
- **How to test:** Create a preset with custom domains, start a session from it, and confirm the session uses that exact preset's lists.

### #102: Tagged IPC responses
- **What changed:** Tagged every response from the Rust service with its data type so empty lists (for example, an empty preset list) can never be decoded as the wrong type.
- **How to test:** Delete all presets, schedules, or blocklist domains in the desktop app and refresh those pages. Confirm each page shows its own empty state cleanly without errors.

### #103: Unified IPC framing and extension origin discovery
- **What changed:** Consolidated IPC message framing with a strict size limit and unified how the desktop app and native host discover allowed Chrome extension IDs.
- **How to test:** In desktop **Settings**, check the Chrome extension connection status. Confirm it shows as linked and healthy.

---

## Lane 3: Frontend, UI, Accessibility, and Copy (#104 to #110)

### #104: Shared logic package and typed session states
- **What changed:** Moved domain validation, schedule helpers, date keys, and challenge trigger rules into a shared package (`packages/shared`) used by both apps.
- **How to test:** Create overlapping schedules on desktop and in the Chrome extension. Confirm both enforce the same overlap rules and day ordering.

### #105: Centralized service status polling and unified Allowlist page
- **What changed:** Replaced duplicate background pollers in the desktop app with one shared `ServiceStatusProvider` that shows an honest "service unreachable" state with a Retry button when the service is off, and merged the duplicate allowlist screen into one `Allowlist` page.
- **How to test:**
  1. Stop the background service while the desktop app is open. Confirm the desktop app shows an unreachable notice with a **Retry** button instead of faking an idle session.
  2. Start the background service again and click **Retry**. Confirm the app recovers normally.

### #106: Warm styling for app modals
- **What changed:** Restyled `AppBlockedModal` and `AppPickerModal` using the warm cream palette and smooth 180ms transitions instead of dark backgrounds and bouncy animations.
- **How to test:**
  1. Click **Add Apps** on desktop **Blocklists** to open the app picker. Confirm it uses the warm cream theme and smooth fade/scale animation.
  2. Block an app, start a session, and launch that blocked app. Confirm the "App Blocked" warning modal uses the same warm cream theme.

### #107: Color contrast, typography, radii, and Phosphor icons
- **What changed:** Standardized color tokens across desktop and extension CSS for WCAG AA contrast, applied `EB Garamond` serif headings, unified desktop page widths, scoped primary button hover lift, and replaced text glyphs with bold Phosphor icons.
- **How to test:** Click through every tab in both the desktop app and Chrome extension popup. Confirm headings use the serif font, icons look crisp and consistent, and no toggle switch or small icon button lifts awkwardly on hover.

### #108: Responsive 380px popup layout and loading/error states
- **What changed:** Fitted the extension popup navigation cleanly inside 380px without horizontal scrolling, wrapped mode descriptions, enlarged icon buttons to at least 32px, and added loading/error/retry states to list pages.
- **How to test:**
  1. Open the Chrome extension popup and check all six navigation tabs at the bottom. Confirm none are cut off and **Settings** is easy to reach without sideways scrolling.
  2. Check that mode descriptions wrap cleanly onto multiple lines.

### #109: Keyboard navigation, focus rings, and modal focus trapping
- **What changed:** Added visible `:focus-visible` outlines, replaced clickable `<div>` elements with real buttons (including the pattern challenge grid and app picker cards), wired `Escape` and Tab focus trapping on every modal (including keeping focus inside the Temporary Allow modal when it switches from the wait countdown to the form), and removed unused template SVG files.
- **How to test:**
  1. Navigate the desktop app and extension popup using only `Tab`, `Shift+Tab`, `Enter`/`Space`, and `Escape`.
  2. Confirm every button and toggle shows a clear focus ring.
  3. Open any modal (challenge gate, app picker, temporary allow, delete confirmation), press `Tab` repeatedly to confirm focus stays inside the modal, and press `Escape` to close it.
  4. On the extension **Allowlist**, start a temporary allow, wait for the countdown to finish, and confirm keyboard focus lands directly inside the site input box.

### #110: Allowlist naming, Title Case headings, and aligned start flow
- **What changed:** Renamed all user-facing "Whitelist" labels to **Allowlist**, standardized headings to Title Case (`Ready to Focus?`), made mode hints always visible, updated sync copy to say sync is live with the Chrome extension, and made the extension's session start flow one step like desktop.
- **How to test:**
  1. Check all tabs and headings in both apps to confirm the word "Whitelist" no longer appears to users.
  2. Open the extension **Home** tab and confirm you can pick Focus or Lockdown and duration inline and start in one click.

---

## Lane 4: Docs and Launcher (#111 to #113)

### #111: Plain prose documentation and setup instructions
- **What changed:** Rewrote `README.md`, `AGENTS.md`, docs, and UI strings in plain prose without em dashes, and updated setup instructions to match the new scripts.
- **How to test:** Read through `README.md` and `docs/torun.md` to confirm setup steps are clear and match the scripts in `scripts/`.

### #112: Split one-time setup into `setup.bat` and `setup.ps1`
- **What changed:** Separated one-time native-host registration and `ProgramData\FocusBlock` folder permission hardening into `scripts/setup.bat` and `scripts/setup.ps1`, and made `scripts/start.ps1` verify both file existence and folder ACL hardening before starting.
- **How to test:**
  1. Run `.\scripts\setup.bat` and confirm it completes and reports all four setup checks passing.
  2. Run `.\scripts\start.bat` and confirm it launches cleanly without asking for administrator permissions on every normal start.

### #113: Audit report status updates
- **What changed:** Updated every item in `docs/full_audit_findings.md` with its final status (shipped, partial, not covered, or skipped for the deliberate five-click bypass).
- **How to test:** Open `docs/full_audit_findings.md` and confirm every finding has a clear status marker.
