import { getToken, setToken, clearToken } from "./auth.js";
import {
  fetchDashboard,
  fetchPinStates,
  fetchItemMeta,
  readDashboardCache,
  clearDashboardCache,
  setPullRequestDraft,
  cancelPipeline,
  rerunPipeline,
} from "./github.js";
import { getPins, addPin, removePin, pinKey, parseGithubItem } from "./pins.js";
import { getSeenState, saveSeenState, isUpdated, emptySeen } from "./seen.js";

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let dashboard = null;   // last rendered { login, prs, issues, notifications }
let repoFilter = "";    // "" = all repositories
let activeTab = "prs";  // "prs" | "issues"
let pins = [];          // cached pin list from storage.sync
let pinStates = {};     // url -> { state, isDraft } live state for pinned items
const PIN_STATES_KEY = "pinStatesV1"; // cache so pin icons don't flash "open"
let currentItem = null; // {type, owner, repo, number} of the active browser tab, or null
let seenState = emptySeen(); // { initialized, seen: {url: updatedAt} } for "updated since last looked"

function show(view) {
  $("signin").hidden = view !== "signin";
  $("dashboard").hidden = view !== "dashboard";
}

async function render() {
  if (await getToken()) {
    show("dashboard");
    ({ activeTab = "prs" } = await api.storage.local.get("activeTab"));
    reflectTabs();
    // Resolve the active tab's item first (cheap, safe) so rows can highlight
    // the currently-open PR/issue on first paint.
    await resolveCurrentItem();
    // Pin-button setup must never block the dashboard — run it independently so
    // a storage.sync hiccup can't leave the lists empty.
    initPinButton().catch((e) => console.error("pin button init failed:", e));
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

$("refresh").addEventListener("click", () => loadDashboard({ force: true }));

$("repo-filter").addEventListener("change", async (e) => {
  repoFilter = e.target.value;
  await api.storage.local.set({ repoFilter });
  applyFilter();
});

// ---- tabs (PRs / Issues) ----
function reflectTabs() {
  $("tab-prs").setAttribute("aria-selected", String(activeTab === "prs"));
  $("tab-issues").setAttribute("aria-selected", String(activeTab === "issues"));
}

function setActiveTab(tab) {
  if (tab === activeTab) return;
  activeTab = tab;
  reflectTabs();
  api.storage.local.set({ activeTab: tab });
  applyFilter();
}

$("tab-prs").addEventListener("click", () => setActiveTab("prs"));
$("tab-issues").addEventListener("click", () => setActiveTab("issues"));

// ---- pin button (pins the PR/issue open in the active browser tab) ----
// Parse the active tab's URL into {type,owner,repo,number} (or null). Used for
// the pin button, row highlighting, and the "already open" jump short-circuit.
async function resolveCurrentItem() {
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    currentItem = parseGithubItem(tab?.url);
  } catch {
    currentItem = null;
  }
}

async function initPinButton() {
  pins = await getPins();
  updatePinButton();
}

function isPinned(item) {
  return !!item && pins.some((p) => pinKey(p) === pinKey(item));
}

// True when `url` points at the same PR/issue currently open in the active tab.
function isCurrentlyOpen(url) {
  if (!currentItem) return false;
  const item = parseGithubItem(url);
  return !!item && pinKey(item) === pinKey(currentItem);
}

function updatePinButton() {
  const btn = $("pin-btn");
  if (!currentItem) {
    btn.disabled = true;
    btn.classList.remove("active");
    btn.setAttribute("aria-pressed", "false");
    btn.title = "Open a PR or issue tab to pin it";
    return;
  }
  const pinned = isPinned(currentItem);
  btn.disabled = false;
  btn.classList.toggle("active", pinned);
  btn.setAttribute("aria-pressed", String(pinned));
  const what = currentItem.type === "pr" ? "PR" : "issue";
  btn.title = pinned ? `Unpin this ${what}` : `Pin this ${what}`;
}

$("pin-btn").addEventListener("click", async () => {
  if (!currentItem) return;
  const btn = $("pin-btn");
  if (isPinned(currentItem)) {
    await removePin(currentItem);
    return; // storage.onChanged re-renders + refreshes the button
  }
  btn.disabled = true;
  try {
    const meta = await fetchItemMeta(currentItem.owner, currentItem.repo, currentItem.number);
    await addPin({ ...currentItem, title: meta.title, url: meta.url, pinnedAt: Date.now() });
  } catch (e) {
    btn.disabled = false;
    btn.title = `Couldn't pin: ${e.message}`;
  }
});

// Pins live in storage.sync; keep the popup in sync if they change (here or on
// another device / tab).
api.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.pins) {
    pins = changes.pins.newValue ?? [];
    updatePinButton();
    if (dashboard) applyFilter();
    refreshPinStates(); // pull live state for any newly pinned item
  }
});

