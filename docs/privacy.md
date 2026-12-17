# FocusBlock Privacy Policy

_Last updated: 16 December 2026_

FocusBlock is a distraction blocker. This policy covers all of it: the Chrome
extension, the Windows desktop app, the background service that runs while
Windows is on, and the database they share on your computer.

The extension shows the same substance on its **Privacy** screen (Settings →
Privacy), so the two cannot drift apart.

## Summary

FocusBlock has no accounts, no servers and no analytics. It keeps a record of
your own focus sessions on your own computer (which sites and apps a session
held you away from, and when the session ran) and sends nothing anywhere. There
is no company server to send it to.

## What is recorded

- **Your lists:** the sites you block, the sites you allow, and any
  time-boxed allow you create.
- **Your schedules and settings:** the blocking windows you configure, and your
  stop-challenge preferences.
- **Session records:** when a session started and ended, how long it was planned
  to last, how it ended, and the lists that were in force during it.
- **Blocked apps:** the applications you asked a session to close, stored as the
  file's path and an identity fingerprint of that file.
- **Installed applications:** the desktop app lists the applications on your
  computer, and reads their icon images, so you can pick one to block. To keep
  the picker fast, those extracted icon images (or a marker when an app has no
  icon) are cached locally in `%LOCALAPPDATA%\FocusBlock\IconCache` as `.b64` /
  `.b64.miss` files. Nothing is sent anywhere.

What is not recorded: page contents, the addresses of pages you visit, search
terms, keystrokes, screenshots, or activity on any site you did not block. The
extension has no permission to read the pages you visit and no code that would.

## Where it lives

**When FocusBlock runs in Chrome only**, everything above stays in the browser's
own storage, inside your Chrome profile.

**When the desktop app is installed**, the extension and the desktop program
sync your blocklist and allowlist on the same computer. For active sessions, the
desktop background service pushes snapshots of desktop-started sessions (mode,
remaining time, and lists) to the extension so blocked sites stay blocked in
Chrome too; sessions started in the extension stay in the extension's background
worker. Schedules are per-surface and do not sync between the extension and
desktop app. Lists, presets, blocked apps, schedules, settings, and desktop
session records are kept in one SQLite database on the machine:

```
%ProgramData%\FocusBlock\data.db
```

That database stores tables for `blocklist_domains`, `whitelist_domains`,
`domain_tombstones`, `presets`, `sessions`, `app_block_targets`, `settings`, and
`schedules`. In Chrome, `chrome.storage.local` stores `blocklist`, `whitelist`,
`temporary_allowlist`, `schedules`, `active_session`, `history`,
`schedule_suppressed_until`, `active_challenge`, `stop_pass`,
`pending_temp_allow`, `mirror_unverified_since`, `pending_sync_actions`,
`sync_error`, and `settings`.

That file is machine-wide rather than per-user, because the background service
runs as the Windows system account and has to read it while nobody is signed in
to the desktop app.

The transfer between the two is inside your computer. It does not pass through
any network, and no outside party is involved.

## Who can read it

The database is created in a folder whose permissions the installer sets at
install time, so it is readable by the Windows system account and by
administrator accounts only.

On a shared computer this has one consequence worth stating plainly: **another
administrator account on that computer can read your focus history**, including
the sites a session held you away from. If you would not want a second
administrator on the machine to see that, install FocusBlock on a machine you
control.

Data held inside your Chrome profile is readable by any program running as your
Windows user, which is how browser storage works for every extension.

## What leaves your computer

Nothing. FocusBlock sends no data off the machine: there is no analytics, no
crash reporting, no advertising, no usage counting, no update check, and no
account or licence server. The app's fonts are shipped inside it, so it makes no
request to a font service either.

Because nothing leaves your computer:

- **Nothing is sold or shared**, because there is nothing to sell or share and no
  third party in the picture.
- **Nothing is used to work out your creditworthiness**, or for lending, or for
  anything other than blocking the sites and apps you chose.

## Retention and deletion

Everything is kept until you delete it. There is no expiry you cannot see.

- **Session history, either surface:** the History screen clears it. The desktop
  app's History screen clears the machine-wide database; the extension's History
  screen clears the browser copy.
- **Lists:** remove a blocklist or allowlist entry and it is removed from both
  surfaces the next time they sync.
- **Schedules:** schedules are per-surface and do not sync; deleting a schedule
  removes it only on the surface where you deleted it.
- **Uninstalling the desktop app** stops and removes the background service,
  deletes `data.db`, and removes the machine-wide `%ProgramData%\FocusBlock`
  folder and the Chrome bridge registration on a true uninstall (upgrades
  preserve `data.db`). It needs administrator rights, which the installer
  already asks for. The per-user icon cache at
  `%LOCALAPPDATA%\FocusBlock\IconCache` is not removed by the machine-wide
  uninstaller and can be deleted manually.
- **Uninstalling the extension** removes everything in the browser. It does not
  touch the machine-wide database, because that belongs to the desktop app.
- **Deleting it by hand:** remove `%ProgramData%\FocusBlock\data.db` after
  uninstalling, or after stopping the FocusBlockService service, if you want the
  file gone immediately. The policy says where it is so that this is possible
  without a support request.

## Permissions, and what each one is for

The extension asks for four permissions and one host permission, and each has
exactly one job:

- **Block sites** (`declarativeNetRequest`, host access to all sites): installs
  the network rules that send the sites you blocked to a reminder page while a
  session runs, and removes them when it ends. Host access to all sites is needed
  because you may block any site you choose. The permission is used to redirect
  those requests and for nothing else; the extension does not read page content
  and does not inject scripts.
- **Storage**: keeps your lists, schedules and history in the browser.
- **Alarms**: ends sessions and starts and stops scheduled windows on time,
  including after the browser restarts.
- **Native messaging**: talks to the desktop program on the same computer, so a
  session started in one surface applies in both. It connects to a program
  installed on this machine; it does not open a connection to the internet.

The desktop app needs administrator rights for its installer because it installs
the background service, which is what closes blocked applications and keeps a
session running after the app window is closed. The stop-challenge and session
lock are enforced there, not by the window you look at.

## Changes

When this policy changes materially, the date at the top changes and the change
is described in the release notes of the version that made it.

## Contact

Questions about this policy, or a request about your data: open an issue at
[github.com/ArhamBafna/focus-block/issues](https://github.com/ArhamBafna/focus-block/issues).
