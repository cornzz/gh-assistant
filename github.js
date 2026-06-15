// Authenticated GitHub GraphQL calls. Runs from the popup (an extension page),
// which bypasses CORS for hosts in host_permissions — do NOT call this from an
// injected content script.
import { getToken } from "./auth.js";

const api = globalThis.browser ?? globalThis.chrome;
const ENDPOINT = "https://api.github.com/graphql";
const CACHE_KEY = "dashboardCache";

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

// Fields pulled for every PR in every category.
const PR_FIELDS = `
  issueCount
  nodes {
    ... on PullRequest {
      title
      number
      url
      isDraft
      updatedAt
      repository { nameWithOwner }
      author { login avatarUrl }
      reviewDecision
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
    }
  }
`;

// One round trip for all four categories + the logged-in user.
const DASHBOARD_QUERY = `
  query {
    viewer { login }
    reviewRequested: search(query: "is:open is:pr review-requested:@me", type: ISSUE, first: 30) { ${PR_FIELDS} }
    assigned:        search(query: "is:open is:pr assignee:@me",         type: ISSUE, first: 30) { ${PR_FIELDS} }
    created:         search(query: "is:open is:pr author:@me",           type: ISSUE, first: 30) { ${PR_FIELDS} }
    mentioned:       search(query: "is:open is:pr mentions:@me",         type: ISSUE, first: 30) { ${PR_FIELDS} }
  }
`;

export async function fetchDashboard() {
  const data = await gh(DASHBOARD_QUERY);
  const viewer = data.viewer.login;

  // Stamp each review-requested PR with when the review was actually requested
  // of the current user, so the popup can show a "how long ago" badge.
  for (const pr of (data.reviewRequested.nodes ?? []).filter(Boolean)) {
    pr.requestedAt = reviewRequestedAt(pr, viewer);
  }

  const result = {
    login: viewer,
    categories: [
      { key: "reviewRequested", label: "Review requested", data: data.reviewRequested },
      { key: "assigned",        label: "Assigned to me",    data: data.assigned },
      { key: "created",         label: "Created by me",     data: data.created },
      { key: "mentioned",       label: "Mentioned",         data: data.mentioned },
    ],
  };
  await writeDashboardCache(result);
  return result;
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

// --- dashboard cache (stale-while-revalidate) ---
// Stored in storage.local so the popup can paint instantly on open, then
// refresh in the background.

export async function readDashboardCache() {
  const { [CACHE_KEY]: cached } = await api.storage.local.get(CACHE_KEY);
  return cached ?? null; // { ts, login, categories }
}

async function writeDashboardCache(result) {
  await api.storage.local.set({ [CACHE_KEY]: { ...result, ts: Date.now() } });
}

export async function clearDashboardCache() {
  await api.storage.local.remove(CACHE_KEY);
}