// ---- top-bar dropdowns (notifications + the ⋯ menu) ----
const DROPDOWNS = [
  { btn: "notif-btn", panel: "notif-panel" },
  { btn: "menu-btn", panel: "menu-panel" },
];

// Open one panel (or close all). Opening a dropdown closes any other.
function setDropdown(panelId, open) {
  for (const d of DROPDOWNS) {
    const on = d.panel === panelId && open;
    $(d.panel).hidden = !on;
    $(d.btn).setAttribute("aria-expanded", String(on));
  }
}

for (const d of DROPDOWNS) {
  $(d.btn).addEventListener("click", (e) => {
    e.stopPropagation();
    setDropdown(d.panel, $(d.panel).hidden);
  });
}

// Click anywhere outside a dropdown closes them.
document.addEventListener("click", (e) => {
  if (!e.target.closest(".menu")) setDropdown(null, false);
});

// ---- right-click context menu on PR rows ----
// A single floating menu reused for whichever row was right-clicked. Actions
// (mark ready/draft, cancel/rerun pipeline) hit the GitHub API then refresh.
let ctxMenuEl = null;

function closeCtxMenu() {
  ctxMenuEl?.remove();
  ctxMenuEl = null;
}
document.addEventListener("click", closeCtxMenu);
document.addEventListener("scroll", closeCtxMenu, true);
window.addEventListener("blur", closeCtxMenu);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeCtxMenu(); });

// owner/repo for a PR node, preferring an explicit pin and falling back to the
// node's "owner/repo" nameWithOwner.
function ownerRepoOf(node, pin) {
  if (pin) return { owner: pin.owner, repo: pin.repo };
  const [owner, repo] = (node?.repository?.nameWithOwner ?? "/").split("/");
  return { owner, repo };
}

// Build the action list for a PR node. Actions only apply to open PRs we have a
// node id / head commit for; returns [] when nothing is actionable.
function prMenuActions(node, pin) {
  if (!node) return [];
  const { owner, repo } = ownerRepoOf(node, pin);
  const actions = [];

  if (node.id) {
    const draft = !!node.isDraft;
    actions.push({
      label: draft ? "Mark as ready for review" : "Convert to draft",
      run: () => setPullRequestDraft(node.id, !draft),
    });
  }

  if (node.headSha && owner && repo) {
    const running = node.checks === "PENDING" || node.checks === "EXPECTED";
    actions.push(
      running
        ? { label: "Cancel pipeline", run: () => cancelPipeline(owner, repo, node.headSha) }
        : { label: "Re-run pipeline", run: () => rerunPipeline(owner, repo, node.headSha) }
    );
  }

  return actions;
}

// Wire a right-click on a PR row to a context menu of the given actions.
function attachContextMenu(rowEl, node, pin) {
  rowEl.addEventListener("contextmenu", (e) => {
    const actions = prMenuActions(node, pin);
    if (!actions.length) return; // nothing to do — let the browser default menu show
    e.preventDefault();
    openCtxMenu(e.clientX, e.clientY, actions);
  });
}

