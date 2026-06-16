// `chrome` works in both Chrome and Firefox; `browser` only exists in Firefox.
import { fetchDashboard, clearDashboardCache, dashboardItems, readDashboardCache, clearMentionUnread } from "./github.js";
import { getSeenState, isUpdated } from "./seen.js";
import { getToken } from "./auth.js";
import { getRefreshMin, REFRESH_KEY } from "./settings.js";

const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_ICON = { 48: "icon-48.png", 96: "icon-96.png" };
const SPINNER_FRAMES = [
  "spin-0.png", "spin-1.png", "spin-2.png", "spin-3.png",
  "spin-4.png", "spin-5.png", "spin-6.png", "spin-7.png",
];

// ---- messages from the popup ----
api.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "openAndJump" && msg.url) {
    openAndJump(msg.url, !!msg.newTab, msg.target === "mention" ? "mention" : "mine");
  } else if (msg?.type === "setDot") {
    // The popup just recomputed the unread state (e.g. you dismissed a dot) —
    // mirror it on the icon instantly instead of waiting for the next sync.
    setBadgeDot(!!msg.on);
  } else if (msg?.type === "markRead" && msg.id) {
    // Update the cached unread list + clear the thread on GitHub, then refresh
    // the icon dot. Runs in the background so it survives the popup closing
    // (e.g. when you click a mention to open it).
    clearMentionUnread(msg.id, msg.url).then(refreshBadgeFromCache).catch(() => {});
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
  let frame = 0;
  api.action.setIcon({ tabId, path: SPINNER_FRAMES[0] });
  const timer = setInterval(() => {
    frame = (frame + 1) % SPINNER_FRAMES.length;
    api.action.setIcon({ tabId, path: SPINNER_FRAMES[frame] });
  }, 120);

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
    api.action.setIcon({ tabId, path: DEFAULT_ICON });
  }
}

// Injected into the page. Clicks every "Load more" until none remain, then
// scrolls to and highlights the last comment authored by the current user
// (covers both conversation comments and review comments shown on the page).
function loadAndScrollToMine(fallbackLogin) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return (async () => {
    // 1. Expand all paginated content (guard against a runaway loop).
    for (let i = 0; i < 100; i++) {
      const btn = document.querySelector(".ajax-pagination-btn");
      if (!btn) break;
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
    // 1. Expand all paginated content so the mention is on the page.
    for (let i = 0; i < 100; i++) {
      const btn = document.querySelector(".ajax-pagination-btn");
      if (!btn) break;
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

async function setBadgeDot(on) {
  await api.action.setBadgeText({ text: on ? "●" : "" });
  if (!on) return;
  // The "●" glyph otherwise renders in the default (dark) text colour on a
  // coloured pill — looking like a black dot. Make the badge background
  // transparent and colour the glyph itself blue so it reads as a clean dot.
  await api.action.setBadgeBackgroundColor({ color: [0, 0, 0, 0] });
  await api.action.setBadgeTextColor?.({ color: "#2f81f7" });
}

// Light the dot when something changed since you last looked (a new/updated PR
// or issue) or there's an unread mention. Only flag dashboard changes once a
// baseline exists (set on first popup open) — else the whole dashboard is "new".
async function updateBadge(data) {
  const seen = await getSeenState();
  const changed =
    seen.initialized && dashboardItems(data).some((it) => isUpdated(seen, it));
  const unreadMention = (data?.notifications?.unreadCount ?? 0) > 0;
  await setBadgeDot(changed || unreadMention);
}

// Recompute the dot from the cached dashboard (after a mark-read, no refetch).
async function refreshBadgeFromCache() {
  const data = await readDashboardCache();
  if (data) await updateBadge(data);
}

async function syncDashboard() {
  if (!(await getToken())) {
    await setBadgeDot(false);
    return;
  }
  try {
    const data = await fetchDashboard(); // also writes the popup cache
    await updateBadge(data);
  } catch (e) {
    if (e.message === "BAD_TOKEN") {
      await clearDashboardCache();
      await setBadgeDot(false);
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
ensureAlarm();
