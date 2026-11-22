# ADR 0001: Two-Way Blocklist Sync Architecture (Freedom.to Model)

- **Status**: Accepted
- **Date**: 2026-11-21
- **Context**: Users manage distracting websites both from the desktop application and directly from the Chrome extension popup. Previously, sync was one-way (desktop -> Chrome) and read-only on Chrome.

## Decision

Adopt the Freedom.to central-authority queue model for bidirectional list synchronization:

1. **Central Authority**: The local Rust background service SQLite database is the ultimate authority for blocklist and whitelist entries.
2. **Domain-Based Mutation Protocol**: The native messaging host bridge accepts write mutations (`AddBlocklist`, `RemoveBlocklistDomain`, `AddWhitelist`, `RemoveWhitelistDomain`) keyed by domain string instead of internal database integer IDs.
3. **Optimistic Local Queue**: When the Chrome extension makes changes while the desktop service is offline or disconnected, actions are queued chronologically in persistent extension storage (`chrome.storage.local`) and replayed upon reconnect.
4. **Session Lock Enforcement**: During an active locked session, neither desktop nor Chrome extension may remove entries from blocklists or add entries to allowlists. Any attempt yields a rejected response with an explanatory message.
5. **Conflict Resolution**: Chronological Last-Write-Wins (LWW) by timestamp.

## Consequences

- Chrome extension popup can seamlessly add/remove sites without losing synchronization with desktop.
- Anti-distraction guarantees remain intact during active sessions.
- Browser restarts and desktop service restarts safely converge on identical lists.
