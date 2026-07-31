import { getToken, setToken, clearToken } from "./auth.js";
import {
  fetchDashboard,
  fetchPinStates,
  fetchItemMeta,
  fetchMentions,
  dashboardItems,
  readDashboardCache,
  writeDashboardCache,
  clearDashboardCache,
  setPullRequestDraft,
  cancelPipeline,
  rerunPipeline,
} from "./github.js";
import { getPins, addPin, removePin, pinKey, parseGithubItem } from "./pins.js";
import { getSeenState, saveSeenState, isUpdated, emptySeen, fingerprint, seenAt, changeSummary } from "./seen.js";
import { getRefreshMin, setRefreshMin, REFRESH_OPTIONS } from "./settings.js";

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
let searchQuery = "";   // lower-cased quick-filter text (cmd+f), "" = no filter
let unreadOnly = false;  // when true, show only items with an unread change (blue dot)

// Mentions shown in the bell panel (search-based; see github.js fetchMentions).
// `items` accumulates across "load more" pages via the GraphQL `cursor`;
// `shown` is how many are visible; `unread` is the set of unread mention URLs.
const MENTION_PAGE = 4;
let mentions = { items: [], cursor: null, hasMore: false, error: null, unread: new Set(), threadByUrl: new Map() };
let mentionsShown = MENTION_PAGE;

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
    initRefreshSlider().catch((e) => console.error("refresh slider init failed:", e));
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
  applyFilter();   // re-scope PR/issue lists (and client-filter mentions) instantly
  loadMentions();  // refetch the mentions panel scoped to the repo, server-side
});

// ---- "unread only" filter (items with an unread-change blue dot) ----
function reflectUnreadToggle() {
  const btn = $("unread-toggle");
  const hasUnread =
    seenState.initialized && dashboardItems(dashboard).some((it) => isUpdated(seenState, it));
  // Hide the toggle when there's nothing to filter — but keep it while the
  // filter is on, so you can always switch it back off (and aren't stranded in
  // an empty "unread-only" view once the last item is read).
  btn.hidden = !hasUnread && !unreadOnly;
  btn.setAttribute("aria-pressed", String(unreadOnly));

  // "Mark all read" is scoped to the active tab, so it follows that tab's dots
  // rather than the dashboard-wide flag above.
  const unreadHere =
    seenState.initialized && visibleTabItems().some((it) => isUpdated(seenState, it));
  $("mark-tab-read").hidden = !unreadHere;
}

$("unread-toggle").addEventListener("click", async () => {
  unreadOnly = !unreadOnly;
  reflectUnreadToggle();
  await api.storage.local.set({ unreadOnly });
  applyFilter();
});

// ---- background-refresh interval slider ----
// A custom pill-and-dots slider: the native <input> is transparent on top and
// only drives the value (keyboard/click/drag still work); the rail, dots and
// knob are drawn underneath and positioned from the value.
// Slider index → REFRESH_OPTIONS minutes; tick labels mirror the same stops.
const REFRESH_LABELS = ["1m", "5m", "15m", "30m", "1h"];
const KNOB_PX = 20; // knob diameter (= fill band height); centre travels [KNOB_PX/2, width - KNOB_PX/2]
const FILL_INSET = 4; // px the accent fill is inset inside the track (matches CSS left/top/bottom)

// CSS `left` for stop `i` as the element's centre — inset by the knob radius at
// each end so dots, knob and labels all land exactly where the knob snaps.
function stopLeft(i) {
  const frac = i / (REFRESH_OPTIONS.length - 1);
  return `calc(${KNOB_PX / 2}px + (100% - ${KNOB_PX}px) * ${frac})`;
}

// Fill width so its right edge meets the knob's right edge (given the fill's
// left inset). The fill's rounded right cap then coincides with the knob circle,
// so the knob sits fully within the blue fill.
function fillWidth(i) {
  const frac = i / (REFRESH_OPTIONS.length - 1);
  return `calc(${KNOB_PX - FILL_INSET}px + (100% - ${KNOB_PX}px) * ${frac})`;
}

function paintSlider(idx) {
  $("refresh-knob").style.left = stopLeft(idx);
  $("refresh-fill").style.width = fillWidth(idx);
  const dots = $("refresh-dots").children;
  for (let i = 0; i < dots.length; i++) dots[i].classList.toggle("passed", i <= idx);
  const ticks = $("refresh-ticks").children;
  for (let i = 0; i < ticks.length; i++) ticks[i].classList.toggle("active", i === idx);
}

