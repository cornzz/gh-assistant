# GitHub Assistant — Feature Roadmap

> Living doc. Built from a brainstorm pass; reorder as priorities shift.

## Done / in progress

- ✅ **Open & jump to my last comment** — per-row button on every PR/issue (and pinned) row: opens the item (current tab, or ⌘/Ctrl → new tab), waits for load, loads all paginated comments, then scrolls to and highlights the viewer's last comment (conversation or review). Background does navigate → wait-for-complete → inject. Page `user-login` meta, falling back to the token's login.
- ✅ **Background sync + change dot** — an `alarms`-driven background poll (`background.js`) re-fetches the whole dashboard on the user's chosen interval, which also warms the popup cache. It lights a blue dot on the toolbar icon when *something changed*: a new/updated PR or issue since you last looked (vs the `seen.js` baseline), or an unread mention. Popup pushes an instant update (`setDot` message) after any fetch or dot dismissal.
- ✅ **Configurable refresh interval** — slider in the ⋯ menu (1m / 5m / 15m / 30m / 1h, `settings.js`, default 5m). The background re-arms its alarm via `storage.onChanged`. Replaces the old fixed 1-min "reload on open if stale": the popup now just paints the cache on open and only re-fetches when the interval has elapsed or on a manual refresh.
- ✅ **PAT sign-in** — paste a token, stored in `chrome.storage.local`; single swap-in point for OAuth later (`auth.js`).
- ✅ **PR dashboard** — one GraphQL query, three categories: Review requested / Created or assigned to me / Mentioned. ("Created by me" and "Assigned to me" are fetched separately then merged + deduped, since GitHub doesn't auto-assign PR authors so neither subsumes the other.) Rows show repo, #, author, draft badge, review decision.
- ✅ **Instant popup (cache)** — stale-while-revalidate: paint last result from `storage.local`, refresh in background.
- ✅ **Open in current tab** — plain click opens in the active tab; ⌘/Ctrl/middle-click → new tab.
- ✅ **Review-age badge** — "how long ago a review was requested", color shifts older → redder (fresh <1d, ok <3d, warn <7d, stale ≥7d).
- ✅ **Repo filter** — client-side `<select>` populated from repos in results, persisted across opens. Upgrade path: server-side `repo:` search qualifier.
- ✅ **Mentions panel** — the bell dropdown lists your most recent @-mentions, **4 at a time with "Load more"**. The list comes from the GraphQL **search** `mentions:@me sort:updated-desc` (reliable — unlike the notifications inbox it isn't pruned and a mention isn't overwritten by later thread activity), paged via the search cursor. Unread state is cross-referenced from REST `/notifications` (unread threads with `reason: mention`/`team_mention`): matching rows get an unread dot and the bell button shows a dot when any mention is unread. Each row shows a one-line preview (latest comment, else the body — fetched in the same search query). Clicking a mention opens the item and scrolls straight to where you're @-mentioned (loading all comments first, via the background inject), and marks the thread read; clicking the unread dot marks it read without opening. Best-effort: missing scopes degrade (no unread dots / inline error), never blank the dashboard. (Was REST `/notifications`-only, which surfaced almost nothing because GitHub overwrites a thread's mention reason.)
- ✅ **Quick-filter / search** — ⌘/Ctrl+F in the popup reveals a search bar that filters PR/issue (and pinned) rows by title, repo, #number and author; Esc closes it. The bar is hidden otherwise. (Candidate C.)
- ✅ **Dismiss an unread change** — the "updated since last looked" blue dot is now a button: click it to mark the item seen (and clear the dot) without opening it. Clears from the toolbar icon dot too.
- ✅ **"Unread only" filter** — a pill toggle on the tabs row shows only PRs/issues (and pinned rows) with an unread-change blue dot; empty categories are dropped and a "Nothing unread here." hint shows when everything's read. Persisted in `storage.local`.
- ✅ **Right-click → pin/unpin** — the row context menu now offers Pin/Unpin on every PR *and issue* row (identity from the item URL), and Unpin on pinned rows; PR rows keep their draft/pipeline actions. Pin writes go to `storage.sync`, so the re-render rides `storage.onChanged` (no refetch).
- ✅ **Draft toggle consistency** — converting a PR to/from draft now patches every in-memory instance (all category rows + the pinned row + cache) optimistically, instead of waiting on GitHub's lagging search index (which left non-pinned copies showing the old state).
- ✅ **PRs / Issues tabs** — top-bar tabs switch the dashboard between PRs (4 categories) and Issues (assigned/created/mentioned; review-requested is PR-only). Active tab persisted.
- ✅ **Pin PRs & issues** — top-bar pin button toggles the PR/issue open in the active browser tab; "📌 Pinned" section per tab with inline unpin. Stored in `storage.sync` ({type,owner,repo,number,title,url,pinnedAt}), live via `storage.onChanged`. Upgrade path: hydrate live state via batched `nodes(ids:)`.

