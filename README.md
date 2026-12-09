# FOCUS LOCK

A local-first Chrome productivity extension for Windows 11. It provides per-website daily time budgets and a separate Windows Chrome policy helper for disabling Incognito Mode.

## Current scope (MVP)

- Manifest V3 Chrome extension; no backend or account required.
- User-managed website list with daily limits.
- Counts time only while a matching tab is active and the Chrome window is focused.
- Stores settings and usage locally with `chrome.storage.local`.
- Replaces a limited website with an extension-owned blocked page once its daily budget is exhausted.
- Separate PowerShell policy helper to inspect/apply/restore Chrome's `IncognitoModeAvailability` policy.

## Important Incognito policy behavior

The extension itself cannot reliably disable Incognito Mode. The Windows helper uses the official Chrome policy:

- `1`: Incognito disabled
- `0`: Incognito available
- `2`: Incognito forced

The helper defaults to **current Windows user (HKCU)**. It checks for an existing value and refuses to overwrite it unless explicitly instructed. It writes a backup file before applying a policy. Run PowerShell as Administrator only when choosing machine-wide mode.

Policy changes may require a full Chrome restart. Already-open Incognito windows are not guaranteed to close automatically. Verify the effective setting at `chrome://policy`.

## Install the extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Select **Load unpacked**.
4. Choose this repository directory (the one containing `manifest.json`).
5. Pin **FOCUS LOCK** from the Extensions menu.

## Configure limits

Open the extension popup, add a hostname such as `www.youtube.com`, and set a daily limit in minutes. Add separate entries for other hostnames (for example, `youtube.com` and `www.youtube.com`) as needed.

## Incognito policy helper

Inspect current-user policy:

```powershell
.\windows\incognito-policy.ps1 -Action Status
```

Apply for the current Windows user:

```powershell
.\windows\incognito-policy.ps1 -Action Apply -Scope CurrentUser
```

Apply machine-wide (PowerShell must be elevated):

```powershell
.\windows\incognito-policy.ps1 -Action Apply -Scope Machine
```

Restore the value captured by the helper:

```powershell
.\windows\incognito-policy.ps1 -Action Restore -Scope CurrentUser
```

The helper's backup is stored under the user's local application data folder. If policy was already configured by an organization or administrator, do not override it without authorization.

## Tracking notes

- Time is counted only when the matching tab is active and its browser window is focused.
- Switching to another tab/window pauses the previous site's counter.
- Daily usage uses the browser machine's local calendar date.
- Usage persists across browser restarts.
- This is a self-discipline aid, not tamper-proof parental-control software. A user with control of the browser profile or Windows account can remove/disable it.

## Project structure

```text
manifest.json
src/
  background.js
  popup.html
  popup.css
  popup.js
  blocked.html
  blocked.css
windows/
  incognito-policy.ps1
icons/
  icon16.svg
  icon48.svg
  icon128.svg
```

## Permissions

- `tabs`, `storage`, and `alarms` are used for tracking, persistence, and scheduled day-boundary refresh.
- No browsing history is uploaded. No remote server is contacted.