async function initRefreshSlider() {
  const dots = $("refresh-dots");
  const ticks = $("refresh-ticks");
  if (!dots.children.length) {
    REFRESH_LABELS.forEach((label, i) => {
      const dot = document.createElement("span");
      dot.style.left = stopLeft(i);
      dots.append(dot);
      const tick = document.createElement("span");
      tick.textContent = label;
      tick.style.left = stopLeft(i);
      ticks.append(tick);
    });
  }
  const slider = $("refresh-interval");
  slider.max = String(REFRESH_OPTIONS.length - 1);
  const idx = Math.max(0, REFRESH_OPTIONS.indexOf(await getRefreshMin()));
  slider.value = String(idx);
  paintSlider(idx);
}

$("refresh-interval").addEventListener("input", (e) => paintSlider(Number(e.target.value)));
$("refresh-interval").addEventListener("change", async (e) => {
  // Persisting re-arms the background alarm via storage.onChanged in background.js.
  await setRefreshMin(REFRESH_OPTIONS[Number(e.target.value)]);
});

// ---- quick-filter / search (cmd+f) ----
function openSearch() {
  $("search-bar").hidden = false;
  const input = $("search-input");
  input.focus();
  input.select();
}

function closeSearch() {
  $("search-bar").hidden = true;
  if (searchQuery) {
    searchQuery = "";
    $("search-input").value = "";
    applyFilter();
  }
}

$("search-input").addEventListener("input", (e) => {
  searchQuery = e.target.value.trim().toLowerCase();
  applyFilter();
});
$("search-input").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    closeSearch();
  }
});

// cmd/ctrl+f opens the filter bar — only in the dashboard view, and we swallow
// the browser's own find so it doesn't fight us.
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && (e.key === "f" || e.key === "F")) {
    if ($("dashboard").hidden) return;
    e.preventDefault();
    openSearch();
  }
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

// Pin/unpin action for a row. A pinned row (pin present) always offers unpin; a
// dashboard row toggles based on whether that item is already pinned. Identity
// comes from the item URL, so this works for PRs and issues alike. `reload:
// false` because pin writes go to storage.sync — storage.onChanged re-renders
// the dashboard, so no network refetch is needed.
function pinAction(node, pin) {
  if (pin) return { label: "Unpin", reload: false, run: () => removePin(pin) };
  const item = parseGithubItem(node?.url);
  if (!item) return null;
  if (isPinned(item)) return { label: "Unpin", reload: false, run: () => removePin(item) };
  return {
    label: "Pin",
    reload: false,
    run: () => addPin({ ...item, title: node.title, url: node.url, pinnedAt: Date.now() }),
  };
}