function openCtxMenu(x, y, actions) {
  closeCtxMenu();
  const menu = document.createElement("div");
  menu.className = "ctx-menu";
  for (const action of actions) {
    const btn = document.createElement("button");
    btn.className = "ctx-item";
    btn.textContent = action.label;
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      closeCtxMenu();
      try {
        await action.run();
        await loadDashboard({ force: true }); // reflect the new state
      } catch (err) {
        const errEl = $("dash-error");
        errEl.textContent = `Action failed: ${err.message}`;
        errEl.hidden = false;
      }
    });
    menu.append(btn);
  }
  // Position at the cursor, clamped so the menu stays inside the popup.
  document.body.append(menu);
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - width - 4)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - height - 4)}px`;
  ctxMenuEl = menu;
}

// Open a PR/issue and, once it's loaded, scroll to my last comment. The
// background script handles the navigate → wait → inject sequence, so it keeps
// running after this popup closes.
function openAndJump(url, newTab) {
  api.runtime.sendMessage({ type: "openAndJump", url, newTab });
  window.close();
}

// Skip the on-open background refresh when the cache is younger than this.
// A manual refresh (force:true) always re-fetches.
const FRESH_MS = 60_000;

async function loadDashboard({ force = false } = {}) {
  const lists = $("lists");
  const err = $("dash-error");
  err.hidden = true;

  // Restore the saved repo filter so it applies to both cached and fresh data.
  ({ repoFilter = "" } = await api.storage.local.get("repoFilter"));

  // Load pins for the "Pinned" section. Resilient: a storage.sync failure must
  // not stop the rest of the dashboard from rendering.
  pins = await getPins().catch(() => []);

  // Paint pinned icons from the last-known state cache so they don't flash
  // "open" before the network fetch lands, then refresh in the background.
  ({ [PIN_STATES_KEY]: pinStates = {} } = await api.storage.local.get(PIN_STATES_KEY));
  refreshPinStates();

  // Load the "seen" baseline for "updated since last looked" badges.
  seenState = await getSeenState().catch(() => emptySeen());

  // 1. Paint cached data instantly so the popup never shows a blank "Loading…".
  //    Ignore (and clear) any cache that predates the current data shape.
  let cached = await readDashboardCache();
  if (cached && (!cached.prs || !cached.issues)) {
    await clearDashboardCache();
    cached = null;
  }
  if (cached) {
    renderDashboard(cached);
    // Cache is fresh and this isn't a manual refresh — show it and skip the
    // network round trip entirely (no auto-update on open within the window).
    if (!force && Date.now() - cached.ts < FRESH_MS) return;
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

// Fetch live state for the current pins, cache it, and re-render. Best-effort:
// a failure leaves the previous (cached) states in place.
function refreshPinStates() {
  fetchPinStates(pins)
    .then((states) => {
      pinStates = states;
      api.storage.local.set({ [PIN_STATES_KEY]: states }).catch(() => {});
      if (dashboard) applyFilter(); // re-render pinned rows with correct icons
    })
    .catch((e) => console.error("pin state fetch failed:", e));
}

function setUpdating(on) {
  const btn = $("refresh");
  btn.classList.toggle("spinning", on);
  btn.disabled = on;
}

async function openInCurrentTab(url) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) await api.tabs.update(tab.id, { url });
  window.close();
}

function renderDashboard(data) {
  dashboard = data;
  ensureSeeded(data);
  $("who").textContent = `@${data.login}`;
  populateRepoOptions(data);
  applyFilter();
}

// Every PR/issue node currently in the dashboard.
function allItems(data) {
  const out = [];
  for (const cats of [data?.prs, data?.issues])
    for (const cat of cats ?? [])
      for (const n of (cat.data?.nodes ?? []).filter(Boolean)) out.push(n);
  return out;
}

function nodeByUrl(url) {
  return allItems(dashboard).find((n) => n.url === url) ?? null;
}

// On first ever run, record the current state as the baseline so the whole
// dashboard isn't flagged as "new". No-op once a baseline exists.
function ensureSeeded(data) {
  if (seenState.initialized) return;
  for (const item of allItems(data))
    if (item.url && item.updatedAt) seenState.seen[item.url] = item.updatedAt;
  seenState.initialized = true;
  saveSeenState(seenState).catch(() => {}); // persist for the next open
}

// Mark an item as seen at its current updatedAt — i.e. the user just opened it.
function markSeenByUrl(url) {
  const updatedAt = nodeByUrl(url)?.updatedAt;
  if (!updatedAt || seenState.seen[url] === updatedAt) return;
  seenState.seen[url] = updatedAt;
  seenState.initialized = true;
  saveSeenState(seenState).catch(() => {});
}

// Small leading dot marking an item updated since the user last opened it.
function updatedDot() {
  const dot = document.createElement("span");
  dot.className = "updated-dot";
  dot.title = "Updated since you last opened it";
  dot.setAttribute("aria-label", "Updated since you last opened it");
  return dot;
}

// Repo options are derived from the repos actually present in the results, so
// the dropdown only ever offers repos you have something in.
function populateRepoOptions(data) {
  const repos = new Set();
  for (const cat of [...(data.prs ?? []), ...(data.issues ?? [])])
    for (const item of (cat.data?.nodes ?? []).filter(Boolean))
      if (item.repository) repos.add(item.repository.nameWithOwner);
  for (const n of data.notifications?.items ?? []) if (n.repo) repos.add(n.repo);
  for (const p of pins) repos.add(`${p.owner}/${p.repo}`);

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
  renderNotifications();
  const lists = $("lists");
  lists.innerHTML = "";

  // Pinned items of the active tab's type come first.
  lists.appendChild(renderPinned());

  const type = activeTab === "prs" ? "pr" : "issue";
  const categories = (activeTab === "prs" ? dashboard.prs : dashboard.issues) ?? [];
  for (const cat of categories) {
    if (!repoFilter) {
      lists.appendChild(renderCategory(cat, type));
      continue;
    }
    const nodes = (cat.data?.nodes ?? []).filter(
      (item) => item && item.repository?.nameWithOwner === repoFilter
    );
    // Override issueCount so the heading reflects the filtered count.
    lists.appendChild(renderCategory({ ...cat, data: { issueCount: nodes.length, nodes } }, type));
  }
}

// "Pinned" section for the active tab — pinned PRs on the PRs tab, pinned
// issues on the Issues tab. Honors the repo filter.
function renderPinned() {
  const type = activeTab === "prs" ? "pr" : "issue";
  let items = pins.filter((p) => p.type === type);
  if (repoFilter) items = items.filter((p) => `${p.owner}/${p.repo}` === repoFilter);
  items = items.slice().sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));

  const section = document.createElement("section");
  section.className = "category";
  const heading = document.createElement("h2");
  heading.append("📌 Pinned");
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = items.length;
  heading.append(" ", count);
  section.append(heading);

  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = type === "pr" ? "No pinned PRs." : "No pinned issues.";
    section.append(empty);
    return section;
  }
  for (const p of items) section.append(renderPinnedRow(p));
  return section;
}

// Find the live dashboard node for a pin so pinned rows can show the same
// CI/deployment state as the category rows. Matched by canonical URL.
function liveNodeFor(p) {
  const cats = (p.type === "pr" ? dashboard?.prs : dashboard?.issues) ?? [];
  for (const cat of cats)
    for (const node of (cat.data?.nodes ?? []).filter(Boolean))
      if (node.url === p.url) return node;
  return null;
}

function renderPinnedRow(p) {
  const a = document.createElement("a");
  a.className = "pr";
  if (isCurrentlyOpen(p.url)) a.classList.add("current");
  a.href = p.url;
  a.rel = "noopener";
  a.addEventListener("click", (e) => {
    markSeenByUrl(p.url); // opening it counts as "looking"
    if (e.metaKey || e.ctrlKey || e.button !== 0) return;
    e.preventDefault();
    openInCurrentTab(p.url);
  });

  const title = document.createElement("div");
  title.className = "pr-title";
  // Live dashboard node (if this pin also appears there) carries state + CI +
  // deployment + updatedAt; the pin itself stores none, so fall back to it.
  const live = liveNodeFor(p);
  if (live && isUpdated(seenState, live)) title.append(updatedDot());
  // pinStates carries the authoritative open/merged/closed state (the dashboard
  // is open-only, so `live` and `p` can only ever look "open").
  title.append(stateBadge(pinStates[p.url] ?? live ?? p, p.type));
  const text = document.createElement("span");
  text.className = "pr-title-text";
  text.textContent = p.title;
  title.append(text);
  if (live?.checks) title.append(checksBadge(live.checks, p.url));
  if (p.type === "pr") title.append(filesButton(p.url));
  title.append(jumpButton(p.url));
  if (live?.deployment) title.append(deployButton(live.deployment));

  const unpin = document.createElement("button");
  unpin.className = "unpin";
  unpin.title = "Unpin";
  unpin.setAttribute("aria-label", "Unpin");
  unpin.textContent = "×";
  unpin.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    removePin(p); // storage.onChanged re-renders
  });
  title.append(unpin);

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  meta.textContent = `${p.owner}/${p.repo} #${p.number}`;

  a.append(title, meta);
  // Pinned PRs can act too, but only when the dashboard has a live node (open
  // PRs you're involved in) carrying the id + head commit the actions need.
  if (p.type === "pr" && live) attachContextMenu(a, live, p);
  return a;
}

