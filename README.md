# FOCUS LOCK

A local-first Chrome productivity extension for Windows 11. It provides per-website daily time budgets and a separate Windows Chrome policy helper for disabling Incognito Mode.

## Current scope (MVP)

- Manifest V3 Chrome extension; no backend or account required.
- User-managed website list with daily limits.
- Counts time only while a matching tab is active and its Chrome window is focused.
- Stores settings, usage, and the active timing checkpoint locally with `chrome.storage.local`.
- Replaces a limited website with an extension-owned blocked page once its daily budget is exhausted.
- Separate PowerShell policy helper to inspect/apply/restore Chrome's `IncognitoModeAvailability` policy.

## Incognito policy behavior

The extension itself cannot reliably disable Incognito Mode. The Windows helper uses the official Chrome policy:

- `1`: Incognito disabled
- `0`: Incognito available
- `2`: Incognito forced

The helper defaults to **current Windows user (HKCU)** for status/apply/restore commands. It creates separate backups for CurrentUser and Machine scopes. Before applying, it checks both registry scopes and refuses to proceed if the other scope already defines this policy. Existing target-scope values are not overwritten unless `-Force` is explicitly supplied.

Restore checks that the current value is still the value FOCUS LOCK applied. If another user/admin changed it, restore stops unless `-Force` is explicitly supplied. Machine scope requires an elevated PowerShell session.

Policy changes may require a full Chrome restart. Already-open Incognito windows are not guaranteed to close automatically. Verify the effective setting at `chrome://policy`; do not treat a registry write alone as proof that Chrome applied the policy.

## Install the extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Select **Load unpacked**.
4. Choose this repository directory (the one containing `manifest.json`).
5. Pin **FOCUS LOCK** from the Extensions menu.

## Configure limits

Open the extension popup, add a hostname such as `www.youtube.com`, and set a daily limit in minutes. Add separate entries for other hostnames (for example, `youtube.com` and `www.youtube.com`) as needed.

## Incognito policy helper

Inspect current-user and machine policy values:

```powershell
.\windows\incognito-policy.ps1 -Action Status -Scope CurrentUser
.\windows\incognito-policy.ps1 -Action Status -Scope Machine
```

Applying a policy is a separate, deliberate step. Do not run Apply until the intended scope has been selected and existing policy ownership is understood.

Current-user apply (no administrator session normally required):

```powershell
.\windows\incognito-policy.ps1 -Action Apply -Scope CurrentUser
```

Machine-wide apply (PowerShell must be elevated):

```powershell
.\windows\incognito-policy.ps1 -Action Apply -Scope Machine
```

Restore the saved CurrentUser value:

```powershell
.\windows\incognito-policy.ps1 -Action Restore -Scope CurrentUser
```

## Tracking behavior and limits

- The active session (tab, window, hostname, focus state, and checkpoint timestamp) is persisted locally.
- Tab switches, navigation, and window focus changes first account elapsed time to the previous active session, then begin the next session.
- A checkpoint alarm runs at Chrome's 30-second minimum interval. A delayed checkpoint is capped at 90 seconds to avoid crediting an unbounded browser sleep/offline gap; very long sleep or scheduling delays can therefore undercount.
- A checkpoint spanning local midnight counts only the portion after midnight toward the new day.
- Browser startup begins a fresh active checkpoint and preserves previously saved daily usage; time while Chrome was closed is not counted.
- Usage is stored per hostname and resets according to the browser machine's local calendar date.
- This is a self-discipline aid, not tamper-proof parental-control software. A user with control of the browser profile or Windows account can remove/disable it.

## Project structure

```text
manifest.json
src/
  background.js
  popup.html
  popup.css
  blocked.html
  blocked.css
  blocked.js
windows/
  incognito-policy.ps1
icons/
  icon16.svg
  icon48.svg
  icon128.svg
```

## Permissions

- `tabs`, `storage`, and `alarms` are used for active-tab tracking, persistence, and scheduled checkpoints.
- No browsing history is uploaded. No remote server is contacted.
