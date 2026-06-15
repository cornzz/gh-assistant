// "Seen" tracking for the "what changed since I last looked" badges.
// We remember, per item URL, the `updatedAt` value we last acknowledged (i.e.
// the last time the user opened that PR/issue). An item counts as "updated"
// when its current `updatedAt` is newer than what we stored.
//
// Stored in storage.local (volatile, device-local — never sync this):
//   { initialized: true, seen: { [url]: updatedAtISO } }
// `initialized` lets us seed a baseline on first run so the whole dashboard
// isn't flagged as "new" the very first time.
const api = globalThis.browser ?? globalThis.chrome;
const SEEN_KEY = "lastSeenV1";

export function emptySeen() {
  return { initialized: false, seen: {} };
}

export async function getSeenState() {
  const { [SEEN_KEY]: s } = await api.storage.local.get(SEEN_KEY);
  if (!s || typeof s !== "object") return emptySeen();
  return { initialized: !!s.initialized, seen: s.seen ?? {} };
}

export async function saveSeenState(state) {
  await api.storage.local.set({ [SEEN_KEY]: state });
}

// Has `item` changed since the user last opened it? Brand-new items (no record)
// count as updated once a baseline exists, so a freshly-assigned PR is flagged.
export function isUpdated(state, item) {
  if (!state.initialized || !item?.url || !item.updatedAt) return false;
  const seen = state.seen[item.url];
  if (seen == null) return true;
  return new Date(item.updatedAt).getTime() > new Date(seen).getTime();
}