// Reason → short, friendly label for the badge on each notification row.
const REASON_LABEL = {
  review_requested: "review",
  assign: "assigned",
  mention: "mention",
  team_mention: "team",
  author: "author",
  comment: "comment",
  state_change: "state",
  subscribed: "watching",
  ci_activity: "CI",
  manual: "manual",
};

function renderNotifications() {
  const wrap = $("notifications");
  wrap.innerHTML = "";
  const notif = dashboard.notifications;

  // Bell badge reflects TOTAL unread across all repos (a true inbox count),
  // independent of the repo filter applied to the panel contents below.
  const badge = $("notif-count");
  const totalUnread = (notif?.items ?? []).filter((n) => n.unread).length;
  badge.hidden = totalUnread === 0;
  badge.textContent = totalUnread > 99 ? "99+" : String(totalUnread);

  // Keep the toolbar dot in step with what we just fetched, without waiting for
  // the background poll.
  api.runtime.sendMessage({ type: "setDot", on: totalUnread > 0 }).catch(() => {});

  if (!notif) return;

  const items = (notif.items ?? []).filter(
    (n) => !repoFilter || n.repo === repoFilter
  );

  const section = document.createElement("section");
  section.className = "category";
  const heading = document.createElement("h2");
  heading.append("Notifications");
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = items.length;
  heading.append(" ", count);
  section.append(heading);

  if (notif.error) {
    const e = document.createElement("p");
    e.className = "muted";
    e.textContent = `Couldn't load (${notif.error}). Add the "notifications" scope to your token.`;
    section.append(e);
    wrap.append(section);
    return;
  }
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Nothing unread.";
    section.append(empty);
    wrap.append(section);
    return;
  }

  for (const n of items) section.append(renderNotification(n));
  wrap.append(section);
}