// Build the right-click action list for a PR/issue row: pin/unpin first, then —
// for PRs — copy branch name, and for the ones we have a node id / head commit
// for, draft and pipeline actions.
function prMenuActions(node, pin) {
  const actions = [];

  const pa = pinAction(node, pin);
  if (pa) actions.push(pa);

  if (!node) return actions;
  const { owner, repo } = ownerRepoOf(node, pin);

  if (node.headRefName) {
    actions.push({
      label: "Copy branch name",
      reload: false,
      run: () => navigator.clipboard.writeText(node.headRefName),
    });
  }

  if (node.id) {
    const draft = !!node.isDraft;
    actions.push({
      label: draft ? "Mark as ready for review" : "Convert to draft",
      // GitHub's search index (which backs the dashboard) lags a draft toggle by
      // several seconds, so a force-refetch would show the PR's category row as
      // still-open while the pinned row (direct node lookup) is already draft.
      // Patch every in-memory instance ourselves instead; the next sync confirms.
      reload: false,
      run: async () => {
        await setPullRequestDraft(node.id, !draft);
        applyDraftLocally(node.url, !draft);
      },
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

// Reflect a draft toggle everywhere the PR shows up — every dashboard node for
// that URL, the pinned-row state cache, and the persisted dashboard cache (so
// re-opening the popup stays consistent) — then re-render. This sidesteps
// GitHub's lagging search index instead of waiting for it to catch up.
function applyDraftLocally(url, isDraft) {
  if (!url) return;
  for (const it of dashboardItems(dashboard)) if (it.url === url) it.isDraft = isDraft;
  pinStates[url] = { state: pinStates[url]?.state ?? "OPEN", isDraft };
  api.storage.local.set({ [PIN_STATES_KEY]: pinStates }).catch(() => {});
  if (dashboard) writeDashboardCache(dashboard).catch(() => {});
  applyFilter();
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
        // Pin/unpin re-render via storage.onChanged; other actions re-fetch.
        if (action.reload !== false) await loadDashboard({ force: true });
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

// Open a PR/issue and, once it's loaded, scroll to a target: "mine" (my last
// comment, the jump button) or "mention" (the last place I'm @-mentioned, the
// bell panel). The background script handles navigate → wait → inject, so it
// keeps running after this popup closes.
function openAndJump(url, newTab, target = "mine") {
  api.runtime.sendMessage({ type: "openAndJump", url, newTab, target });
  window.close();
}

async function loadDashboard({ force = false } = {}) {
  const lists = $("lists");
  const err = $("dash-error");
  err.hidden = true;

  // The background sync keeps the cache fresh on the configured interval, so the
  // popup normally just paints the cache on open. We only re-fetch on open when
  // that interval has already elapsed (a safety net for a missed background
  // run) or on a manual refresh — never on a fixed 1-minute timer.
  const intervalMs = (await getRefreshMin()) * 60_000;

  // Restore the saved repo + unread filters so they apply to cached and fresh data.
  ({ repoFilter = "", unreadOnly = false } = await api.storage.local.get(["repoFilter", "unreadOnly"]));
  reflectUnreadToggle();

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
    // The interval hasn't elapsed and this isn't a manual refresh — show the
    // cache and skip the network round trip; the background sync owns refreshes.
    if (!force && Date.now() - cached.ts < intervalMs) return;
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
  // Seed the bell panel from the freshly painted data (first page of mentions).
  const unread = data.notifications?.unread ?? [];
  mentions = {
    items: data.notifications?.mentions ?? [],
    cursor: data.notifications?.cursor ?? null,
    hasMore: data.notifications?.hasMore ?? false,
    error: data.notifications?.error ?? null,
    unread: new Set(unread.map((u) => u.url)),
    threadByUrl: new Map(unread.map((u) => [u.url, u.id])),
  };
  mentionsShown = MENTION_PAGE;
  $("who").textContent = `@${data.login}`;
  populateRepoOptions(data);
  applyFilter();
  // The seed above is repo-agnostic; if a repo filter is already active, refetch
  // the mentions panel scoped to it so it isn't limited to the seeded few.
  if (repoFilter) loadMentions();
}

function nodeByUrl(url) {
  return dashboardItems(dashboard).find((n) => n.url === url) ?? null;
}

// On first ever run, record the current state as the baseline so the whole
// dashboard isn't flagged as "new". No-op once a baseline exists.
function ensureSeeded(data) {
  if (seenState.initialized) return;
  for (const item of dashboardItems(data))
    if (item.url && item.updatedAt) seenState.seen[item.url] = fingerprint(item);
  seenState.initialized = true;
  saveSeenState(seenState).catch(() => {}); // persist for the next open
}

// Record an item's current fingerprint in memory, so later syncs can tell what
// changed relative to this acknowledgement. Returns true when something actually
// moved, so a batch can skip the write when nothing did.
function recordSeen(url) {
  const node = nodeByUrl(url);
  if (!node?.updatedAt) return false;
  const prev = seenState.seen[url];
  const prevUpdated = typeof prev === "string" ? prev : prev?.updatedAt;
  if (prevUpdated === seenAt(node)) return false; // already current — same watermark
  seenState.seen[url] = fingerprint(node);
  seenState.initialized = true;
  return true;
}

// Mark one item seen. Called when the user opens it or dismisses its dot.
function markSeenByUrl(url) {
  if (recordSeen(url)) saveSeenState(seenState).catch(() => {});
}

// Every item the active tab is currently showing, pinned rows included (those
// render live dashboard nodes, so they're already in here). Scoped by the repo
// and quick filters so "mark all read" can only ever clear what you can see.
function visibleTabItems() {
  const cats = (activeTab === "prs" ? dashboard?.prs : dashboard?.issues) ?? [];
  let items = cats.flatMap((c) => (c.data?.nodes ?? []).filter(Boolean));
  if (repoFilter) items = items.filter((i) => i.repository?.nameWithOwner === repoFilter);
  if (searchQuery) items = items.filter(matchesSearch);
  return items;
}

// "Mark all read" on the tabs row: acknowledge every change dot the tab is
// showing, in one storage write.
function markTabRead() {
  let wrote = false;
  for (const item of visibleTabItems()) wrote = recordSeen(item.url) || wrote;
  if (wrote) saveSeenState(seenState).catch(() => {});
  applyFilter(); // re-render without the dots, and refresh the toolbar icon
}

$("mark-tab-read").addEventListener("click", markTabRead);

// Small leading dot marking an item updated since the user last opened it.
// Clicking the dot acknowledges the change (marks it seen) without opening the
// item, so a glance is enough to clear it. `reasons` (from changeSummary) feed
// the tooltip so hovering says what changed.
function updatedDot(url, reasons) {
  const dot = document.createElement("button");
  dot.className = "updated-dot";
  const what = reasons?.length ? reasons.join(" · ") : "updated";
  dot.title = `${what} since you last looked — click to dismiss`;
  dot.setAttribute("aria-label", "Dismiss update");
  dot.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    markSeenByUrl(url);
    applyFilter(); // re-render so the dot disappears and the icon dot updates
  });
  return dot;
}

// At-a-glance "what changed" suffix for the meta line (e.g. "· 2 new comments"),
// accent-coloured so it stands out without needing a hover.
function changeNote(reasons) {
  if (!reasons?.length) return null;
  const span = document.createElement("span");
  span.className = "change-note";
  span.textContent = ` · ${reasons.join(" · ")}`;
  return span;
}

// Recompute and mirror the toolbar icon's blue dot: on when any PR/issue
// changed since last looked, or there's an unread mention. Keeps the icon in
// step with in-popup actions (dismiss, open) without waiting for a sync.
function updateToolbarDot() {
  const items = dashboardItems(dashboard);
  const changed = seenState.initialized && items.some((it) => isUpdated(seenState, it));
  const mentionUnread = mentions.unread.size > 0; // live set, so it tracks mark-read
  api.runtime.sendMessage({ type: "setDot", on: changed || mentionUnread }).catch(() => {});
}

// Quick-filter (cmd+f) match against a PR/issue node or a pin. Matches title,
// repo, #number and author so any of them can be typed.
function matchesSearch(o) {
  if (!searchQuery) return true;
  const repo = o.repository?.nameWithOwner ?? (o.owner ? `${o.owner}/${o.repo}` : "");
  const hay = `${o.title ?? ""} ${repo} #${o.number ?? ""} ${o.author?.login ?? ""}`.toLowerCase();
  return hay.includes(searchQuery);
}

// Repo options are derived from the repos actually present in the results, so
// the dropdown only ever offers repos you have something in.
function populateRepoOptions(data) {
  const repos = new Set();
  for (const cat of [...(data.prs ?? []), ...(data.issues ?? [])])
    for (const item of (cat.data?.nodes ?? []).filter(Boolean))
      if (item.repository) repos.add(item.repository.nameWithOwner);
  // Mentions live in the bell panel and aren't repo-filtered, so they don't
  // contribute repos here (an option that only hid categories would confuse).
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
  renderMentions();
  reflectUnreadToggle();
  const lists = $("lists");
  lists.innerHTML = "";

  // Pinned items of the active tab's type come first.
  lists.appendChild(renderPinned());

  const type = activeTab === "prs" ? "pr" : "issue";
  const categories = (activeTab === "prs" ? dashboard.prs : dashboard.issues) ?? [];
  const filtering = !!repoFilter || !!searchQuery || unreadOnly;
  for (const cat of categories) {
    let nodes = (cat.data?.nodes ?? []).filter(Boolean);
    if (repoFilter) nodes = nodes.filter((item) => item.repository?.nameWithOwner === repoFilter);
    if (searchQuery) nodes = nodes.filter(matchesSearch);
    if (unreadOnly) nodes = nodes.filter((item) => isUpdated(seenState, item));
    // Drop categories with no match while searching or showing unread-only, to
    // cut the noise (a repo filter still shows empty categories, as before).
    if ((searchQuery || unreadOnly) && nodes.length === 0) continue;
    // Override issueCount to the filtered count, but keep the true (possibly
    // capped) total when nothing is filtered.
    const data = filtering ? { issueCount: nodes.length, nodes } : cat.data;
    lists.appendChild(renderCategory({ ...cat, data }, type));
  }
  // Make a fully-filtered-away view explicit instead of showing a blank panel.
  if ((searchQuery || unreadOnly) && lists.childElementCount === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = searchQuery ? "No matches." : "Nothing unread here.";
    lists.appendChild(empty);
  }
  updateToolbarDot();
}

// "Pinned" section for the active tab — pinned PRs on the PRs tab, pinned
// issues on the Issues tab. Honors the repo filter.
function renderPinned() {
  const type = activeTab === "prs" ? "pr" : "issue";
  let items = pins.filter((p) => p.type === type);
  if (repoFilter) items = items.filter((p) => `${p.owner}/${p.repo}` === repoFilter);
  if (searchQuery) items = items.filter(matchesSearch);
  if (unreadOnly) {
    items = items.filter((p) => {
      const live = liveNodeFor(p);
      return live && isUpdated(seenState, live);
    });
  }
  items = items.slice().sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));

  // While filtering, an empty Pinned section is just noise — omit it.
  if ((searchQuery || unreadOnly) && items.length === 0) return document.createDocumentFragment();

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
  const reasons = live && isUpdated(seenState, live) ? changeSummary(seenState, live, dashboard?.login) : null;
  if (reasons) title.append(updatedDot(p.url, reasons));
  // pinStates carries the authoritative open/merged/closed state (the dashboard
  // is open-only, so `live` and `p` can only ever look "open").
  title.append(stateBadge(pinStates[p.url] ?? live ?? p, p.type));
  const text = document.createElement("span");
  text.className = "pr-title-text";
  text.textContent = p.title;
  title.append(text);
  if (live?.checks) title.append(checksBadge(live.checks, p.url));
  if (p.type === "pr") title.append(filesButton(p.url));
  if (p.type === "issue" && live?.linkedPr) title.append(linkedPrButton(live.linkedPr));
  title.append(jumpButton(p.url));
  if (live?.deployment) title.append(deployButton(live.deployment));

  const unpin = document.createElement("button");
  unpin.className = "unpin";
  unpin.title = "Unpin";
  unpin.setAttribute("aria-label", "Unpin");
  unpin.innerHTML = SVG.close;
  unpin.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    removePin(p); // storage.onChanged re-renders
  });
  title.append(unpin);

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  meta.append(`${p.owner}/${p.repo} #${p.number}`);
  if (reasons) meta.append(changeNote(reasons));

  a.append(title, meta);
  // Right-click offers unpin on every pinned row; a live node (open PRs you're
  // involved in) adds the draft/pipeline actions on top.
  attachContextMenu(a, live, p);
  return a;
}

