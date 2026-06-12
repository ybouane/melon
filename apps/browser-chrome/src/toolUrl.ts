/**
 * Tool-tab URLs. Each Melon "tool" (terminal · agent · editor · files · screenshot · …) is a single
 * pane of THIS web app, opened as a native engine tab at `http://<core-host>/?tool=<kind>&…params`.
 * The Core serves the app and upgrades the same origin to the RPC WebSocket, so a tool tab connects
 * straight back to its Core. `window.open(toolURL(...))` from inside a tool routes to a NEW native tab
 * (the engine turns window.open into a Melon tab), which is how a file click opens an editor tab.
 */
export function toolURL(tool: string, params: Record<string, unknown> = {}): string {
  const base = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const u = new URL(base + "/");
  u.searchParams.set("tool", tool);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
  }
  return u.toString();
}

/** Whether this document is a single-pane tool tab (vs the full dev-host chrome). */
export function isSinglePane(): boolean {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).has("tool");
}
