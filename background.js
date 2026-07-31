// `chrome` works in both Chrome and Firefox; `browser` only exists in Firefox.
import {
  fetchDashboard,
  clearDashboardCache,
  dashboardItems,
  readDashboardCache,
  clearMentionUnread,
  clearAllMentionsUnread,
} from "./github.js";
import { getSeenState, isUpdated } from "./seen.js";
import { getToken } from "./auth.js";
import { getRefreshMin, REFRESH_KEY } from "./settings.js";

const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_ICON = { 48: "icon-48.png", 96: "icon-96.png" };
// The loading spinner, drawn on an offscreen canvas at the angle given: a ~270°
// amber arc with rounded ends on the dark rounded-square icon background (same
// look as the old spin-*.png frames, but renderable at any rotation).
function spinnerIconData(angle) {
  const out = {};
  for (const size of [48, 96]) {
    const k = size / 96; // artwork is designed in a 96px box, then scaled
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#24292f";
    ctx.beginPath();
    ctx.roundRect(0, 0, size, size, 20 * k);
    ctx.fill();
    ctx.translate(size / 2, size / 2);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.lineWidth = 9 * k;
    ctx.lineCap = "round";
    ctx.strokeStyle = "#d29922";
    ctx.arc(0, 0, 26 * k, -Math.PI / 2, Math.PI); // 3/4 turn
    ctx.stroke();
    out[size] = ctx.getImageData(0, 0, size, size);
  }
  return out;
}

// ---- messages from the popup ----
api.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "openAndJump" && msg.url) {
    openAndJump(msg.url, !!msg.newTab, msg.target === "mention" ? "mention" : "mine");
  } else if (msg?.type === "setDot") {
    // The popup just recomputed the unread state (e.g. you dismissed a dot) —
    // mirror it on the icon instantly instead of waiting for the next sync.
    setIconDot(!!msg.on);
  } else if (msg?.type === "markRead" && msg.id) {
    // Update the cached unread list + clear the thread on GitHub, then refresh
    // the icon dot. Runs in the background so it survives the popup closing
    // (e.g. when you click a mention to open it).
    clearMentionUnread(msg.id, msg.url).then(refreshBadgeFromCache).catch(() => {});
  } else if (msg?.type === "markAllRead") {
    // "Mark all read" in the bell panel — one batched clear of every unread
    // mention (including any the panel had no row for).
    clearAllMentionsUnread().then(refreshBadgeFromCache).catch(() => {});
  }
});

// Navigate a tab to the PR/issue, wait for it to finish loading, then spin the
// icon and inject the load-all-comments + scroll-to-my-comment script. If the
// item is already open in the active tab, skip the navigation (no reload) and
// just scroll.
async function openAndJump(url, newTab, target = "mine") {
  if (!newTab) {
    const [active] = await api.tabs.query({ active: true, currentWindow: true });
    if (active?.id != null && itemKey(active.url) && itemKey(active.url) === itemKey(url)) {
      await spinAndJump(active.id, target);
      return;
    }
  }

  let tabId;
  if (newTab) {
    const tab = await api.tabs.create({ url });
    tabId = tab.id;
  } else {
    const [active] = await api.tabs.query({ active: true, currentWindow: true });
    if (active?.id != null) {
      tabId = active.id;
      await api.tabs.update(tabId, { url });
    } else {
      const tab = await api.tabs.create({ url });
      tabId = tab.id;
    }
  }
  await waitForComplete(tabId);
  await spinAndJump(tabId, target);
}

// Identity key for a github.com PR/issue URL ("pull:owner/repo#123"), or null.
function itemKey(url) {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)/.exec(url || "");
  return m ? `${m[3]}:${m[1]}/${m[2]}#${m[4]}` : null;
}

// Resolve once the tab reports it has finished loading (or a safety timeout).
function waitForComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      api.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    function listener(id, changeInfo) {
      if (id === tabId && changeInfo.status === "complete") finish();
    }
    api.tabs.onUpdated.addListener(listener);
    setTimeout(finish, timeoutMs);
  });
}

