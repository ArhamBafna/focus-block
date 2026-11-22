## Problem Statement

Users frequently encounter distracting websites while browsing in Google Chrome and want to add them to their blocklist directly from the Chrome extension popup. Currently, sync is only one-way (from the desktop app into the Chrome extension). When a user adds or removes a site in the Chrome extension popup, the change only lives in the browser's local cache and does not propagate to the desktop app. Subsequent updates from the desktop app overwrite any browser-side modifications, leading to lost edits, confusion, and inconsistent blocking behavior.

## Solution

Implement a bidirectional (two-way) sync mechanism modeled after Freedom.to:
1. When a user adds or removes a domain in the Chrome extension popup, the change is dispatched via the native messaging bridge to the desktop background service and saved directly into the authoritative SQLite database.
2. If the desktop service is offline or unreachable, the Chrome extension applies the edit optimistically in local storage and records the mutation in a persistent offline action queue. The moment the desktop service reconnects, the queue flushes in chronological order.
3. If an active focus session is running with lockdown or session protection enabled, both the desktop app and the Chrome extension prevent removing blocked domains (or expanding allowlists) and present an informative notification to the user.
4. When the desktop service updates its lists, the updated policy snapshot pushes immediately to the extension, keeping both environments in sync within seconds.

## How Freedom.to Operates (Architectural Baseline)

Freedom.to uses a centralized daemon architecture paired with companion browser extensions:
- **Central Authority**: The local daemon/service maintains the master list of blocked targets.
- **Companion Extension**: The extension acts as a peer client communicating over local sockets/native messaging. It presents UI and applies network redirects.
- **Optimistic Offline Queueing**: Edits made while the service is closed are cached locally with timestamps and automatically flushed to the central service upon reconnection.
- **Session Protection**: If an active session is in progress, attempts to delete blocklist items are rejected by the daemon and rejected in the UI to prevent focus circumvention.

## User Stories

1. As a user, I want to add a distracting website to my blocklist from the Chrome extension popup, so that it is saved to my main desktop application without retyping.
2. As a user, I want to remove a website from my blocklist in the Chrome extension popup, so that the site is also unblocked in my desktop application.
3. As a user, I want to add a site to my whitelist in the Chrome extension popup, so that the whitelist in the desktop application reflects the change.
4. As a user, I want to remove a site from my whitelist in the Chrome extension popup, so that it is removed from the desktop application whitelist as well.
5. As a user, I want to add or remove sites in the Chrome extension when the desktop app is closed, so that my actions are saved immediately and synced to the desktop app as soon as it opens.
6. As a user, I want my offline changes in Chrome to sync in exact chronological order when the desktop app reconnects, so that my most recent actions take precedence.
7. As a user, I want to see a clear notification in the Chrome popup if I try to remove a blocked site during an active focus session, so that I understand why the removal was disallowed.
8. As a user, I want the desktop app to also disallow removing blocked sites during an active focus session, so that neither interface permits bypassing session rules.
9. As a user, I want two-way sync to survive browser restarts, so that reopening Chrome always shows the correct, synced list.
10. As a user, I want two-way sync to survive desktop app restarts, so that relaunching the service retains all items added via the extension.
11. As a user, I want domain deletions initiated from Chrome to target the exact domain string, so that differences between extension storage IDs and database IDs do not delete the wrong item.
12. As a user, I want duplicate additions of the same domain in the extension and desktop to be handled gracefully without duplicate database rows or errors.

## Implementation Decisions

- **Domain-Based Deletion Protocol**: Add support in the native host bridge and service IPC for deleting domains by string value (`RemoveBlocklistDomain { domain: String }`, `RemoveWhitelistDomain { domain: String }`) in addition to ID-based deletion, ensuring browser mutations cleanly identify targets without needing database primary keys.
- **Native Host Permission Expansion**: Update the native messaging host's request allowlist (`native_request_allowed`) to permit write requests for blocklists and whitelists (`AddBlocklist`, `RemoveBlocklist`, `RemoveBlocklistDomain`, `AddWhitelist`, `RemoveWhitelist`, `RemoveWhitelistDomain`).
- **Session Mutation Guard**: Update `session_manager` in the Rust background service to enforce session locks: reject `RemoveBlocklist`, `RemoveBlocklistDomain`, `AddWhitelist`, and `RemoveWhitelistDomain` requests if an active session is running in a mode that forbids list modifications.
- **Desktop UI Session Guard**: Mirror the session guard in the desktop application UI so that blocklist removal controls are disabled/blocked while a session is active.
- **Extension Persistent Action Queue**: In `chrome.storage.local`, maintain a `pending_sync_actions` list storing timestamped mutation records `{ id: string, type: "add_blocklist" | "remove_blocklist" | "add_whitelist" | "remove_whitelist", domain: string, timestamp: number }`.
- **Extension Background Sync Worker**:
  - Intercept popup list mutations (`addBlocklist`, `removeBlocklist`, `addWhitelist`, `removeWhitelist`).
  - If the native host port is connected, send the request directly.
  - If disconnected or the request fails with service unavailable, append to `pending_sync_actions`.
  - When the native port establishes or reconnects, iterate through `pending_sync_actions` in timestamp order, dispatch each mutation, and clear successfully executed items from storage.
- **Reconciliation & Notification**:
  - If the service rejects a mutation due to an active session, display an error alert/toast in the extension popup and revert the optimistic change.
  - On receiving pushed policy snapshots from the desktop service, update `chrome.storage.local` to match the authoritative lists.

## Testing Decisions

- **Extension Unit Tests**: Test the background service worker sync queue logic (`apps/extension/background/__tests__/`):
  - Verify that adding an item when the native port is disconnected queues the action in `pending_sync_actions`.
  - Verify that when the native port connects, the queued actions are transmitted sequentially and cleared upon acknowledgment.
  - Verify that rejection errors (e.g., active session lock) revert local storage and emit an error message.
- **Rust Backend Tests**: Test IPC request handling in `service/focus-service` and `crates/focus-core`:
  - Test `RemoveBlocklistDomain` and `RemoveWhitelistDomain` against SQLite database.
  - Test session lock rejection when an active session is running.
  - Test that native host allowlist permits the necessary domain mutation messages.
- **Desktop UI Tests**: Test that the desktop blocklist view prevents deleting domains while a session is active.
- **End-to-End Tests**: Playwright browser test verifying that adding a domain in the popup propagates to the native storage mock and back.

## Out of Scope

- Cloud-based multi-device synchronization (syncing across different physical computers).
- Application blocking target configuration from within the Chrome extension (desktop application paths are managed solely on desktop).
- Modifying schedules or timer presets from the Chrome extension popup.

## Further Notes

- Builds on top of the native messaging bridge infrastructure introduced in #65 and the idle list push established in #68.
