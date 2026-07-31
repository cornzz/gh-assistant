// Authenticated GitHub GraphQL calls. Runs from the popup (an extension page),
// which bypasses CORS for hosts in host_permissions — do NOT call this from an
// injected content script.
import { getToken } from "./auth.js";

const api = globalThis.browser ?? globalThis.chrome;
const ENDPOINT = "https://api.github.com/graphql";
const REST = "https://api.github.com";
const CACHE_KEY = "dashboardCacheV15"; // issues split; nodes carry change attribution — invalidate old cache
const READ_KEY = "readMentions"; // { [url]: updatedAtMs } — mentions marked read locally

export async function gh(query, variables = {}) {
  const token = await getToken();
  if (!token) throw new Error("NO_TOKEN");

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (res.status === 401) throw new Error("BAD_TOKEN");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

// Authenticated GitHub REST call (notifications live in REST, not GraphQL).
// `method` defaults to GET; non-GET calls (cancel/rerun pipeline) send no body.
async function ghRest(path, { method = "GET" } = {}) {
  const token = await getToken();
  if (!token) throw new Error("NO_TOKEN");

  const res = await fetch(`${REST}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (res.status === 401) throw new Error("BAD_TOKEN");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // No JSON body: 202/204 (cancel, rerun), 205 (mark notification read).
  if (res.status === 204 || res.status === 202 || res.status === 205) return null;
  return res.json();
}

// --- change attribution ---
// To avoid flagging your own work as "updated since you last looked", every item
// carries a window of its most recent *attributable* timeline events, from which
// we derive who last touched it (see attachActivity + seen.js changedAt).
//
// Timeline events come in three shapes: an `actor` (state changes), an `author`
// (comments, reviews) or a commit (pushes). The itemTypes enum value is derived
// from the type name — AssignedEvent → ASSIGNED_EVENT. Issue and PullRequest
// timelines accept different enums, hence two lists.
const ACTIVITY_WINDOW = 20; // events per item; attribution reaches back this far

const ISSUE_ACTOR_EVENTS = [
  "AssignedEvent", "UnassignedEvent", "LabeledEvent", "UnlabeledEvent",
  "ClosedEvent", "ReopenedEvent", "RenamedTitleEvent",
];
const PR_ACTOR_EVENTS = [
  ...ISSUE_ACTOR_EVENTS,
  "ReviewRequestedEvent", "ReviewDismissedEvent", "ReadyForReviewEvent",
  "ConvertToDraftEvent", "HeadRefForcePushedEvent", "MergedEvent",
];

const enumOf = (type) => type.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
const actorFragments = (types) =>
  types.map((t) => `... on ${t} { actor { login } createdAt }`).join("\n      ");

const ISSUE_ACTIVITY = `
  activity: timelineItems(last: ${ACTIVITY_WINDOW}, itemTypes: [ISSUE_COMMENT, ${ISSUE_ACTOR_EVENTS.map(enumOf).join(", ")}]) {
    nodes {
      ... on IssueComment { author { login } createdAt }
      ${actorFragments(ISSUE_ACTOR_EVENTS)}
    }
  }`;

const PR_ACTIVITY = `
  activity: timelineItems(last: ${ACTIVITY_WINDOW}, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_COMMIT, PULL_REQUEST_REVIEW, ${PR_ACTOR_EVENTS.map(enumOf).join(", ")}]) {
    nodes {
      ... on IssueComment      { author { login } createdAt }
      ... on PullRequestReview { author { login } createdAt }
      ... on PullRequestCommit { commit { committedDate author { user { login } } committer { user { login } } } }
      ${actorFragments(PR_ACTOR_EVENTS)}
    }
  }`;

// Fields pulled for every PR in every category.
const PR_FIELDS = `
  issueCount
  nodes {
    ... on PullRequest {
      id
      title
      number
      url
      isDraft
      createdAt
      updatedAt
      headRefName
      comments { totalCount }
      assignees(first: 10) { nodes { login } }
      repository { nameWithOwner }
      author { login avatarUrl }
      reviewDecision
      statusCommit: commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              state
              contexts(last: 50) {
                nodes {
                  ... on StatusContext { context targetUrl }
                }
              }
            }
          }
        }
      }
      deployCommits: commits(last: 20) {
        nodes {
          commit {
            deployments(last: 1) {
              nodes {
                environment
                latestStatus { environmentUrl state }
              }
            }
          }
        }
      }
      timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 20) {
        nodes {
          ... on ReviewRequestedEvent {
            createdAt
            requestedReviewer {
              ... on User { login }
              ... on Bot { login }
            }
          }
        }
      }
      ${PR_ACTIVITY}
    }
  }
