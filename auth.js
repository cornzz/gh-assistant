// Token storage. PAT for now; this is the single swap-in point for OAuth later
// (device flow would just populate the same `ghToken` key).
const api = globalThis.browser ?? globalThis.chrome;

export async function getToken() {
  const { ghToken } = await api.storage.local.get("ghToken");
  return ghToken ?? null;
}

export async function setToken(token) {
  await api.storage.local.set({ ghToken: token });
}

export async function clearToken() {
  await api.storage.local.remove("ghToken");
}