// ---- mentions panel (the bell dropdown) ----
// Shows the most recent @-mentions, newest first, 4 at a time with "load more".
// The bell button carries a dot whenever any mention is unread.

// Mentions scoped to the selected repository — the dropdown mirrors the repo
// filter applied to the PR/issue lists. The items are already scoped server-side
// (see loadMentions); this guards the brief window before a refetch resolves.
function visibleMentions() {
  return repoFilter ? mentions.items.filter((m) => m.repo === repoFilter) : mentions.items;
}

// (Re)load the mentions panel scoped to the current repo filter. The search is
// scoped server-side via a `repo:` qualifier, so the panel shows that repo's
// mentions in full rather than whatever survives client-filtering the latest
// few. Called on filter change and after the initial seed when a filter is set.
async function loadMentions() {
  try {
    const res = await fetchMentions(null, MENTION_PAGE, repoFilter || null);
    mentions.items = res.mentions;
    mentions.cursor = res.cursor;
    mentions.hasMore = res.hasMore;
    mentions.error = null;
  } catch (e) {
    mentions.error = String(e?.message ?? e);
  }
  mentionsShown = MENTION_PAGE;
  renderMentions();
}

function renderMentions() {
  const wrap = $("notifications");
  wrap.innerHTML = "";

  // Bell dot: on whenever there's an unread mention (inbox signal, repo-agnostic).
  const dot = $("notif-count");
  const anyUnread = mentions.unread.size > 0;
  dot.hidden = !anyUnread;
  dot.title = anyUnread ? "Unread mentions" : "";

  const items = visibleMentions();
  const section = document.createElement("section");
  section.className = "category";
  const heading = document.createElement("h2");
  heading.append("Mentions");
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = items.length + (mentions.hasMore ? "+" : "");
  heading.append(" ", count);
  // "Mark all read" clears every unread mention, not just the listed ones — which
  // is what un-sticks the bell dot when its thread has no row here (see
  // clearAllMentionsUnread).
  if (anyUnread) {
    heading.classList.add("with-action");
    const all = document.createElement("button");
    all.className = "mark-all";
    all.textContent = "Mark all read";
    all.title = `Mark ${mentions.unread.size} unread mention${mentions.unread.size > 1 ? "s" : ""} as read`;
    all.addEventListener("click", (e) => {
      e.stopPropagation();
      markAllMentionsRead();
    });
    heading.append(all);
  }
  section.append(heading);

  if (mentions.error) {
    const e = document.createElement("p");
    e.className = "muted";
    e.textContent = `Couldn't load mentions (${mentions.error}).`;
    section.append(e);
    wrap.append(section);
    return;
  }
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    // When filtering, matching mentions may still be in unfetched pages — keep a
    // "load more" below so they can be dug up rather than dead-ending here.
    empty.textContent = repoFilter ? "No mentions in this repository." : "No mentions.";
    section.append(empty);
    if (!(repoFilter && mentions.hasMore)) {
      wrap.append(section);
      return;
    }
  }

  for (const m of items.slice(0, mentionsShown)) section.append(renderMentionRow(m));

  // "Load more" while there are hidden mentions already fetched, or more pages.
  if (mentionsShown < items.length || mentions.hasMore) {
    const more = document.createElement("button");
    more.className = "load-more";
    more.textContent = "Load more";
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      loadMoreMentions(more);
    });
    section.append(more);
  }

  wrap.append(section);
}