`;

// Issues carry no draft/review-decision/review-request data, so they get a
// leaner field set.
const ISSUE_FIELDS = `
  issueCount
  nodes {
    ... on Issue {
      title
      number
      url
      createdAt
      updatedAt
      comments { totalCount }
      assignees(first: 10) { nodes { login } }
      repository { nameWithOwner }
      author { login avatarUrl }
      closedByPullRequestsReferences(first: 5, includeClosedPrs: true) {
        nodes { url number state isDraft }
      }
      ${ISSUE_ACTIVITY}
    }
  }
`;

// One round trip for every category + the logged-in user. Issues have no
// "review requested" category (that qualifier is PR-only on GitHub).
const DASHBOARD_QUERY = `
  query {
    viewer { login }
    prReviewRequested: search(query: "is:open is:pr review-requested:@me", type: ISSUE, first: 30) { ${PR_FIELDS} }
    prAssigned:        search(query: "is:open is:pr assignee:@me",         type: ISSUE, first: 30) { ${PR_FIELDS} }
    prCreated:         search(query: "is:open is:pr author:@me",           type: ISSUE, first: 30) { ${PR_FIELDS} }
    prMentioned:       search(query: "is:open is:pr mentions:@me",         type: ISSUE, first: 30) { ${PR_FIELDS} }
    issueAssigned:     search(query: "is:open is:issue assignee:@me",      type: ISSUE, first: 30) { ${ISSUE_FIELDS} }
    issueCreated:      search(query: "is:open is:issue author:@me",        type: ISSUE, first: 30) { ${ISSUE_FIELDS} }
    issueMentioned:    search(query: "is:open is:issue mentions:@me",      type: ISSUE, first: 30) { ${ISSUE_FIELDS} }
  }
