// Pinned PRs & issues. Stored in storage.sync (tiny, identifier + title only)
// so pins follow the user across machines. See ROADMAP "Pin PRs & issues".
const api = globalThis.browser ?? globalThis.chrome;
const PINS_KEY = "pins";

// Stable identity for a pin / parsed item: "pr:owner/repo#123".
export function pinKey(p) {
  return `${p.type}:${p.owner}/${p.repo}#${p.number}`;
}

// Parse a github.com PR/issue URL into {owner, repo, type, number}, or null.
export function parseGithubItem(url) {
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)/.exec(url || "");
  if (!m) return null;
  return { owner: m[1], repo: m[2], type: m[3] === "pull" ? "pr" : "issue", number: Number(m[4]) };
}

export async function getPins() {
  const { [PINS_KEY]: pins } = await api.storage.sync.get(PINS_KEY);
  return pins ?? [];
}

async function setPins(pins) {
  await api.storage.sync.set({ [PINS_KEY]: pins });
}

export async function addPin(pin) {
  const pins = await getPins();
  const k = pinKey(pin);
  if (!pins.some((p) => pinKey(p) === k)) pins.push(pin);
  await setPins(pins);
}

export async function removePin(item) {
  const k = pinKey(item);
  await setPins((await getPins()).filter((p) => pinKey(p) !== k));
}