// Mark a mention read: clears its unread dot locally and tells the background
// to clear the notification thread on GitHub. No-op if it isn't unread.
function markMentionRead(url) {
  if (!mentions.unread.has(url)) return;
  mentions.unread.delete(url);
  // The background does the GitHub mark-read + cache update (so it persists and
  // survives the popup closing); we just update the in-memory UI here.
  api.runtime.sendMessage({ type: "markRead", id: mentions.threadByUrl.get(url), url }).catch(() => {});
  renderMentions();
  updateToolbarDot();
}

// Mark every unread mention read in one go. Driven off the unread set rather
// than the listed rows, so it also clears unread threads the panel has no row
// for — the stuck bell dot. The background does the GitHub side in one batch.
function markAllMentionsRead() {
  if (!mentions.unread.size) return;
  mentions.unread.clear();
  api.runtime.sendMessage({ type: "markAllRead" }).catch(() => {});
  renderMentions();
  updateToolbarDot();
}

// One-line preview starting at the @-mention of the viewer (so you see the part
// addressed to you), capped to ~16 words. Falls back to the text start.
function mentionSnippet(text, login) {
  if (!text) return "";
  let s = text;
  if (login) {
    const i = s.toLowerCase().indexOf("@" + login.toLowerCase());
    if (i > 0) s = s.slice(i);
  }
  const words = s.split(" ");
  return words.length > 16 ? words.slice(0, 16).join(" ") + "…" : s;
}