`;

// REST lookup for a single PR/issue's title + canonical web URL, used when
// pinning the item open in the current browser tab. The /issues/ endpoint
// serves PRs too (a `pull_request` field marks them).
export async function fetchItemMeta(owner, repo, number) {
  const d = await ghRest(`/repos/${owner}/${repo}/issues/${number}`);
  return { title: d.title, url: d.html_url, isPr: !!d.pull_request };
}

// Live state (OPEN / CLOSED / MERGED / DRAFT) for pinned items, keyed by url.
// Pinned PRs/issues that are merged or closed never show up in the open-only
// dashboard query, so without this they'd always render with the "open" icon.
// One batched GraphQL round trip aliases each pin to its repository node.
export async function fetchPinStates(pins) {
  if (!pins.length) return {};
  const fields = pins
    .map(
      (p, i) => `
    p${i}: repository(owner: ${JSON.stringify(p.owner)}, name: ${JSON.stringify(p.repo)}) {
      issueOrPullRequest(number: ${Number(p.number)}) {
        __typename
        ... on PullRequest { url state isDraft }
        ... on Issue { url state }
      }
    }`
    )
    .join("");
  const data = await gh(`query {${fields}\n}`);
  const out = {};
  pins.forEach((p, i) => {
    const node = data[`p${i}`]?.issueOrPullRequest;
    if (node?.url) out[node.url] = { state: node.state, isDraft: !!node.isDraft };
  });
  return out;
}

// Merge several search results into one category, deduplicating by URL (a PR can
// match both author:@me and assignee:@me). issueCount is the deduped node count
// — a true cross-search total isn't knowable, but the fetched set covers it.
function mergeCategories(...cats) {
  const nodes = [];
  const seen = new Set();
  for (const cat of cats)
    for (const n of (cat?.nodes ?? []).filter(Boolean))
      if (n.url && !seen.has(n.url)) {
        seen.add(n.url);
        nodes.push(n);
      }
  return { issueCount: nodes.length, nodes };
}

// A search result minus everything already present in `others`, by URL. Keeps
// two sibling categories from listing the same item twice; issueCount follows the
// kept nodes so the heading matches what's rendered.
function exclude(cat, ...others) {
  const drop = new Set();
  for (const o of others) for (const n of (o?.nodes ?? []).filter(Boolean)) if (n.url) drop.add(n.url);
  const nodes = (cat?.nodes ?? []).filter(Boolean).filter((n) => !drop.has(n.url));
  return { issueCount: nodes.length, nodes };
}

export async function fetchDashboard() {
  // Run the dashboard query, the recent-mentions search and the unread-mentions
  // lookup concurrently. Both mention calls are best-effort: a missing scope or
  // search hiccup shouldn't blank the dashboard, so they degrade to empty.
  const [data, mentions, unreadMentions] = await Promise.all([
    gh(DASHBOARD_QUERY),
    fetchMentions().catch((e) => {
      if (e.message === "BAD_TOKEN") throw e;
      return { mentions: [], hasMore: false, cursor: null, error: e.message };
    }),
    fetchUnreadMentions().catch(() => []),
  ]);
  const viewer = data.viewer.login;

  // Stamp each review-requested PR with when the review was actually requested
  // of the current user, so the popup can show a "how long ago" badge.
  for (const pr of (data.prReviewRequested.nodes ?? []).filter(Boolean)) {
    pr.requestedAt = reviewRequestedAt(pr, viewer);
  }

  const result = {
    login: viewer,
    // The bell panel lists recent @-mentions (search); `unread` ({url,id}[]) flags
    // which are unread and drives the bell dot. cursor pages "load more".
    notifications: {
      mentions: mentions.mentions,
      hasMore: mentions.hasMore,
      cursor: mentions.cursor ?? null,
      unread: unreadMentions,
      unreadCount: unreadMentions.length,
      error: mentions.error ?? null,
    },
    // PRs: "created by me" and "assigned to me" overlap heavily (GitHub doesn't
    // auto-assign PR authors, so neither subsumes the other) — merge them into a
    // single deduplicated "mine" section.
    prs: [
      { key: "reviewRequested", label: "Review requested",        data: data.prReviewRequested },
      { key: "mine",            label: "Created or assigned to me", data: mergeCategories(data.prCreated, data.prAssigned) },
      { key: "mentioned",       label: "Mentioned",               data: data.prMentioned },
    ],
    // Issues, in descending claim on my attention: what I'm on the hook for,
    // then where someone's waiting on a reply, then my own filings last.
    // Self-assigned issues match both the assigned and created searches, so
    // "Created by me" drops anything already listed above it rather than
    // showing the row twice.
    issues: [
      { key: "assigned",  label: "Assigned to me", data: data.issueAssigned },
      { key: "mentioned", label: "Mentioned",      data: data.issueMentioned },
      { key: "created",   label: "Created by me",  data: exclude(data.issueCreated, data.issueAssigned) },
    ],
  };

  // Flatten CI status + latest deployment onto each PR so rendering is trivial
  // and the (deeply nested) raw shape isn't what we cache.
  for (const cat of result.prs)
    for (const pr of (cat.data.nodes ?? []).filter(Boolean)) attachCiAndDeploy(pr);

  // Flatten the comment count + assignee logins (PRs and issues) so the "what
  // changed" fingerprint can diff them without digging into the GraphQL shape.
  for (const it of dashboardItems(result)) {
    it.commentCount = it.comments?.totalCount ?? null;
    it.assigneeLogins = (it.assignees?.nodes ?? []).filter(Boolean).map((n) => n.login);
    it.linkedPr = pickLinkedPr(it);
    attachActivity(it, viewer);
  }

  await writeDashboardCache(result);
  return result;
}

// Reduce the fetched activity window (see *_ACTIVITY) to the two timestamps
// seen.js needs, then drop the raw events so they never reach the cache:
//   changedByOthersAt  newest change that wasn't the viewer's — the one worth
//                      flagging. null when every change we saw was the viewer's.
//   attributedFrom     set only when the window came back full, i.e. older
//                      changes may sit outside it and "all yours" isn't the whole
//                      story. null means attribution covers the item's history.
function attachActivity(item, viewer) {
  const nodes = (item.activity?.nodes ?? []).filter(Boolean);
  const events = nodes
    .map((n) => ({
      // A commit's author is the closest thing to a pusher that GraphQL exposes
      // here. Commits made with an email that isn't on a GitHub account come back
      // unattributed, and unattributed deliberately counts as "not me" — a
      // spurious dot is better than a swallowed one.
      login: n.commit
        ? n.commit.author?.user?.login ?? n.commit.committer?.user?.login ?? null
        : n.author?.login ?? n.actor?.login ?? null,
      at: n.commit ? n.commit.committedDate : n.createdAt,
    }))
    .filter((e) => e.at);

  // A full window means older events fell outside it. Otherwise we hold the
  // item's whole history, so count its creation as its author's doing too — an
  // issue you filed yourself is not news to you.
  const truncated = nodes.length >= ACTIVITY_WINDOW;
  if (!truncated && item.createdAt) events.push({ login: item.author?.login ?? null, at: item.createdAt });

  // ISO-8601 UTC strings from the API, so plain string compare orders them.
  const others = events.filter((e) => e.login !== viewer).map((e) => e.at);
  if (others.length) item.changedByOthersAt = others.reduce((a, b) => (a > b ? a : b));
  else if (events.length) item.changedByOthersAt = null; // all yours
  else item.changedByOthersAt = item.updatedAt ?? null; // nothing to attribute — flag any bump
  item.attributedFrom = truncated && events.length ? events.map((e) => e.at).reduce((a, b) => (a < b ? a : b)) : null;
  delete item.activity;
}

// The PR linked to an issue (one that would close it), as { url, state, isDraft }
// or null. Prefer a still-open PR over a merged/closed one when several exist.
function pickLinkedPr(issue) {
  const prs = (issue.closedByPullRequestsReferences?.nodes ?? []).filter(Boolean);
  if (!prs.length) return null;
  const open = prs.find((p) => p.state === "OPEN");
  const pr = open ?? prs[0];
  return { url: pr.url, number: pr.number, state: pr.state, isDraft: pr.isDraft };
}

// pr.checks = StatusState ("SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED")
// or null; pr.deployment = { url, environment } for the preview/deployed
// environment, or null.
function attachCiAndDeploy(pr) {
  const commit = pr.statusCommit?.nodes?.[0]?.commit;
  const rollup = commit?.statusCheckRollup;
  pr.checks = rollup?.state ?? null;
  pr.headSha = commit?.oid ?? null; // head commit, for cancel/rerun pipeline
  pr.deployment = findDeployment(pr, rollup);
  if (pr.deployment) pr.deployment.branch = pr.headRefName ?? null;
}

const DEPLOY_RE = /deploy|preview|vercel|netlify|render|surge|cloudflare|amplify|fly\.io|heroku/i;

// Find the PR's live deployment URL. GitHub pins a deployment to a specific
// commit, and preview/staging deploys often sit on an ancestor commit rather
// than the PR head (so head-only `deployments` comes back empty) — scan the
// recent commits newest-first for the first one with a live environment URL.
// Fallback: integrations that skip the Deployments API (Vercel, Netlify, …)
// post the URL in a status context's targetUrl instead.
function findDeployment(pr, rollup) {
  const commits = (pr.deployCommits?.nodes ?? []).map((n) => n?.commit).filter(Boolean);
  for (const commit of commits.reverse()) {
    const dep = (commit.deployments?.nodes ?? []).filter(Boolean).at(-1);
    const st = dep?.latestStatus;
    if (st?.environmentUrl && st.state !== "INACTIVE") {
      return { url: st.environmentUrl, environment: dep.environment ?? "" };
    }
  }

  const contexts = (rollup?.contexts?.nodes ?? []).filter((c) => c?.targetUrl);
  for (const c of contexts.reverse()) {
    if (DEPLOY_RE.test(c.context ?? "")) return { url: c.targetUrl, environment: c.context ?? "" };
  }
  return null;
}

// Notification threads that are @-mentions (direct or via a team). Used to mark
// which mentions are still unread; everything else (CI, subscribed, …) is noise.
const MENTION_REASONS = new Set(["mention", "team_mention"]);
export const MENTIONS_PAGE_SIZE = 4; // how many mentions per "load more" batch

// Whitespace-collapsed text capped to `max` chars — enough for the popup to
// find the @-mention and slice a one-line preview, without bloating the cache.
function previewText(text, max = 400) {
  return (text || "").replace(/\s+/g, " ").trim().slice(0, max);
}

// Recent issues/PRs that @-mention the viewer, newest activity first. This is
// the reliable source for "my last mentions" — unlike the notifications inbox,
// it isn't pruned and a mention isn't overwritten by later thread activity.
// `after` is a GraphQL cursor for "load more"; null fetches the first page.
// Each result carries `text` (latest comment, else the body) so the popup can
// show a one-line preview anchored at the @-mention.
export async function fetchMentions(after = null, first = MENTIONS_PAGE_SIZE, repo = null) {
  const fields = `
    title url updatedAt repository { nameWithOwner }
    bodyText
    comments(last: 1) { nodes { bodyText } }`;
  const query = `
    query($q: String!, $first: Int!, $after: String) {
      search(query: $q, type: ISSUE, first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on Issue        { ${fields} }
          ... on PullRequest  { ${fields} }
        }
      }
    }`;
  // Scope to a single repo server-side when asked — filtering the latest few
  // mentions client-side would leave almost nothing for the selected repo.
  const q = `${repo ? `repo:${repo} ` : ""}mentions:@me sort:updated-desc`;
  const data = await gh(query, { q, first, after });
  const s = data.search ?? {};
  return {
    mentions: (s.nodes ?? []).filter(Boolean).map((n) => ({
      title: n.title,
      url: n.url,
      updatedAt: n.updatedAt,
      repo: n.repository?.nameWithOwner ?? "",
      text: previewText(n.comments?.nodes?.[0]?.bodyText || n.bodyText),
    })),
    hasMore: s.pageInfo?.hasNextPage ?? false,
    cursor: s.pageInfo?.endCursor ?? null,
  };
}

// Mentions we marked read locally, as { [url]: updatedAtMs }. Persisted so a
// mark-read survives the next refetch even when GitHub's unread list lags or the
// PATCH was a no-op (missing `notifications` scope). The stored timestamp is the
// thread's `updated_at` at read time, so later activity (a strictly newer
// `updated_at`) re-surfaces the mention as unread.
async function getReadMentions() {
  const { [READ_KEY]: m } = await api.storage.local.get(READ_KEY);
  return m && typeof m === "object" ? m : {};
}

async function setReadMentions(map) {
  await api.storage.local.set({ [READ_KEY]: map });
}

// Issues/PRs with an *unread* @-mention notification, as { url, id, updatedAt }
// (id is the notification thread id, needed to mark it read). Used to flag which
// mentions are unread (per-row dot + bell dot). Mentions we marked read locally
// are filtered out unless the thread has since been updated.
export async function fetchUnreadMentions() {
  const threads = await ghRest("/notifications?per_page=50"); // default = unread only
  const mentionThreads = (threads ?? []).filter((t) => MENTION_REASONS.has(t.reason));
  const read = await getReadMentions();

  const unread = mentionThreads
    .filter((t) => {
      const readAt = read[notificationHtmlUrl(t)];
      return readAt == null || new Date(t.updated_at).getTime() > readAt;
    })
    .map((t) => ({ url: notificationHtmlUrl(t), id: t.id, updatedAt: t.updated_at }));

  // Forget read-markers GitHub no longer lists as unread (it agrees they're read
  // now) so the map can't grow unbounded; keep those still unread on GitHub so
  // suppression holds across refetches.
  const stillUnread = new Set(mentionThreads.map(notificationHtmlUrl));
  const pruned = {};
  for (const [url, ts] of Object.entries(read)) if (stillUnread.has(url)) pruned[url] = ts;
  await setReadMentions(pruned);

  return unread;
}

// Mark a notification thread read on GitHub. Needs the `notifications` scope.
async function markThreadRead(id) {
  await ghRest(`/notifications/threads/${id}`, { method: "PATCH" });
}

// Clear a mention's unread state: drop it from the cached unread list (so the
// popup reflects it immediately), record a local read-marker (so it survives the
// next refetch even if GitHub's unread list lags), and mark the thread read on
// GitHub (best-effort; no-op without the scope).
export async function clearMentionUnread(id, url) {
  const cache = await readDashboardCache();
  const list = cache?.notifications?.unread;
  let updatedAt = null;
  if (Array.isArray(list)) {
    updatedAt = list.find((u) => u.url === url)?.updatedAt ?? null;
    const next = list.filter((u) => u.url !== url);
    if (next.length !== list.length) {
      cache.notifications.unread = next;
      cache.notifications.unreadCount = next.length;
      await writeDashboardCache(cache);
    }
  }

  // Remember we read this so refetches keep it read until newer activity arrives.
  const read = await getReadMentions();
  read[url] = updatedAt ? new Date(updatedAt).getTime() : Date.now();
  await setReadMentions(read);

  if (id) {
    try {
      await markThreadRead(id);
    } catch {
      /* missing scope or transient — local read-marker stands */
    }
  }
}

// Clear the unread state of *every* mention at once — the same three steps as
// clearMentionUnread, batched so the cache and the read-marker map are each
// written once instead of racing per thread. Returns how many were cleared.
//
// This is also the escape hatch for a stuck bell dot. The dot counts unread
// mention threads, while the panel lists mentions from search: a thread whose
// item sits beyond the fetched page, or whose notification has no addressable
// subject URL to match one (some Discussion/team notifications), leaves a dot
// with no row to click. Driving the clear off the unread list reaches those.
export async function clearAllMentionsUnread() {
  const cache = await readDashboardCache();
  const list = cache?.notifications?.unread ?? [];
  if (!list.length) return 0;

  const read = await getReadMentions();
  for (const u of list) read[u.url] = u.updatedAt ? new Date(u.updatedAt).getTime() : Date.now();
  await setReadMentions(read);

  cache.notifications.unread = [];
  cache.notifications.unreadCount = 0;
  await writeDashboardCache(cache);

  // Best-effort on GitHub's side: without the `notifications` scope these are
  // no-ops, and the local read-markers above still hold across refetches.
  await Promise.allSettled(list.filter((u) => u.id).map((u) => markThreadRead(u.id)));
  return list.length;
}

// Flatten every PR/issue node in a dashboard payload into one list. Shared by
// the popup (seen badges) and the background sync (change detection).
export function dashboardItems(data) {
  const out = [];
  for (const cats of [data?.prs, data?.issues])
    for (const cat of cats ?? [])
      for (const n of (cat.data?.nodes ?? []).filter(Boolean)) out.push(n);
  return out;
}

// The REST subject.url is an API URL; turn it into a github.com web URL. Falls
// back to the repo page when the subject has no addressable URL (e.g. some
// Discussion / CI notifications).
function notificationHtmlUrl(t) {
  const apiUrl = t.subject?.url;
  const repoUrl = `https://github.com/${t.repository?.full_name ?? ""}`;
  if (!apiUrl) return repoUrl;
  return apiUrl
    .replace("https://api.github.com/repos/", "https://github.com/")
    .replace("/pulls/", "/pull/")
    .replace("/commits/", "/commit/");
}