function renderNotification(n) {
  const a = document.createElement("a");
  a.className = "pr notif";
  a.href = n.url;
  a.rel = "noopener";
  a.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.button !== 0) return;
    e.preventDefault();
    openInCurrentTab(n.url);
  });

  const title = document.createElement("div");
  title.className = "pr-title";
  if (n.unread) {
    const dot = document.createElement("span");
    dot.className = "notif-dot";
    dot.title = "Unread";
    title.append(dot);
  }
  const text = document.createElement("span");
  text.className = "pr-title-text";
  text.textContent = n.title;
  title.append(text);
  if (n.reason) {
    const reason = document.createElement("span");
    reason.className = "badge";
    reason.textContent = REASON_LABEL[n.reason] ?? n.reason.replace(/_/g, " ");
    title.append(reason);
  }

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  const age = n.updatedAt ? ` · ${humanizeAge(Date.now() - new Date(n.updatedAt).getTime())}` : "";
  meta.textContent = `${n.repo}${age}`;

  a.append(title, meta);
  return a;
}

function renderCategory(cat, type = "pr") {
  const section = document.createElement("section");
  section.className = "category";

  const heading = document.createElement("h2");
  heading.append(cat.label);
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = cat.data?.issueCount ?? 0;
  heading.append(" ", count);
  section.append(heading);

  const nodes = (cat.data?.nodes ?? []).filter(Boolean);
  if (nodes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Nothing here.";
    section.append(empty);
    return section;
  }

  for (const pr of nodes) section.append(renderPr(pr, type));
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

// A small in-row button: open the item and scroll to my last comment in one
// click. ⌘/Ctrl opens it in a new tab instead of the current one.
function jumpButton(url) {
  const btn = document.createElement("button");
  btn.className = "jump";
  btn.title = "Open & jump to my last comment";
  btn.setAttribute("aria-label", "Open and jump to my last comment");
  btn.innerHTML =
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
    '<path fill="currentColor" d="M1 2.75C1 1.784 1.784 1 2.75 1h10.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0 1 13.25 12H9.06l-2.573 2.573A1.458 1.458 0 0 1 4 13.543V12H2.75A1.75 1.75 0 0 1 1 10.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.75.75 0 0 1 .53-.22h4.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"/>' +
    "</svg>";
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    markSeenByUrl(url); // opening it counts as "looking"
    openAndJump(url, e.metaKey || e.ctrlKey);
  });
  return btn;
}

