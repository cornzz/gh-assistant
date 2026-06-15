import { getToken, setToken, clearToken } from "./auth.js";
import { fetchDashboard } from "./github.js";

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

function show(view) {
  $("signin").hidden = view !== "signin";
  $("dashboard").hidden = view !== "dashboard";
}

async function render() {
  if (await getToken()) {
    show("dashboard");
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
  await clearToken();
  await render();
});

$("refresh").addEventListener("click", loadDashboard);

$("load-comments").addEventListener("click", async () => {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  // Fire-and-forget: the background script spins the toolbar icon and injects
  // the loader, so it keeps running even after this popup closes.
  api.runtime.sendMessage({ type: "loadAllComments", tabId: tab.id });
  window.close();
});

async function loadDashboard() {
  const lists = $("lists");
  const err = $("dash-error");
  err.hidden = true;
  lists.innerHTML = `<p class="muted">Loading…</p>`;
  try {
    const { login, categories } = await fetchDashboard();
    $("who").textContent = `@${login}`;
    lists.innerHTML = "";
    for (const cat of categories) lists.appendChild(renderCategory(cat));
  } catch (e) {
    if (e.message === "BAD_TOKEN") {
      // Token was revoked/invalid — drop it and bounce back to sign-in.
      await clearToken();
      await render();
      return;
    }
    lists.innerHTML = "";
    err.textContent = `Error: ${e.message}`;
    err.hidden = false;
  }
}

function renderCategory(cat) {
  const section = document.createElement("section");
  section.className = "category";

  const heading = document.createElement("h2");
  heading.append(cat.label);
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = cat.data.issueCount;
  heading.append(" ", count);
  section.append(heading);

  const nodes = cat.data.nodes.filter(Boolean);
  if (nodes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Nothing here.";
    section.append(empty);
    return section;
  }

  for (const pr of nodes) section.append(renderPr(pr));
  return section;
}

const DECISION_LABEL = {
  APPROVED: "✓ approved",
  CHANGES_REQUESTED: "● changes requested",
  REVIEW_REQUIRED: "review required",
};

function renderPr(pr) {
  const a = document.createElement("a");
  a.className = "pr";
  a.href = pr.url;
  a.target = "_blank";
  a.rel = "noopener";

  const title = document.createElement("div");
  title.className = "pr-title";
  if (pr.isDraft) {
    const draft = document.createElement("span");
    draft.className = "badge";
    draft.textContent = "draft";
    title.append(draft, " ");
  }
  title.append(pr.title);

  const meta = document.createElement("div");
  meta.className = "pr-meta";
  const decision = pr.reviewDecision ? ` · ${DECISION_LABEL[pr.reviewDecision] ?? ""}` : "";
  meta.textContent = `${pr.repository.nameWithOwner} #${pr.number} · @${pr.author?.login ?? "?"}${decision}`;

  a.append(title, meta);
  return a;
}

render();