// Most recent ReviewRequestedEvent addressed to the viewer (timelineItems come
// in chronological order, so the last match is newest). Falls back to the most
// recent request to anyone, then to the PR's updatedAt.
function reviewRequestedAt(pr, viewer) {
  const events = (pr.timelineItems?.nodes ?? []).filter((n) => n?.createdAt);
  const mine = events.filter((n) => n.requestedReviewer?.login === viewer);
  const pick = (mine.length ? mine : events).at(-1);
  return pick?.createdAt ?? pr.updatedAt ?? null;
}

// --- row actions (context menu) ---

// Toggle a PR between draft and ready-for-review. `id` is the PullRequest's
// GraphQL node id (from PR_FIELDS). Returns nothing; throws on failure.
export async function setPullRequestDraft(id, draft) {
  const mutation = draft
    ? `mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }`
    : `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }`;
  await gh(mutation, { id });
}

// GitHub Actions workflow runs are "in progress" in any of these statuses.
const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

// Workflow runs on the PR's head commit, newest first.
async function workflowRunsForSha(owner, repo, sha) {
  const d = await ghRest(`/repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=100`);
  return d?.workflow_runs ?? [];
}

// Cancel every in-progress workflow run on the PR's head commit. Returns the
// number of runs a cancel was issued for.
export async function cancelPipeline(owner, repo, sha) {
  const active = (await workflowRunsForSha(owner, repo, sha)).filter((r) => ACTIVE_RUN_STATUSES.has(r.status));
  for (const run of active) {
    await ghRest(`/repos/${owner}/${repo}/actions/runs/${run.id}/cancel`, { method: "POST" });
  }
  return active.length;
}