const SVG = {
  // check (plain checkmark, like GitHub's passing-checks tick)
  check:
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/></svg>',
  // x-circle-fill
  x:
    '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="M2.343 13.657A8 8 0 1 1 13.658 2.343 8 8 0 0 1 2.343 13.657ZM6.03 4.97a.751.751 0 0 0-1.042.018.751.751 0 0 0-.018 1.042L6.94 8 4.97 9.97a.749.749 0 0 0 .326 1.275.749.749 0 0 0 .734-.215L8 9.06l1.97 1.97a.749.749 0 0 0 1.275-.326.749.749 0 0 0-.215-.734L9.06 8l1.97-1.97a.749.749 0 0 0-.326-1.275.749.749 0 0 0-.734.215L8 6.94Z"/></svg>',
  // dot-fill (pending)
  dot:
    '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="M8 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z"/></svg>',
  // link-external (deployment)
  external:
    '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M3.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-3.5a.75.75 0 0 1 1.5 0v3.5A1.75 1.75 0 0 1 12.25 14h-8.5A1.75 1.75 0 0 1 2 12.25v-8.5C2 2.784 2.784 2 3.75 2Zm6.854-1h4.146a.25.25 0 0 1 .25.25v4.146a.25.25 0 0 1-.427.177L13.03 4.03 9.28 7.78a.751.751 0 0 1-1.06-1.06l3.75-3.75-1.543-1.543A.25.25 0 0 1 10.604 1Z"/></svg>',
  // file-diff (code changes)
  diff:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M1 1.75C1 .784 1.784 0 2.75 0h7.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16H2.75A1.75 1.75 0 0 1 1 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25V4.664a.25.25 0 0 0-.073-.177l-2.914-2.914a.25.25 0 0 0-.177-.073ZM8 3.25a.75.75 0 0 1 .75.75v1.5h1.5a.75.75 0 0 1 0 1.5h-1.5v1.5a.75.75 0 0 1-1.5 0V7h-1.5a.75.75 0 0 1 0-1.5h1.5V4A.75.75 0 0 1 8 3.25Zm-3 8a.75.75 0 0 1 .75-.75h4.5a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1-.75-.75Z"/></svg>',
  // git-pull-request (open PR)
  prOpen:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"/></svg>',
  // git-pull-request-draft (draft PR)
  prDraft:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 14a2.25 2.25 0 1 1 0-4.5 2.25 2.25 0 0 1 0 4.5ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM14 7.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Zm0-4.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z"/></svg>',
  // git-merge (merged PR)
  prMerged:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z"/></svg>',
  // git-pull-request-closed (closed PR)
  prClosed:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 5.5a.75.75 0 0 1 .75.75v3.378a2.251 2.251 0 1 1-1.5 0V7.25a.75.75 0 0 1 .75-.75Zm-2.03-5.273a.75.75 0 0 1 1.06 0l.97.97.97-.97a.748.748 0 0 1 1.265.332.75.75 0 0 1-.205.729l-.97.97.97.97a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018l-.97-.97-.97.97a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l.97-.97-.97-.97a.75.75 0 0 1 0-1.06ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z"/></svg>',
  // issue-opened (open issue)
  issueOpen:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/><path fill="currentColor" d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"/></svg>',
  // issue-closed (closed issue)
  issueClosed:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M11.28 6.78a.75.75 0 0 0-1.06-1.06L7.25 8.69 5.78 7.22a.75.75 0 0 0-1.06 1.06l2 2a.75.75 0 0 0 1.06 0l3.5-3.5Z"/><path fill="currentColor" d="M16 8A8 8 0 1 1 0 8a8 8 0 0 1 16 0Zm-1.5 0a6.5 6.5 0 1 0-13 0 6.5 6.5 0 0 0 13 0Z"/></svg>',
};

