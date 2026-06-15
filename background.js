// `chrome` works in both Chrome and Firefox; `browser` only exists in Firefox.
const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_ICON = { 48: "icon-48.png", 96: "icon-96.png" };
const SPINNER_FRAMES = [
  "spin-0.png", "spin-1.png", "spin-2.png", "spin-3.png",
  "spin-4.png", "spin-5.png", "spin-6.png", "spin-7.png",
];

// ---- messages from the popup ----
api.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "openAndJump" && msg.url) {
    openAndJump(msg.url, !!msg.newTab);
  } else if (msg?.type === "setDot") {
    setNotificationDot(!!msg.on);
  }
});

// Navigate a tab to the PR/issue, wait for it to finish loading, then spin the
// icon and inject the load-all-comments + scroll-to-my-comment script. If the
// item is already open in the active tab, skip the navigation (no reload) and
// just scroll.
async function openAndJump(url, newTab) {
  if (!newTab) {
    const [active] = await api.tabs.query({ active: true, currentWindow: true });
    if (active?.id != null && itemKey(active.url) && itemKey(active.url) === itemKey(url)) {
      await spinAndJump(active.id);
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
  await spinAndJump(tabId);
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
async function spinAndJump(tabId) {
  let frame = 0;
  api.action.setIcon({ tabId, path: SPINNER_FRAMES[0] });
  const timer = setInterval(() => {
    frame = (frame + 1) % SPINNER_FRAMES.length;
    api.action.setIcon({ tabId, path: SPINNER_FRAMES[frame] });
  }, 120);

  // Page may use a different account than the API token; pass the token's login
  // as a fallback in case the page has no user-login meta.
  const { dashboardCacheV2 } = await api.storage.local.get("dashboardCacheV2");
  const fallbackLogin = dashboardCacheV2?.login ?? null;

  try {
    await api.scripting.executeScript({
      target: { tabId },
      func: loadAndScrollToMine,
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

// ---- notification dot (toolbar badge) ----
// Polls GitHub for unread notifications and shows a blue dot on the icon when
// there are any. MV3 service workers die when idle, so an alarm drives the poll.
const NOTIF_ALARM = "pollNotifications";
const POLL_MINUTES = 1;

async function setNotificationDot(on) {
  await api.action.setBadgeBackgroundColor({ color: "#2f81f7" });
  await api.action.setBadgeText({ text: on ? "●" : "" });
}

async function pollNotificationDot() {
  const { ghToken } = await api.storage.local.get("ghToken");
  if (!ghToken) {
    await setNotificationDot(false);
    return;
  }
  try {
    // Default /notifications returns only unread threads; one is enough to know.
    const res = await fetch("https://api.github.com/notifications?per_page=1", {
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) return; // transient/auth error — keep the previous state
    const list = await res.json();
    await setNotificationDot(Array.isArray(list) && list.length > 0);
  } catch {
    // offline — leave the dot as-is
  }
}

api.alarms.create(NOTIF_ALARM, { periodInMinutes: POLL_MINUTES });
api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === NOTIF_ALARM) pollNotificationDot();
});

// Poll immediately on startup/install so the dot isn't stale until the first alarm.
api.runtime.onStartup?.addListener(pollNotificationDot);
api.runtime.onInstalled?.addListener(pollNotificationDot);
pollNotificationDot();