// Load every comment on the current PR/issue, then scroll to the user's last
// comment. The toolbar icon spins until the injected promise resolves (i.e.
// loading + scrolling finished), so it keeps spinning after the popup closes.
async function spinAndJump(tabId, target = "mine") {
  // Render the spinner on an offscreen canvas and rotate by a small angle each
  // tick, instead of cycling 8 pre-rendered PNGs. Many small steps read as a
  // smooth spin rather than a chunky 45°-per-frame jump.
  let angle = 0;
  api.action.setIcon({ tabId, imageData: spinnerIconData(angle) });
  const timer = setInterval(() => {
    angle += Math.PI / 7.5; // 24° per tick
    api.action.setIcon({ tabId, imageData: spinnerIconData(angle) });
  }, 60);

  // Page may use a different account than the API token; pass the token's login
  // as a fallback in case the page has no user-login meta.
  const cache = await readDashboardCache();
  const fallbackLogin = cache?.login ?? null;

  // "mine" → my last comment; "mention" → the last comment that @-mentions me.
  const func = target === "mention" ? loadAndScrollToMention : loadAndScrollToMine;
  try {
    await api.scripting.executeScript({
      target: { tabId },
      func,
      args: [fallbackLogin],
    });
  } catch (e) {
    // e.g. the active tab isn't an injectable page — just restore the icon.
  } finally {
    clearInterval(timer);
    await restoreIcon(tabId);
  }
}

// Injected into the page. Clicks every "Load more" until none remain, then
// scrolls to and highlights the last comment authored by the current user
// (covers both conversation comments and review comments shown on the page).
function loadAndScrollToMine(fallbackLogin) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return (async () => {
    // 1. Expand all paginated content (guard against a runaway loop). Scroll to
    // each "Load more" button as we click it so there's visible progress —
    // loading a long thread can otherwise sit silently for many seconds.
    for (let i = 0; i < 100; i++) {
      const btn = document.querySelector(".ajax-pagination-btn");
      if (!btn) break;
      btn.scrollIntoView({ behavior: "smooth", block: "center" });
      btn.click();
      await sleep(1000);
    }
    await sleep(400); // let the final batch render

    // 2. Who is logged in on this page?
    const login =
      document.querySelector('meta[name="user-login"]')?.content || fallbackLogin;
    if (!login) return;

    // 3. The last comment authored by me.
    const mine = Array.from(document.querySelectorAll("a.author")).filter(
      (a) => a.textContent.trim() === login
    );
    const last = mine[mine.length - 1];
    if (!last) return;

    const box =
      last.closest(
        ".timeline-comment, .js-comment-container, .review-comment, .TimelineItem"
      ) || last;
    box.scrollIntoView({ behavior: "smooth", block: "center" });

    // 4. Brief highlight so it's easy to spot after the jump.
    const prev = box.style.boxShadow;
    box.style.transition = "box-shadow 0.3s";
    box.style.boxShadow = "0 0 0 3px #2f81f7";
    setTimeout(() => { box.style.boxShadow = prev; }, 2200);
  })();
}

// Injected into the page. Loads all comments, then scrolls to and highlights the
// last place the current user is @-mentioned (a comment, review, or the body).
// Used when opening a mention from the bell panel.
function loadAndScrollToMention(fallbackLogin) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return (async () => {
    // 1. Expand all paginated content so the mention is on the page. Scroll to
    // each "Load more" button as we click it so there's visible progress —
    // loading a long thread can otherwise sit silently for many seconds.
    for (let i = 0; i < 100; i++) {
      const btn = document.querySelector(".ajax-pagination-btn");
      if (!btn) break;
      btn.scrollIntoView({ behavior: "smooth", block: "center" });
      btn.click();
      await sleep(1000);
    }
    await sleep(400);

    // 2. Who am I on this page?
    const login =
      document.querySelector('meta[name="user-login"]')?.content || fallbackLogin;
    if (!login) return;
    const me = login.toLowerCase();

    // 3. The last @-mention of me (mention links render as `@login`).
    const mentions = Array.from(document.querySelectorAll("a.user-mention")).filter(
      (a) => a.textContent.trim().replace(/^@/, "").toLowerCase() === me
    );
    const last = mentions[mentions.length - 1];
    if (!last) return; // not found in the rendered DOM — leave the page at the top

    last.scrollIntoView({ behavior: "smooth", block: "center" });

    // 4. Brief highlight on the mention itself.
    const prev = last.style.backgroundColor;
    last.style.transition = "background-color 0.3s";
    last.style.borderRadius = "3px";
    last.style.backgroundColor = "rgba(47, 129, 247, 0.4)";
    setTimeout(() => { last.style.backgroundColor = prev; }, 2400);
  })();
}

// ---- background sync + toolbar dot ----
// On a configurable interval we re-fetch the whole dashboard (which also warms
// the popup's cache so it opens instantly) and light a blue dot on the icon
// when something changed: a new/updated PR or issue since you last looked, or
// an unread mention. MV3 service workers die when idle, so an alarm — not
// setInterval — drives the poll.
const SYNC_ALARM = "syncDashboard";

