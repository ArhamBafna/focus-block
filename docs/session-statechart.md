# Session lifecycle, from the user's point of view

This is the statechart a person actually experiences. It is written from the
outside: what the window and the popup show, what they let you do, and what they
refuse. The rules behind it are [ADR 0002](adr/0002-session-authority.md)
(session authority and the stop challenge) and
[ADR 0001](adr/0001-two-way-blocklist-sync.md) (two-way list sync).

Two things are true in every state below:

- **The owner is not the screen.** A session started in the desktop app is owned
  by the desktop background service; a session started in the popup is owned by
  the extension's background worker. The window and the popup only ask, show the
  answer, and display the refusal text. Neither can end the other's session.
- **Nothing loosens a session without ending it.** Removing a blocked site,
  adding an allowed site, editing or deleting a schedule, or switching a stop
  challenge off mid-session is refused with a message that names the action and
  says to stop the session first.

```mermaid
stateDiagram-v2
    [*] --> Idle

    state "Idle" as Idle
    state "Active - manual session" as ActiveManual
    state "Active - scheduled session" as ActiveScheduled
    state "Pending stop challenge" as PendingChallenge
    state "Minted stop pass" as StopPass
    state "Temp allow door - waiting" as AllowWaiting
    state "Temp allow door - site and reason" as AllowPrompts
    state "Stopped - schedule suppressed" as StoppedSuppressed
    state "Completed" as Completed

    Idle --> ActiveManual : Start session (15-120 min)
    Idle --> ActiveScheduled : Schedule window opens

    ActiveManual --> ActiveScheduled : Schedule window opens and takes over
    ActiveManual --> ActiveManual : Remove block, edit allowlist, weaken challenge - refused
    ActiveScheduled --> ActiveScheduled : Remove block, edit allowlist, edit schedule, weaken challenge - refused

    ActiveManual --> PendingChallenge : Stop requested
    ActiveScheduled --> PendingChallenge : Stop requested

    PendingChallenge --> StopPass : Challenge completed
    PendingChallenge --> ActiveManual : Abandoned or expired - session keeps running
    PendingChallenge --> ActiveScheduled : Abandoned or expired - session keeps running

    StopPass --> Idle : Stop with pass - manual session
    StopPass --> StoppedSuppressed : Stop with pass - scheduled session
    StopPass --> ActiveManual : Pass expired unused
    StopPass --> ActiveScheduled : Pass expired unused

    ActiveManual --> AllowWaiting : Request temporary allow (slots 1-5)
    ActiveScheduled --> AllowWaiting : Request temporary allow (slots 1-5)

    AllowWaiting --> AllowPrompts : Wait ends (30 / 60 / 90 / 120 / 150 s)
    AllowWaiting --> AllowWaiting : Popup closed - wait starts again

    AllowPrompts --> ActiveManual : Written reason accepted
    AllowPrompts --> ActiveScheduled : Written reason accepted
    AllowPrompts --> ActiveManual : Popup closed - attempt lost
    AllowPrompts --> ActiveManual : Sixth allow refused (5 of 5 used)

    ActiveManual --> Completed : Planned duration reached
    ActiveScheduled --> Completed : Schedule window ends
    Completed --> Idle
    StoppedSuppressed --> Idle : Window ends, suppression cleared

    note right of Idle
        Lists are editable here. Chrome edits made while the desktop
        service is down are queued and replayed on reconnect.
    end note

    note right of ActiveManual
        The owner enforces the lock. The stop challenge in force is the
        one the session started with.
    end note

    note right of ActiveScheduled
        A scheduled session is the window's own session. Stopping it does
        not end the schedule, it suppresses the restart until the window ends.
    end note

    note right of StopPass
        Minted by the authority, bound to one session, single use, and it
        expires. A pass cannot be spent on a site.
    end note

    note right of AllowPrompts
        The cap, the duration limits (1-60 s, 1-60 min, 1-24 h) and the
        expiry live in the authority. The allow never outlives the session
        and cannot end one.
    end note
```

## What each state means for the user

| State | What you see | What you can do | What is refused |
| --- | --- | --- | --- |
| Idle | No running session; your lists | Start a manual session, create/edit/delete schedules, edit blocklist and whitelist, change challenge settings | Nothing session-related |
| Active - manual | A countdown and the running policy | Add blocked sites (tightening), request a temporary allow, start the stop challenge | Removing blocks, editing allowed sites, editing schedules, weakening the challenge |
| Active - scheduled | Same, labelled with the schedule | Same as manual; the schedule itself is frozen | Editing or deleting the schedule that is running, plus every loosening edit |
| Pending stop challenge | The challenge the session started with | Complete it, or close it | Stopping without a pass; switching challenge type, turning it off, or shortening it |
| Minted stop pass | Nothing special; the pass is held by the authority | Stop once, with that pass | Reusing the pass, using it on another session, using it after it expires |
| Temp allow door - waiting | A countdown that grows with each allow already made | Wait it out, or close the popup | Submitting early; a sixth allow in the same session |
| Temp allow door - site and reason | A site field and a written-reason field | Enter a site or wildcard, a duration in range, and a reason | An empty reason, an out-of-range duration, or no live wait |
| Stopped - schedule suppressed | Idle, but the schedule will not restart yet | Everything Idle allows, including editing the schedule that drove it | Nothing extra; the suppression only blocks the automatic restart |
| Completed | The session in history | Everything Idle allows | Nothing |

## Why the waiting door exists

The first allow in a session costs a 30-second wait, the second 60, then 90, 120
and 150 seconds. Five allows per session are shared by sites and apps, so a
session cannot hand out ten exceptions. Closing the popup during any step loses
the attempt and the next one starts the wait again, deliberately: the wait and
the two prompts are the screen's ritual, while the cap, the duration limits and
the expiry are enforced by the authority.

The stop challenge and this door are separate. A stop pass cannot be spent on a
site, and an allow cannot end a session.