// Re-run the latest workflow run per workflow on the PR's head commit (runs come
// back newest-first, so the first seen per workflow_id is the latest). Returns
// the number of runs a re-run was issued for.
export async function rerunPipeline(owner, repo, sha) {
  const runs = await workflowRunsForSha(owner, repo, sha);
  const latestPerWorkflow = [];
  const seen = new Set();
  for (const run of runs) {
    if (seen.has(run.workflow_id)) continue;
    seen.add(run.workflow_id);
    latestPerWorkflow.push(run);
  }
  for (const run of latestPerWorkflow) {
    await ghRest(`/repos/${owner}/${repo}/actions/runs/${run.id}/rerun`, { method: "POST" });
  }
  return latestPerWorkflow.length;
}

// --- dashboard cache (stale-while-revalidate) ---
// Stored in storage.local so the popup can paint instantly on open, then
// refresh in the background.

export async function readDashboardCache() {
  const { [CACHE_KEY]: cached } = await api.storage.local.get(CACHE_KEY);
  return cached ?? null; // { ts, login, categories }
}

export async function writeDashboardCache(result) {
  await api.storage.local.set({ [CACHE_KEY]: { ...result, ts: Date.now() } });
}

export async function clearDashboardCache() {
  await api.storage.local.remove(CACHE_KEY);
}