function renderMentionRow(m) {
  const a = document.createElement("a");
  a.className = "pr notif";
  a.href = m.url;
  a.rel = "noopener";
  // Open the item and scroll straight to where I'm @-mentioned (loading all
  // comments if needed), and mark it read. ⌘/Ctrl opens in a new tab.
  a.addEventListener("click", (e) => {
    if (e.button !== 0) return; // middle-click etc. → browser default
    e.preventDefault();
    markMentionRead(m.url);
    openAndJump(m.url, e.metaKey || e.ctrlKey, "mention");
  });

  const title = document.createElement("div");
  title.className = "pr-title";
  if (mentions.unread.has(m.url)) {
    // The unread dot is a button: click it to mark read without opening.
    const dot = document.createElement("button");
    dot.className = "notif-dot";
    dot.title = "Mark as read";
    dot.setAttribute("aria-label", "Mark as read");
    dot.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      markMentionRead(m.url);
    });
    title.append(dot);
  }
  const text = document.createElement("span");
  text.className = "pr-title-text";
  text.textContent = m.title;
  title.append(text);

  const snippetText = mentionSnippet(m.text, dashboard?.login);
  if (snippetText) {
    const snippet = document.createElement("div");
    snippet.className = "pr-snippet";
    snippet.textContent = snippetText;
    a.append(title, snippet);
  } else {
    a.append(title);
  }

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  const age = m.updatedAt ? ` · ${humanizeAge(Date.now() - new Date(m.updatedAt).getTime())}` : "";
  meta.textContent = `${m.repo}${age}`;
  a.append(meta);

  return a;
}

