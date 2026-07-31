# GitHub Assistant

A tiny Firefox/Chrome extension that puts your GitHub workday in one popup: the
PRs and issues you need to review, are assigned, created, or are mentioned in —
plus quick actions and a one-click "load all comments and jump to my last one"
on any PR. No backend; it talks to the GitHub API with a personal access token.

<p align="center">
  <img src="images/screenshot_1.png" width="30%" alt="Pull requests view with the repository menu and a row's right-click actions open" />
  <img src="images/screenshot_2.png" width="30%" alt="Issues view listing issues assigned to you and issues you created" />
</p>

Disclaimer: this is a vibe-code project, not a polished product. It works for me and I hope it works for you, but
there are no guarantees. Use at your own risk.

## Features

**Dashboard**
- One GraphQL query builds a dashboard of PRs (review-requested / created-or-assigned / mentioned) and issues (assigned / mentioned / created).
- Top-bar tabs switch between Pull requests and Issues (the active tab is remembered).
- Opens instantly from a local cache, then revalidates in the background (stale-while-revalidate).
- Plain-click a row to open it in the current tab; ⌘/Ctrl/middle-click opens it in a new tab.
- The PR/issue currently open in the active browser tab is highlighted in the list.

**Background sync & notifications**
- A background alarm re-fetches the dashboard on a chosen interval and lights a blue dot on the toolbar icon when something changed (a new/updated PR or issue, or an unread mention).
- A slider in the ⋯ menu sets that refresh interval (1m / 5m / 15m / 30m / 1h).
- The bell dropdown lists your most recent @-mentions (4 at a time, with "Load more"), each with a one-line preview, an unread dot on the button and on unread rows; clicking a mention opens the item and scrolls straight to where you were mentioned and marks it read, or click the dot to mark it read without opening.
- "Mark all read" in the bell heading clears every unread mention — including threads the list has no row for, which is what un-sticks a bell dot that won't go away.

**Staying on top of changes**
- A blue dot marks any PR/issue updated since you last opened it, and the row spells out *what* changed — new comments, assigned/unassigned, CI flipped, a review came in, new commits, draft↔ready (in the meta line and the dot's tooltip); click the dot to dismiss it without opening the item.
- Your own work never lights a dot: each item's recent timeline is attributed, so your comments, pushes and state changes are ignored and only someone *else's* change counts as unread.
- An "Unread only" toggle filters the list down to just those changed items, and "Mark all read" clears every dot on the tab at once.

**Per-row info & actions**
- Each PR row shows its CI/checks status (passing / failing / running) linking to the checks page, and a deployment link when one is found.
- A "code changes" button opens the PR's Files-changed diff, and a "jump" button opens the item, loads every comment, and scrolls to your last comment.
- Review-requested PRs show a color-coded "how long ago" age badge.
- Right-click a row to pin/unpin it, mark a PR ready / convert to draft, or cancel / re-run its pipeline.

**Pins, filtering & search**
- Pin any PR or issue (top-bar button for the open tab, or right-click a row) into a "📌 Pinned" section that syncs across machines.
- Filter the dashboard by repository, or press ⌘/Ctrl+F for a search bar that filters rows by title, repo, number, or author.

## Setup

On first run, paste a GitHub [personal access token](https://github.com/settings/tokens/new?scopes=repo,read:user,notifications)
(the popup links to a pre-scoped creation page). Recommended scopes: `repo`,
`read:user`, and `notifications` (for the mentions/unread features).

The token and everything else the extension stores stay in your browser — there's
no backend and nothing is collected. See [PRIVACY.md](PRIVACY.md).

## Load it in Firefox (temporary)

1. Go to `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on…**
3. Select the `manifest.json` file in this folder.

The button appears in the toolbar. Temporary add-ons are removed when Firefox
restarts — reload the same way next time.

## Load it in Chrome (unpacked)

1. Go to `chrome://extensions`
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked** and select this whole folder (not a single file).

Pin the icon from the puzzle-piece menu if you want it always visible. Unpacked
extensions persist across restarts but show a "Developer mode extensions"
warning on startup — that's normal.

Chrome prints two harmless warnings when loading: one about the
`background.scripts` key and one about `browser_specific_settings`. Both exist
so the same folder also works in Firefox; Chrome ignores them and uses
`background.service_worker` instead.

> Same folder works in both browsers — Firefox uses `background.scripts`, Chrome
> uses `background.service_worker`, both as ES modules, and the code uses the
> `chrome.*` API namespace (supported by both).

## Make it permanent (optional)

Temporary loading is fine for personal use. To install it persistently you'd
need to package and sign it via [AMO](https://addons.mozilla.org/developers/)
(`web-ext sign`), since Firefox release builds require signed extensions.
