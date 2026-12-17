# Chrome Web Store submission for Focus Blocker

Everything needed to fill the Chrome Developer Dashboard in one sitting.
Package the upload zip, copy-paste the fields below, submit.

---

## 0. First-time setup (one time only)

1. **Register a developer account:** https://chrome.google.com/webstore/devconsole
   (sign in with the Google account that should own the listing).
2. **Pay the one-time registration fee:** $5.00 USD, prompted on first publish.
3. **Verify a contact email** when prompted (used by CWS for review contact).
4. **Host the privacy policy on the project's own domain.** The dashboard's
   privacy policy URL field must point at a page that resolves in a logged-out
   browser, so the listing cannot be submitted until that domain exists.
   - The policy text is `docs/privacy.md` in this repo: publish that file at
     `https://<domain>/privacy` when the domain is bought.
   - GitHub Pages is deliberately not used. Do not enter the URL in the
     dashboard until the page loads publicly; a placeholder that does not
     resolve is a rejection.

## 1. Package the upload

```powershell
cd apps/extension
npm run build
npm run package
```

Output: `apps/extension/releases/focus-blocker-v0.2.0.zip`. The manifest sits at the
zip root, and the archive holds runtime files only (popup, background, blocked page, icons, fonts).
Upload exactly this artifact.

## 2. Store listing

| Field | Value |
|-------|-------|
| **Name** | Focus Blocker: Block Distracting Sites |
| **Category** | Productivity |
| **Language** | English |

**Short description (132 chars max):**

> Block distracting websites on demand or on a schedule. Lockdown mode, stop challenges, session history. 100% on-device.

**Detailed description:**

> Focus Blocker helps you protect your attention. Pick the sites that pull you
> away, start a session, and they stay out of reach until you're done.
>
> HOW IT WORKS
> • Add sites to your blocklist: exact domains or simple wildcards.
> • Start a focus session for a set number of minutes.
> • Blocked sites redirect to a calm reminder page while the session runs.
> • End the session when your time is up, and everything unlocks.
>
> HIGHLIGHTS
> • Lockdown mode: block everything except the sites you allow.
> • Schedules: recurring blocking windows for your work hours, with per-weekday
>   control and optional end dates.
> • Temporary allows: grant yourself a short, expiring exception without
>   breaking the session.
> • Stop challenges: a countdown, a typing exercise, a memory puzzle, math, or
>   a reflection prompt before an early stop, so ending is a decision, not a
>   reflex.
> • Session history: see what you actually followed through on.
>
> PRIVATE BY DESIGN
> No account, no servers, and no analytics. Your lists, schedules, and history stay
> on your computer. With the desktop app installed, the extension shares your
> lists with it so desktop-started blocking works in both places over a channel
> local to your machine. Nothing is sent off your computer, and uninstalling
> the extension removes everything stored in Chrome.
>
> Focus Blocker is free and open source.

## 3. Single purpose

> Focus Blocker blocks the websites the user has chosen to block, during the
> focus sessions or scheduled windows the user has configured, by redirecting
> those sites until the session ends.

## 4. Permission justifications

**`declarativeNetRequest`**:
> This permission powers the core feature. When the user starts a focus
> session (or a scheduled window begins), the extension installs network-level
> rules that redirect requests to the user's own blocklisted sites to an
> extension-owned "site blocked" page. When the session ends, the rules are
> removed. Rules are derived exclusively from the user's own lists; the
> extension never observes or records network traffic.

**Host permissions (`<all_urls>`)**:
> The user can blocklist any site they choose, so blocking rules must be able
> to apply to arbitrary sites. The permission is used only to evaluate and
> redirect requests to blocklisted domains during an active session. The
> extension does not read page content, does not inject scripts into pages,
> and does not monitor browsing activity.

**`storage`**:
> Stores the user's blocklist, allowlist, schedules, session history, and
> settings locally on the device via chrome.storage.local. Nothing is synced
> or transmitted.

**`alarms`**:
> Wakes the extension's service worker to end focus sessions and activate or
> deactivate scheduled blocking windows at their configured times, including
> after the browser restarts.

**`nativeMessaging`**:
> The extension is one half of a two-part product. When the FocusBlock desktop
> app is installed on the same machine, the two sync the user's own block and
> allow lists, and a session started in the desktop app applies in both: the
> extension asks the local program for the current policy and reports list edits
> back to it. The channel is Chrome's native-messaging connection to a program
> installed on this computer. It is not a network connection, it sends no data
> off the machine, and it is unused when the desktop app is not installed.

**Web-accessible resources (`blocked/index.html`)**:
> The "site blocked" page that blocked requests are redirected to must be
> loadable from any page the user may block. It is a static page owned by the
> extension and contains no user data.

## 5. Privacy tab (dashboard)

| Field | Value |
|-------|-------|
| Privacy policy URL | `https://<domain>/privacy`. Fill in once the page resolves; see section 0 |
| Does the item handle personal/sensitive user data? | **Yes** |
| Data usage disclosures | **User activity** (session start and end times, how each session ended, and the site blocklist, allowlist, schedule, and temporary-allow entries the user configures in the extension). The extension does not collect personally identifiable information, health, financial, authentication, personal communications, location, web history, or website content, because it does not observe the pages the user visits. (Desktop app-block targets are handled only by the standalone Windows desktop app, not by the extension.) |
| Sold to third parties? | **No** |
| Used or transferred for purposes unrelated to the single purpose? | **No** |
| Used to determine creditworthiness or for lending? | **No** |
| Single purpose | See section 3 |

## 6. Version history entry (0.2.0)

> First public release.
>
> • Blocklist and allowlist with wildcard support
> • Timed focus sessions and lockdown mode
> • Recurring schedules with per-weekday control and end dates
> • Temporary time-boxed allows
> • Stop challenges (countdown, typing, pattern, math, reflection)
> • Session history
> • All data stored on-device; no accounts, no analytics

## 7. Distribution

- Visibility: **Public**.
- Regions: all.
- Pricing: free.

## 8. Submission checklist

- [ ] `npm run build && npm run package` in `apps/extension`. The zip must be fresh.
- [ ] Zip contains `manifest.json` at root (packaging script guarantees this)
- [ ] Version in manifest bumped for every resubmission
- [ ] Privacy policy URL loads in a logged-out browser on the project domain
- [ ] Policy text in `docs/privacy.md` matches the Privacy screen in the popup
- [ ] Store icons: 128×128 uploaded (from `apps/extension/icons/icon128.png`)
- [ ] Screenshots: 1280×800 PNGs uploaded (see `apps/extension/store-assets/`)
- [ ] Listing copy pasted, category Productivity
- [ ] Privacy tab: "Yes" to personal data handling, User activity disclosed, all three limited-use answers set, justifications pasted
- [ ] Submit for review; first review typically takes 1 to 3 business days

## 9. After submission

- Review feedback arrives by email and in the dashboard **Item status** panel.
- If rejected, the reviewer message names the policy section; fix, bump the
  version, repackage, resubmit.
- Rejections most commonly cite permission justifications. Keep section 4
  answers specific and copy them verbatim.
