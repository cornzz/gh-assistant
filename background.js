// `chrome` works in both Chrome and Firefox; `browser` only exists in Firefox.
const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_ICON = { 48: "icon-48.png", 96: "icon-96.png" };
const SPINNER_FRAMES = [
  "spin-0.png", "spin-1.png", "spin-2.png", "spin-3.png",
  "spin-4.png", "spin-5.png", "spin-6.png", "spin-7.png",
];

// The toolbar button now opens the popup (manifest `default_popup`), so the old
// action.onClicked handler no longer fires. The popup asks us to run the loader
// via a message instead — that way the icon keeps spinning even after the popup
// closes.
api.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "loadAllComments" && msg.tabId != null) {
    spinAndLoad(msg.tabId);
  }
});

async function spinAndLoad(tabId) {
  // Spin the icon while comments load.
  let frame = 0;
  api.action.setIcon({ tabId, path: SPINNER_FRAMES[0] });
  const timer = setInterval(() => {
    frame = (frame + 1) % SPINNER_FRAMES.length;
    api.action.setIcon({ tabId, path: SPINNER_FRAMES[frame] });
  }, 120);

  try {
    // executeScript resolves once the injected promise resolves, i.e. when
    // there are no more "Load more" buttons left to click.
    await api.scripting.executeScript({ target: { tabId }, func: loadAllComments });
  } catch (e) {
    // e.g. the active tab isn't an injectable page — just restore the icon.
  } finally {
    clearInterval(timer);
    api.action.setIcon({ tabId, path: DEFAULT_ICON });
  }
}

// Injected into the page. Resolves only after the last "Load more" button is
// gone, so the background script knows when loading has finished.
function loadAllComments() {
  return new Promise((resolve) => {
    (function loop() {
      const loadMoreButton = document.querySelector(".ajax-pagination-btn");
      if (loadMoreButton) {
        loadMoreButton.click();
        setTimeout(loop, 1000); // Adjust timeout as needed
      } else {
        resolve();
      }
    })();
  });
}