// Reveal another batch of mentions: show any already-fetched-but-hidden ones
// first, otherwise fetch the next page via the GraphQL cursor.
async function loadMoreMentions(btn) {
  if (mentionsShown < visibleMentions().length) {
    mentionsShown += MENTION_PAGE;
    renderMentions();
    return;
  }
  if (!mentions.hasMore) return;

  btn.disabled = true;
  btn.textContent = "Loading…";
  try {
    const next = await fetchMentions(mentions.cursor, MENTION_PAGE, repoFilter || null);
    mentions.cursor = next.cursor;
    mentions.hasMore = next.hasMore;
    const have = new Set(mentions.items.map((m) => m.url));
    mentions.items.push(...next.mentions.filter((m) => !have.has(m.url)));
    mentionsShown += MENTION_PAGE;
  } catch {
    // leave the list as-is; renderMentions restores the button below
  } finally {
    renderMentions();
  }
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
  const level = days < 1 ? "fresh" : days < 2 ? "ok" : days < 4 ? "warn" : "stale";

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
  // x (octicon-x, failing checks)
  x:
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"/></svg>',
  // dot-fill (pending checks)
  dot:
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z"/></svg>',
  // x (plain close, for unpin)
  close:
    '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z"/></svg>',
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

// Small icon button to the PR linked to an issue (one that would close it).
// The icon reflects the PR's state (open / draft / merged / closed).
function linkedPrButton(linked) {
  const s = STATE.pr[stateKey(linked, "pr")] ?? STATE.pr.OPEN;
  const btn = document.createElement("button");
  btn.className = `linked-pr ${s.level}`;
  btn.innerHTML = s.icon;
  btn.title = `${s.label} #${linked.number} — view`;
  btn.setAttribute("aria-label", `${s.label} #${linked.number}`);
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openExternal(linked.url, e.metaKey || e.ctrlKey);
  });
  return btn;
}

// Small external-link icon button to a PR's deployed environment.
function deployButton(dep) {
  const btn = document.createElement("button");
  btn.className = "deploy";
  btn.innerHTML = SVG.external;
  btn.title = dep.branch ? `Open deployment: ${dep.branch}` : "Open deployment";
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

  const updated = isUpdated(seenState, pr);
  const reasons = updated ? changeSummary(seenState, pr, dashboard?.login) : null;

  const title = document.createElement("div");
  title.className = "pr-title";
  if (updated) title.append(updatedDot(pr.url, reasons));
  title.append(stateBadge(pr, type));
  const text = document.createElement("span");
  text.className = "pr-title-text";
  text.textContent = pr.title;
  title.append(text);
  if (pr.requestedAt) title.append(ageBadge(pr.requestedAt));
  if (pr.checks) title.append(checksBadge(pr.checks, pr.url));
  if (type === "pr") title.append(filesButton(pr.url));
  if (type === "issue" && pr.linkedPr) title.append(linkedPrButton(pr.linkedPr));
  title.append(jumpButton(pr.url));
  if (pr.deployment) title.append(deployButton(pr.deployment));

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  const decision = pr.reviewDecision ? ` · ${DECISION_LABEL[pr.reviewDecision] ?? ""}` : "";
  meta.append(`${pr.repository.nameWithOwner} #${pr.number} · @${pr.author?.login ?? "?"}${decision}`);
  if (reasons) meta.append(changeNote(reasons));

  a.append(title, meta);
  // Right-click → pin/unpin on every row; PR rows also get draft/pipeline actions.
  attachContextMenu(a, pr);
  return a;
}

render();