## Constraints (every idea must respect these)

- Extension only. **No backend, no OAuth client secret.** Auth = PAT (Bearer) against GitHub REST + GraphQL, or DOM injection on github.com.
- State in `chrome.storage`. **`sync` is ~100KB total / 8KB per item** — sync only tiny identifier lists/settings; keep fat data in `local`.
- Must work in **Firefox and Chrome** (use the `browser ?? chrome` shim, promise forms).
- MV3 service worker dies after ~30s idle — periodic work needs **`chrome.alarms`**, not `setInterval`.
- Recommended PAT scopes: `repo`, `read:org`, `notifications`.

## Candidate features (impact-to-effort order)

| # | Feature | Effort | Wow | Needs |
|---|---------|--------|-----|-------|
| A | ✅ **Pin PRs & issues** (user-requested) | M | med | `storage` (design below) |
| O | ✅ **Blue dot on the toolbar icon** when there's a new unread notification | S | med | `chrome.action.setBadgeText`/`setBadgeBackgroundColor` + `alarms` to poll `/notifications` in the background |
| P | ✅ **Highlight the currently open PR/issue** in the dropdown | S | med | parse the active tab URL (`parseGithubItem`), match rows, add `.current`. Jump button also skips navigation when the item is already open in the active tab |
| Q | ✅ **Action/CI status + deployment link on PR rows** (building / failed / succeeded; click through to the deployment) | M | high | GraphQL `commits(last:1){ commit{ statusCheckRollup{state} deployments(last:1){nodes{environment latestStatus{environmentUrl}}} } }`, normalized to `pr.checks`/`pr.deployment` in `fetchDashboard`. Clickable CI icon (green check / red cross / amber dot → PR `/checks` page) + external-link deployment icon button in the row. Deployment falls back to a deploy/preview status-check context's target URL (Vercel/Netlify/etc. don't use the Deployments API). PR-only |
| B | ✅ **Notification triage inbox** | M | high | REST `/notifications`, `notifications` scope |
| R | ✅ **"Open code changes" button on PR rows** — per-row icon button opening the PR's "Files changed" diff (`${pr.url}/files`); current tab, ⌘/Ctrl → new tab, like the jump button. PR-only. Small GitHub "changes" icon (Octicons `diff` / `file-diff`) | S | med | client-side only; sits next to the jump button in `renderPr` |
| C | ✅ **Quick-filter box** over the dashboard — ⌘/Ctrl+F reveals a search bar that filters rows by title/repo/#/author; Esc closes; hidden otherwise | S | med | client-side only |
| D | ✅ **CI / checks status badges** on rows — delivered as part of Q (clickable `statusCheckRollup` icon per PR row) | S–M | high | extra GraphQL fields (`statusCheckRollup`, `mergeable`) |
| E | ✅ **"What changed since I last looked"** badges — blue dot on PR/issue (and pinned) rows whose `updatedAt` is newer than the last time you opened them, **plus a plain-language note of what changed** (new comments, assigned/unassigned — phrased relative to you, CI flipped, review came in, new commits, draft↔ready) shown in the meta line and the dot tooltip. `seen.js` stores a per-item *fingerprint* (`{updatedAt, comments, assignees, isDraft, reviewDecision, checks, headSha}`) in `storage.local`, recorded when you acknowledge an item (open it or dismiss its dot) and diffed on each sync via `changeSummary`. Seeded on first run so the dashboard isn't all-new; comment count needs one extra GraphQL field (`comments{totalCount}`) | M | high | `{prId: fingerprint}` in `storage.local` |
| F | **One-click review actions** (approve / request changes) | M | high | GraphQL `addPullRequestReview`, `repo` scope |
| G | **Stale-PR / aging detector** | S | med | client-side from `updatedAt` |
| H | **Draft comment / review templates** | S–M | med | `storage.sync` (small text), inject into textarea |
| I | ✅ **Toolbar dot** (delivered as the change dot under "Background sync") — blue dot when a PR/issue changed since last looked or a mention is unread. A numeric count is the open upgrade path | S | med | `chrome.action.setBadgeText` + **`alarms`** |
| J | **Keyboard nav / command palette** — partial: ⌘/Ctrl+F search shipped (C); full row navigation still open | M | high | popup JS, optional `chrome.commands` |
| K | **Cross-repo search** (GraphQL `search`) | M | med | `repo` scope; debounce |
| L | **Jump through my unresolved threads** on a PR | M | med | `chrome.scripting` + `reviewThreads` |
| M | **Auto-load-all-comments on PR open** (toggle) | S | low | content script + `storage` bool |
| N | **"Ready to merge" filter** | S | med | depends on D + `reviewDecision` |

