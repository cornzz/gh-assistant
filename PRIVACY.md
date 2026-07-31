# Privacy Policy — GitHub Assistant

_Last updated: 31 July 2026_

GitHub Assistant is a browser extension that shows you your GitHub pull requests
and issues in a popup. It has no backend: there is no server operated by the
developer, and no account to create. Everything the extension does happens in
your browser, and the only service it talks to is GitHub itself.

**Nothing is collected by the developer.** No analytics, no telemetry, no crash
reporting, no advertising or tracking libraries, no third-party services of any
kind. The developer never receives your data — not your token, not your
repositories, not usage statistics.

## What the extension stores, and where

All of it is stored by your browser, on your device, using the standard extension
storage APIs.

**Local to this device** (`chrome.storage.local`, cleared when you uninstall the
extension):

- **Your GitHub personal access token**, which you create on GitHub and paste in
  during setup. It is needed to call the GitHub API as you.
- **A cache of your dashboard** — the pull requests and issues most recently
  fetched for you (titles, numbers, repository names, authors, assignees, comment
  counts, CI status, and one-line previews of comments that @-mention you), so the
  popup can open instantly instead of showing a spinner.
- **"Last seen" state** — a small snapshot per item, used to work out what changed
  since you last looked at it.
- **Which @-mentions you have marked as read.**
- **Your preferences** — active tab, repository filter, the "unread only" toggle,
  and the background refresh interval.

**Synced across your browsers** (`chrome.storage.sync`):

- **Your pinned pull requests and issues** — a short list of repository owner,
  repository name, item number, title and URL, so your pins follow you to your
  other machines. This is synced by your browser through your Google or Mozilla
  account, using the sync feature you have already enabled in the browser. It
  does not pass through any server belonging to the developer.

## What leaves your device

Only requests to GitHub, made on your behalf:

- **`https://api.github.com`** — the extension queries GitHub's GraphQL and REST
  APIs for your pull requests, issues and notifications, and performs the actions
  you trigger from a row's context menu (convert to draft / mark ready for review,
  cancel or re-run a pipeline, mark a notification thread read). Your personal
  access token is sent in the `Authorization` header of these requests, because
  that is how GitHub authenticates you. It is sent to GitHub and to nowhere else.
- **`https://github.com`** — when you click an item, the extension navigates a tab
  to that page on github.com.

What happens with your data once it reaches GitHub is governed by
[GitHub's Privacy Statement](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement).

## What the extension reads but does not keep

- **The address of your active tab**, read when you open the popup, so it can tell
  whether you are looking at a pull request or an issue and offer to pin it. It is
  not stored and not transmitted.
- **The content of a github.com page you opened from the popup.** The "load all
  comments and jump" feature runs a small script in that one tab: it expands the
  thread and scrolls to your last comment, or to where you were @-mentioned. It
  reads the page only to find that spot. Nothing is stored, and nothing is sent
  anywhere.

The extension never reads or modifies pages on any site other than github.com,
and never touches a tab you did not act on.

## Your control over the data

- **Sign out** (in the ⋯ menu) deletes the stored token and the cached dashboard.
- **Uninstalling** the extension removes everything it stored on the device.
- **Unpinning** an item removes it from synced storage.
- **Revoke the token** at any time in your
  [GitHub token settings](https://github.com/settings/tokens) — that immediately
  ends the extension's access to your account, regardless of what is on your
  device.

There is nothing for the developer to delete on request, because the developer
holds nothing.

## Children

The extension is a developer tool and is not directed at children.

## Changes to this policy

Any change will be published in this file, with the date above updated. The file
history is public in
[the repository](https://github.com/cornzz/gh-assistant/commits/main/PRIVACY.md).

## Contact

Questions about this policy: open an issue at
<https://github.com/cornzz/gh-assistant/issues>.