// Item state → icon + color class + label, keyed by type. The dashboard only
// fetches open items, so open/draft are what normally render; the other states
// are here for any pin or future state-carrying data.
const STATE = {
  pr: {
    OPEN:   { icon: SVG.prOpen,   level: "open",   label: "Open pull request" },
    DRAFT:  { icon: SVG.prDraft,  level: "draft",  label: "Draft pull request" },
    MERGED: { icon: SVG.prMerged, level: "merged", label: "Merged pull request" },
    CLOSED: { icon: SVG.prClosed, level: "closed", label: "Closed pull request" },
  },
  issue: {
    OPEN:   { icon: SVG.issueOpen,   level: "open",   label: "Open issue" },
    CLOSED: { icon: SVG.issueClosed, level: "merged", label: "Closed issue" },
  },
};

// Resolve an item node to a STATE key from whatever fields are present.
function stateKey(item, type) {
  const s = (item.state || "").toUpperCase();
  if (s === "MERGED" || item.merged) return "MERGED";
  if (s === "CLOSED" || item.closed) return "CLOSED";
  // Draft only applies to still-open PRs — GitHub keeps isDraft true even after
  // a draft PR is closed/merged, so it must be checked after those states.
  if (type === "pr" && item.isDraft) return "DRAFT";
  return "OPEN";
}

// Small leading state icon (PR or issue), replacing the old "draft" text pill.
function stateBadge(item, type) {
  const states = STATE[type] ?? STATE.pr;
  const s = states[stateKey(item, type)] ?? states.OPEN;
  const span = document.createElement("span");
  span.className = `pr-state ${s.level}`;
  span.innerHTML = s.icon;
  span.title = s.label;
  span.setAttribute("aria-label", s.label);
  return span;
}

