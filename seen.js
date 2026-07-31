// "Seen" tracking for the "what changed since I last looked" badges.
// We remember, per item URL, a small *fingerprint* of the item at the time the
// user last acknowledged it (opened it, or dismissed its dot). An item counts as
// "updated" when its current `updatedAt` is newer than the stored one, and the
// stored fingerprint lets us say *what* changed (new comments, CI flipped, a
// review came in, new commits, draft↔ready).
//
// Stored in storage.local (volatile, device-local — never sync this):
//   { initialized: true, seen: { [url]: fingerprint } }
// `initialized` lets us seed a baseline on first run so the whole dashboard
// isn't flagged as "new" the very first time.
const api = globalThis.browser ?? globalThis.chrome;
const SEEN_KEY = "lastSeenV3"; // fingerprint now includes assignees — reseed baseline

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

// The timestamp an acknowledgement pins: the newest thing we know about the item.
// Usually that's `updatedAt` — but GitHub doesn't bump `updatedAt` for every
// timeline event (label and assignee changes notably don't), so an attributed
// event can sit *ahead* of it. Record the later of the two, or clearing the dot
// wouldn't stick: isUpdated would keep comparing that event against a watermark
// it can never reach.
export function seenAt(item) {
  const updated = item?.updatedAt ?? null;
  const change = item?.changedByOthersAt ?? null;
  if (!updated || !change) return updated ?? change;
  return new Date(change).getTime() > new Date(updated).getTime() ? change : updated;
}

// A small snapshot of the diffable fields, recorded when the user acknowledges
// an item. PRs carry them all; issues only have updatedAt + comments (the rest
// come back null and simply never diff).
export function fingerprint(item) {
  return {
    updatedAt: seenAt(item),
    comments: item?.commentCount ?? null,
    assignees: item?.assigneeLogins ?? [],
    isDraft: item?.isDraft ?? null,
    reviewDecision: item?.reviewDecision ?? null,
    checks: item?.checks ?? null,
    headSha: item?.headSha ?? null,
  };
}

// A record may be a bare ISO string (pre-V2 leftover) or a fingerprint object.
function recordUpdatedAt(rec) {
  return typeof rec === "string" ? rec : rec?.updatedAt ?? null;
}

// When did this item last change in a way worth flagging? Your own comments,
// pushes and state changes bump `updatedAt` just like anyone else's, and being
// notified about your own work is noise — so prefer the newest change made by
// *someone else* whenever the fetch could attribute one (github.js
// attachActivity supplies both fields).
//
// Returns null for "nothing here but your own work", or an ISO timestamp to diff
// against the stored one. Falls back to `updatedAt` — the old, attribution-free
// behaviour — whenever we can't be sure, so a real change is never swallowed.
function changedAt(item, prev) {
  if (item.changedByOthersAt) return item.changedByOthersAt;
  // Every change we could attribute was yours. `attributedFrom` is set only when
  // the fetched window was full, i.e. someone else's older change may sit outside
  // it — then trust "all yours" only while the window reaches back to your last
  // look, and fall back rather than hide something you've never seen.
  const from = item.attributedFrom;
  if (from && (!prev || new Date(from).getTime() > new Date(prev).getTime())) {
    return item.updatedAt ?? null;
  }
  return null;
}

// A pipeline going red is nobody's personal action, so it counts as a change
// even on an item you're the only one touching — pushing a commit that then
// fails its checks would otherwise stay silent. Only the flip *into* failure
// counts; CI turning green on your own push isn't news.
const CHECKS_FAILED = new Set(["FAILURE", "ERROR"]);
function brokeSinceSeen(rec, item) {
  if (!rec || typeof rec === "string") return false; // no fingerprint to diff
  return CHECKS_FAILED.has(item.checks) && !CHECKS_FAILED.has(rec.checks);
}

// Has `item` changed since the user last acknowledged it? Brand-new items (no
// record) count as updated once a baseline exists, so a freshly-assigned PR is
// flagged — unless the only thing that ever happened to it was yours (a PR you
// just opened shouldn't announce itself).
export function isUpdated(state, item) {
  if (!state.initialized || !item?.url || !item.updatedAt) return false;
  const rec = state.seen[item.url];
  if (brokeSinceSeen(rec, item)) return true;
  const prev = rec == null ? null : recordUpdatedAt(rec);
  const at = changedAt(item, prev);
  if (!at) return false;
  if (!prev) return true; // first sighting, and it wasn't (only) you
  return new Date(at).getTime() > new Date(prev).getTime();
}

const REVIEW_LABEL = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
};
const CHECK_LABEL = {
  SUCCESS: "CI passing",
  FAILURE: "CI failing",
  ERROR: "CI failing",
  PENDING: "CI running",
  EXPECTED: "CI running",
};

// Short, human reasons describing what changed since the stored fingerprint, in
// rough order of interest. Falls back to a generic ["updated"] when something
// moved but we can't pin down what; ["new"] for items with no prior record.
export function changeSummary(state, item, login) {
  const rec = state?.seen?.[item?.url];
  if (rec == null) return ["new"];
  if (typeof rec === "string") return ["updated"]; // pre-fingerprint record — nothing to diff

  const reasons = [];

  // Assignment, phrased relative to you when you're the one added/removed.
  const prevA = new Set(rec.assignees ?? []);
  const curA = new Set(item.assigneeLogins ?? []);
  const added = [...curA].filter((l) => !prevA.has(l));
  const removed = [...prevA].filter((l) => !curA.has(l));
  if (login && added.includes(login)) reasons.push("assigned to you");
  else if (login && removed.includes(login)) reasons.push("unassigned from you");
  else if (added.length || removed.length) reasons.push("assignees changed");

  const dc = (item.commentCount ?? 0) - (rec.comments ?? 0);
  if (dc > 0) reasons.push(`${dc} new comment${dc > 1 ? "s" : ""}`);

  if (item.headSha && rec.headSha && item.headSha !== rec.headSha) reasons.push("new commits");

  if (item.reviewDecision !== rec.reviewDecision && REVIEW_LABEL[item.reviewDecision])
    reasons.push(REVIEW_LABEL[item.reviewDecision]);

  if (item.checks !== rec.checks && CHECK_LABEL[item.checks])
    reasons.push(CHECK_LABEL[item.checks]);

  if (item.isDraft != null && rec.isDraft != null && item.isDraft !== rec.isDraft)
    reasons.push(item.isDraft ? "converted to draft" : "marked ready");

  return reasons.length ? reasons : ["updated"];
}
