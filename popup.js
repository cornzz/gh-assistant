import { getToken, setToken, clearToken } from "./auth.js";
import { fetchDashboard, readDashboardCache, clearDashboardCache } from "./github.js";

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let dashboard = null; // last rendered { login, categories }
let repoFilter = "";  // "" = all repositories

function show(view) {
  $("signin").hidden = view !== "signin";
  $("dashboard").hidden = view !== "dashboard";
}

async function render() {
  if (await getToken()) {
    show("dashboard");
    await loadDashboard();
  } else {
    show("signin");
  }
}

// ---- sign in ----
$("save-token").addEventListener("click", async () => {
  const token = $("token-input").value.trim();
  if (!token) return;
  await setToken(token);
  $("token-input").value = "";
  await render();
});

$("token-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("save-token").click();
});

// ---- dashboard ----
$("signout").addEventListener("click", async () => {
  repoFilter = "";
  await clearToken();
  await clearDashboardCache();
  await api.storage.local.remove("repoFilter");
  await render();
});

$("refresh").addEventListener("click", loadDashboard);

$("repo-filter").addEventListener("change", async (e) => {
  repoFilter = e.target.value;
  await api.storage.local.set({ repoFilter });
  applyFilter();
});

// ---- top-right menu (repo filter + sign out) ----
function setMenu(open) {
  $("menu-panel").hidden = !open;
  $("menu-btn").setAttribute("aria-expanded", String(open));
}

$("menu-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  setMenu($("menu-panel").hidden);
});

// Click anywhere outside the menu closes it.
document.addEventListener("click", (e) => {
  if (!$("menu-panel").hidden && !e.target.closest(".menu")) setMenu(false);
});

$("load-comments").addEventListener("click", async () => {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  // Fire-and-forget: the background script spins the toolbar icon and injects
  // the loader, so it keeps running even after this popup closes.
  api.runtime.sendMessage({ type: "loadAllComments", tabId: tab.id });
  window.close();
});

async function loadDashboard() {
  const lists = $("lists");
  const err = $("dash-error");
  err.hidden = true;

  // Restore the saved repo filter so it applies to both cached and fresh data.
  ({ repoFilter = "" } = await api.storage.local.get("repoFilter"));

  // 1. Paint cached data instantly so the popup never shows a blank "Loading…".
  const cached = await readDashboardCache();
  if (cached) {
    renderDashboard(cached);
    setUpdating(true);
  } else {
    lists.innerHTML = `<p class="muted">Loading…</p>`;
  }

  // 2. Refresh in the background; fetchDashboard() updates the cache itself.
  try {
    const fresh = await fetchDashboard();
    renderDashboard(fresh);
  } catch (e) {
    if (e.message === "BAD_TOKEN") {
      // Token was revoked/invalid — drop it and bounce back to sign-in.
      await clearToken();
      await clearDashboardCache();
      await render();
      return;
    }
    // Keep any stale data on screen rather than blanking it out on a transient error.
    if (!cached) lists.innerHTML = "";
    err.textContent = `Error: ${e.message}${cached ? " — showing cached data" : ""}`;
    err.hidden = false;
  } finally {
    setUpdating(false);
  }
}

function setUpdating(on) {
  $("updating").hidden = !on;
}

async function openInCurrentTab(url) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) await api.tabs.update(tab.id, { url });
  window.close();
}

function renderDashboard(data) {
  dashboard = data;
  $("who").textContent = `@${data.login}`;
  populateRepoOptions(data);
  applyFilter();
}

// Repo options are derived from the repos actually present in the results, so
// the dropdown only ever offers repos you have something in.
function populateRepoOptions(data) {
  const repos = new Set();
  for (const cat of data.categories)
    for (const pr of (cat.data.nodes ?? []).filter(Boolean))
      repos.add(pr.repository.nameWithOwner);

  // Drop a stale selection if that repo is no longer present.
  if (repoFilter && !repos.has(repoFilter)) repoFilter = "";

  const select = $("repo-filter");
  select.innerHTML = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = `All repositories (${repos.size})`;
  select.append(all);
  for (const r of [...repos].sort()) {
    const opt = document.createElement("option");
    opt.value = r;
    opt.textContent = r;
    select.append(opt);
  }
  select.value = repoFilter;
}

function applyFilter() {
  if (!dashboard) return;
  const lists = $("lists");
  lists.innerHTML = "";
  for (const cat of dashboard.categories) {
    if (!repoFilter) {
      lists.appendChild(renderCategory(cat));
      continue;
    }
    const nodes = (cat.data.nodes ?? []).filter(
      (pr) => pr && pr.repository.nameWithOwner === repoFilter
    );
    // Override issueCount so the heading reflects the filtered count.
    lists.appendChild(renderCategory({ ...cat, data: { issueCount: nodes.length, nodes } }));
  }
}

function renderCategory(cat) {
  const section = document.createElement("section");
  section.className = "category";

  const heading = document.createElement("h2");
  heading.append(cat.label);
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = cat.data.issueCount;
  heading.append(" ", count);
  section.append(heading);

  const nodes = cat.data.nodes.filter(Boolean);
  if (nodes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Nothing here.";
    section.append(empty);
    return section;
  }

  for (const pr of nodes) section.append(renderPr(pr));
  return section;
}

// Compact age badge whose color shifts the older the review request is.
function ageBadge(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  const days = ms / 86_400_000;
  const level = days < 1 ? "fresh" : days < 3 ? "ok" : days < 7 ? "warn" : "stale";

  const badge = document.createElement("span");
  badge.className = `age ${level}`;
  badge.textContent = humanizeAge(ms);
  badge.title = `Review requested ${humanizeAge(ms)} ago`;
  return badge;
}

function humanizeAge(ms) {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  return `${Math.floor(d / 7)}w`;
}

const DECISION_LABEL = {
  APPROVED: "✓ approved",
  CHANGES_REQUESTED: "● changes requested",
  REVIEW_REQUIRED: "review required",
};

function renderPr(pr) {
  const a = document.createElement("a");
  a.className = "pr";
  a.href = pr.url;
  a.rel = "noopener";
  // Plain click → open in the current tab. ⌘/Ctrl (or middle-click) falls
  // through to the browser default, which opens a new tab.
  a.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.button !== 0) return;
    e.preventDefault();
    openInCurrentTab(pr.url);
  });

  const title = document.createElement("div");
  title.className = "pr-title";
  if (pr.isDraft) {
    const draft = document.createElement("span");
    draft.className = "badge";
    draft.textContent = "draft";
    title.append(draft);
  }
  const text = document.createElement("span");
  text.className = "pr-title-text";
  text.textContent = pr.title;
  title.append(text);
  if (pr.requestedAt) title.append(ageBadge(pr.requestedAt));

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  const decision = pr.reviewDecision ? ` · ${DECISION_LABEL[pr.reviewDecision] ?? ""}` : "";
  meta.textContent = `${pr.repository.nameWithOwner} #${pr.number} · @${pr.author?.login ?? "?"}${decision}`;

  a.append(title, meta);
  return a;
}

render();