// StatusCheckRollup state → icon + color + label.
const CHECKS = {
  SUCCESS:  { icon: SVG.check, level: "success", label: "passed" },
  FAILURE:  { icon: SVG.x,     level: "failure", label: "failed" },
  ERROR:    { icon: SVG.x,     level: "failure", label: "errored" },
  PENDING:  { icon: SVG.dot,   level: "pending", label: "running" },
  EXPECTED: { icon: SVG.dot,   level: "pending", label: "queued" },
};

// Open a URL in the current tab by default; ⌘/Ctrl opens it in a new tab.
function openExternal(url, newTab) {
  if (newTab) {
    api.tabs.create({ url });
    window.close();
  } else {
    openInCurrentTab(url); // already closes the popup
  }
}

// GitHub-style clickable CI icon: green check / red cross / amber dot, linking
// to the PR's checks page.
function checksBadge(state, prUrl) {
  const c = CHECKS[state];
  if (!c) return document.createTextNode("");
  const btn = document.createElement("button");
  btn.className = `checks ${c.level}`;
  btn.innerHTML = c.icon;
  btn.title = `CI checks: ${c.label} — view details`;
  btn.setAttribute("aria-label", `CI checks ${c.label}`);
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openExternal(`${prUrl}/checks`, e.metaKey || e.ctrlKey);
  });
  return btn;
}

// Small icon button to the PR's "Files changed" diff view.
function filesButton(prUrl) {
  const btn = document.createElement("button");
  btn.className = "files";
  btn.innerHTML = SVG.diff;
  btn.title = "View code changes";
  btn.setAttribute("aria-label", "View code changes");
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openExternal(`${prUrl}/files`, e.metaKey || e.ctrlKey);
  });
  return btn;
}

// Small external-link icon button to a PR's deployed environment.
function deployButton(dep) {
  const btn = document.createElement("button");
  btn.className = "deploy";
  btn.innerHTML = SVG.external;
  btn.title = `Open deployment${dep.environment ? `: ${dep.environment}` : ""}`;
  btn.setAttribute("aria-label", "Open deployment");
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openExternal(dep.url, true); // deployment always opens in a new tab
  });
  return btn;
}

function renderPr(pr, type = "pr") {
  const a = document.createElement("a");
  a.className = "pr";
  if (isCurrentlyOpen(pr.url)) a.classList.add("current");
  a.href = pr.url;
  a.rel = "noopener";
  // Plain click → open in the current tab. ⌘/Ctrl (or middle-click) falls
  // through to the browser default, which opens a new tab.
  a.addEventListener("click", (e) => {
    markSeenByUrl(pr.url); // opening it counts as "looking"
    if (e.metaKey || e.ctrlKey || e.button !== 0) return;
    e.preventDefault();
    openInCurrentTab(pr.url);
  });

  const title = document.createElement("div");
  title.className = "pr-title";
  if (isUpdated(seenState, pr)) title.append(updatedDot());
  title.append(stateBadge(pr, type));
  const text = document.createElement("span");
  text.className = "pr-title-text";
  text.textContent = pr.title;
  title.append(text);
  if (pr.requestedAt) title.append(ageBadge(pr.requestedAt));
  if (pr.checks) title.append(checksBadge(pr.checks, pr.url));
  if (type === "pr") title.append(filesButton(pr.url));
  title.append(jumpButton(pr.url));
  if (pr.deployment) title.append(deployButton(pr.deployment));

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  const decision = pr.reviewDecision ? ` · ${DECISION_LABEL[pr.reviewDecision] ?? ""}` : "";
  meta.append(`${pr.repository.nameWithOwner} #${pr.number} · @${pr.author?.login ?? "?"}${decision}`);

  a.append(title, meta);
  if (type === "pr") attachContextMenu(a, pr);
  return a;
}

render();
