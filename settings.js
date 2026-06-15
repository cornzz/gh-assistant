// Small user settings shared by the popup and the background sync. Tiny, so it
// lives in storage.local alongside the other UI state (activeTab, repoFilter).
const api = globalThis.browser ?? globalThis.chrome;

export const REFRESH_KEY = "refreshIntervalMin";
// Slider stops, in minutes: 1m / 5m / 15m / 30m / 1h.
export const REFRESH_OPTIONS = [1, 5, 15, 30, 60];
export const DEFAULT_REFRESH_MIN = 5;

// How often the background sync re-fetches the dashboard, in minutes. Falls back
// to the default if unset or set to a value not on the slider.
export async function getRefreshMin() {
  const { [REFRESH_KEY]: v } = await api.storage.local.get(REFRESH_KEY);
  return REFRESH_OPTIONS.includes(v) ? v : DEFAULT_REFRESH_MIN;
}

export async function setRefreshMin(min) {
  await api.storage.local.set({ [REFRESH_KEY]: min });
}