## Pin PRs & issues — design

**Storage split:**
- `chrome.storage.sync` → the pin list only, identifier-only so it cross-syncs and stays under quota:
  ```jsonc
  // key: "pins"
  [{ "type": "pr", "owner": "acme", "repo": "web", "number": 482, "nodeId": "PR_...", "title": "Fix auth", "pinnedAt": 1718409600000 }]
  ```
  ~120 bytes/pin → real ceiling is the **8KB-per-item limit (~60–80 pins)**, not the 100KB total (one key). Shard to `pins_0/1` only if needed.
- `chrome.storage.local` → cached hydrated live state (open/closed, CI, reviewDecision). Never sync volatile data.

**Hydration:** capture the GraphQL **node ID** at pin time; on popup open, one batched `nodes(ids: [...])` query for all pins (no N+1). Use `... on PullRequest` / `... on Issue` inline fragments so one query covers both.

**UX:** pin from (1) a dashboard row icon and (2) an injected button on `/pull/` & `/issues/` pages — both write the same `pins` key; `storage.onChanged` keeps the popup live. Render a **"Pinned" section at the top**, badge renderer branches on PR vs issue.

**Caveats:** sync conflict resolution is last-write-wins per key (acceptable for a hackathon); guard the 8KB write.

## Recommended next shortlist (best demo)

**D (CI status) → A (Pins) → B (Notifications) → C (filter).** One coherent story: "your whole GitHub workday in one popup." D is ~30 min and makes the dashboard look alive; A is the emotional hook + explicit ask; B proves it's a real daily driver; C keeps a packed dashboard usable. Together: buildable in a hackathon, shared plumbing, at most one new PAT scope (`notifications`), zero risky browser permissions. Add I (badge count) only if there's time — it drags in `alarms`.

## Traps (good-sounding, but fight the constraints)

- **Real-time push** (new comment → instant toast) → needs webhooks → server. You can only **poll** (`alarms` + `notifications`, ~1 min floor). Sell as "checks every minute."
- **Long-lived background loops** → MV3 kills the worker; use `chrome.alarms`.
- **OAuth login button** → needs client secret / redirect handler. Stick with PAT.
- **Syncing large data** → silently fails past 8KB/item. Sync only tiny lists.
- **DOM-scraping core data** (review state, CI, counts) → GitHub reskins break it. Use the API for *data*; reserve injection for *actions*.
- **N+1 GraphQL** per item → batch via `nodes(ids:)` / aliases.