// The "unread" indicator is a blue dot composited into the toolbar icon itself
// (via an offscreen canvas), not a text badge. A text badge always renders a
// rounded-rectangle pill — with a faint shadow even on a transparent background
// — which reads as a weird box under the dot; drawing onto the icon avoids it.
let dotOn = false;
let dotIconData = null; // { 48: ImageData, 96: ImageData }, built once and cached
const overriddenTabs = new Set(); // tabs given a per-tab icon by the jump spinner

// Build the dotted icon for each size once, then reuse it.
async function buildDotIcon() {
  if (dotIconData) return dotIconData;
  const out = {};
  for (const size of [48, 96]) {
    const blob = await (await fetch(api.runtime.getURL(`icon-${size}.png`))).blob();
    const bmp = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    // Shrink the artwork slightly (down + left) to free a top-right corner, then
    // hug the dot to the very corner so it reads as poking out above/beside the
    // icon rather than sitting inside it. (The canvas is fixed-size, so the dot
    // can't actually extend past the edge — making room is the only way.)
    const pad = size * 0.14;
    ctx.drawImage(bmp, 0, pad, size - pad, size - pad);
    // Top-right dot with a white halo, so it stays legible on any toolbar colour.
    const r = size * 0.22;
    const cx = size - r;
    const cy = r;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.fillStyle = "#ffffff"; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, r - size * 0.05, 0, 2 * Math.PI);
    ctx.fillStyle = "#2f81f7"; ctx.fill();
    out[size] = ctx.getImageData(0, 0, size, size);
  }
  dotIconData = out;
  return out;
}

// Switch the toolbar icon to the dotted or plain variant (globally). Tabs the
// jump spinner gave a per-tab icon are updated too — a per-tab icon shadows the
// global one, so otherwise they'd keep showing the stale icon until their next
// jump.
async function setIconDot(on) {
  dotOn = on;
  const dotted = on ? await buildDotIcon() : null;
  if (on) api.action.setIcon({ imageData: dotted });
  else api.action.setIcon({ path: DEFAULT_ICON });
  for (const tabId of overriddenTabs) {
    if (on) api.action.setIcon({ tabId, imageData: dotted });
    else api.action.setIcon({ tabId, path: DEFAULT_ICON });
  }
}

// Restore a tab's icon once its spinner stops, to the current dot state.
async function restoreIcon(tabId) {
  overriddenTabs.add(tabId);
  if (dotOn) api.action.setIcon({ tabId, imageData: await buildDotIcon() });
  else api.action.setIcon({ tabId, path: DEFAULT_ICON });
}

api.tabs.onRemoved?.addListener((tabId) => overriddenTabs.delete(tabId));

// Light the dot when something changed since you last looked (a new/updated PR
// or issue) or there's an unread mention. Only flag dashboard changes once a
// baseline exists (set on first popup open) — else the whole dashboard is "new".
async function updateBadge(data) {
  const seen = await getSeenState();
  const changed =
    seen.initialized && dashboardItems(data).some((it) => isUpdated(seen, it));
  const unreadMention = (data?.notifications?.unreadCount ?? 0) > 0;
  await setIconDot(changed || unreadMention);
}

// Recompute the dot from the cached dashboard (after a mark-read, no refetch).
async function refreshBadgeFromCache() {
  const data = await readDashboardCache();
  if (data) await updateBadge(data);
}

async function syncDashboard() {
  if (!(await getToken())) {
    await setIconDot(false);
    return;
  }
  try {
    const data = await fetchDashboard(); // also writes the popup cache
    await updateBadge(data);
  } catch (e) {
    if (e.message === "BAD_TOKEN") {
      await clearDashboardCache();
      await setIconDot(false);
    }
    // transient/offline error — leave the dot as-is
  }
}

// Create the sync alarm at the user's chosen period. Alarms persist across
// service-worker restarts, so we only (re)create it when it's missing or the
// period changed — re-creating on every wake-up would keep resetting its timer.
async function ensureAlarm() {
  const existing = await api.alarms.get(SYNC_ALARM);
  const min = await getRefreshMin();
  if (!existing || existing.periodInMinutes !== min) {
    await api.alarms.create(SYNC_ALARM, { periodInMinutes: min });
  }
}

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SYNC_ALARM) syncDashboard();
});

// Re-arm the alarm when the refresh interval setting changes.
api.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[REFRESH_KEY]) ensureAlarm();
});

// Sync immediately on startup/install so the dot/cache aren't stale until the
// first alarm; otherwise the persisted alarm handles the periodic refresh.
api.runtime.onStartup?.addListener(() => { ensureAlarm(); syncDashboard(); });
api.runtime.onInstalled?.addListener(() => { ensureAlarm(); syncDashboard(); });
api.action.setBadgeText?.({ text: "" }); // clear any leftover badge from the old text-badge dot
ensureAlarm();
