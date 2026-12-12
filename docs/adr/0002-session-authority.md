# ADR 0002: Session Authority and the Stop Challenge

- **Status**: Accepted
- **Date**: 2026-11-27
- **Context**: The audit found five zero-friction ways out of a locked session and one asymmetry
  between the two surfaces (FB-BY-002, -003, -004, -009, -010, -016). Each was a place where the
  interface, not the component that owns the session, decided whether the lock applied. Gate 01
  (ticket #71) put a determined user in scope; gate 02 (#72) decided one account per machine with a
  caller check on the pipe; ADR 0001 clause 4 already promised a list lock, but placed it only
  partly in the service.

## Decision

1. **The session authority enforces the lock.** The component that owns a running session is the
   desktop background service for a session started in the desktop app, and the extension's
   background worker for a session started in the popup. Each enforces the lock for its own
   session. Neither can end a session the other owns.
2. **Screens only present.** The popup and the desktop window ask the authority, display its answer,
   and show its refusal text. No screen decides whether an action is allowed, and no screen can
   produce a challenge pass.
3. **Nothing loosens a session without ending it.** While a session runs, every action that would
   loosen it is refused outright, with a message that names the action and says to stop the session
   first. There is no mid-session pass, cap, exemption or priced exception.
4. **The stop challenge is the only gate.** It is minted by the authority, never by a screen, and it
   is bound to one session. A pass is single use, expires, and is recorded by the authority alone.
   The stop command requires a recorded pass. Because every other loosening action is refused, one
   pass authorises exactly one stop.
5. **The challenge's own settings are frozen for the session.** The challenge in force is the one the
   session started with; switching it off, changing its type or shortening its countdown mid-session
   is itself a loosening action and is refused.
6. **A Chrome-only session stays a speed bump.** The browser belongs to the user: developer tools,
   uninstalling the extension and using another browser are outside the product's reach. The
   extension enforces the same rules as the service for its own sessions, which makes the lock
   consistent and removes the accident-level exits, not unbreakable. No user-facing text in the
   extension, the desktop app, the store listing or the privacy policy describes how to get around
   the lock.
7. **A temporary allow is the one frictioned door.** During a session, one site or one app target can
   be allowed for a duration the user picks (1 to 60 seconds, 1 to 60 minutes, or 1 to 24 hours) through an
   allow door: a wait that grows by 30 seconds for each allow already made in the session (30, 60, 90,
   120, 150), then the site or the app, then a written reason. Five allows per session, shared by
   sites and apps, so a session cannot hand out ten exceptions; the sixth is refused with the count
   shown. The desktop enforcer is what skips an allowed app for its duration. The allow never outlives the session. Closing the popup during any step loses the attempt
   and the next one starts the wait again, deliberately. The cap, the duration limits and the expiry
   are enforced by the authority; the wait and the two prompts are the screen's ritual. The stop
   challenge and this door are separate: a stop pass cannot be spent on a site, and an allow cannot
   end a session.

### Deliberate exceptions

- **Five clicks on the challenge title dismiss the challenge.** In
  `apps/extension/popup/components/ChallengeGate.tsx`, five clicks on the "Stop Session Challenge"
  heading run the same success path as completing the challenge, so the session stops. This is a
  product choice, a quiet escape hatch for an urgent stop, not a bug. An audit must not report it
  as a finding, and it is not the removed tokenless stop command.

## Consequences

- Stopping ends a session and always costs the challenge; a scheduled session that is stopped stays
  suppressed until its window ends, so it does not immediately restart. The suppression only blocks
  the automatic restart: once the session is stopped, every schedule, including the one that drove
  it, can be edited or deleted like any other.
- A site needed mid-session has its own door: at least a 30-second wait, a site prompt, a written
  reason, and one of five slots for that session. The first is cheap, the last is not, and the sixth
  means stopping or doing without.
- The desktop gains a challenge it never had, and the two surfaces now offer the same challenge
  types and the same settings.
- The tokenless stop command is removed rather than guarded. The five-click challenge title is not
  removed: it stays as the deliberate exception above. The temporary allowlist is not removed
  either: it is rebuilt as the door above, behind the wait, the site prompt and the written
  reason.
- The wait and the two prompts live in the popup, so closing it loses the attempt and the next one
  starts the wait again. The cap, the duration limits and the expiry live in the authority, so the
  popup can grant itself neither a sixth allow nor a longer one.
- A temporary allow may be as long as 24 hours, which inside a shorter session means "until the
  session ends": the allow never outlives the session. Wildcard breadth now applies to temporary
  allows too, and is decided once in issue #83.
- **Accepted limit**: this is friction, not authentication. A local user who writes a script can
  perform the challenge themselves or speak the protocol directly, so the guarantee is that no path
  through the product ends a session without the challenge, not that the challenge proves a human.
  The docs record the limit; the product and the listing never advertise it.
- Caller identity on the pipe is the separate half decided by gate 02, and remains a prerequisite
  for the lock meaning anything against a second local account.