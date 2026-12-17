# Focus Block

A distraction blocking service: timed focus sessions and schedules that block distracting sites and applications across a desktop app and a Chrome extension.

## Language

**Focus Session**:
An active timed period during which distracting sites and applications are blocked.

**Blocklist**:
A set of domain rules and application targets that are restricted during a focus session or standard blocking schedule.

**Whitelist / Allowlist**:
An explicit set of allowed domains that bypass restrictions during standard blocklist mode, or the sole permissible domains during lockdown mode.

**Native Messaging Bridge**:
The local communication channel linking the Chrome browser extension to the desktop daemon.

**Offline Action Queue**:
A persistent FIFO list in the Chrome extension holding site additions and removals enacted while the desktop background service is disconnected, replayed automatically upon reconnection.

**Session Authority**:
The component that owns a running focus session and enforces its lock: the desktop background service for a session started in the desktop app, the extension's background worker for a session started in the popup. Neither can end a session the other owns.

**Session Lock**:
The rule that, while a focus session runs, nothing that would loosen it can change: no blocked site removed, no allowed site added or removed, no app-block target removed, and no edit or deletion of the schedule driving the session. The only exception is a frictioned **Temporary Allow** (capped at five per session). The refusal names the action and tells the user to stop the session first. The session authority enforces the lock; screens only present it.

**Clock Extension**:
Time added to a session when the system clock moved while the machine was off, equal to the distance it moved, so a clock change can never shorten a session. While the session runs it shows as a quiet marker on the session card, `Clock moved while this computer was off · +47 min`, and it is recorded on that session's history row. An extension under one minute is recorded but not shown.

**Challenge**:
The obstacle a session authority requires before it will end a running session, of the type the user configured (countdown, typing, pattern, maths, reflection).

**Challenge Pass**:
The authority's record that a challenge was completed for one session. The authority mints it, it is single use, it is bound to that session, it expires, and no screen can create one. A stop request carries a pass, never a claim that one was earned.

**Temporary Allow**:
A time-boxed exception for one site or one app target during a session, for a duration the user picks (1 to 60 seconds, 1 to 60 minutes, or 1 to 24 hours). It is the one frictioned door in the session lock: a wait of 30 seconds that grows by 30 for each allow already made in the session, then the site or the app, then a written reason. Five per session, shared by sites and apps; the sixth is refused. It never outlives the session, and it is recorded with its reason in history.

**Stop Suppression**:
The record that a schedule which started a focus session may not start another one for the rest of its window, so stopping a session at 10:00 does not buy a fresh start seconds later. It is held per schedule and ends at that schedule's current end time: deleting the schedule clears it, and editing the end time moves it. It survives a restart, and it produces no user-facing text.

**Wildcard**:
A blocklist, allowlist or temporary-allow entry written as a star followed by at least four characters, such as `*game`. It matches any address containing that text in the host, the path or the search terms, and the characters counted are the ones after the star. A star with fewer than four after it is refused when typed, and every list applies the same rule.
