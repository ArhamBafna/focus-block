# Domain Glossary

## Focus Session
An active timed period during which distracting sites and applications are blocked.

## Blocklist
A set of domain rules and application targets that are restricted during a focus session or standard blocking schedule.

## Whitelist / Allowlist
An explicit set of allowed domains that bypass restrictions during standard blocklist mode, or the sole permissible domains during lockdown mode.

## Native Messaging Bridge
The local communication channel linking the Chrome browser extension to the desktop daemon (`focus-service` / `focus-native-host`) over standard input/output.

## Offline Action Queue
A persistent FIFO list in the Chrome extension holding site additions and removals enacted while the desktop background service is disconnected, replayed automatically upon reconnection.

## Session Lock
A policy state during an active session where list modifications (specifically removals of blocked sites) are prohibited across both desktop and browser interfaces.
