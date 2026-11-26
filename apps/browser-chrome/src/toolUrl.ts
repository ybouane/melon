/**
 * Tool-tab URLs. Each Melon "tool" (terminal · agent · editor · files · screenshot · …) is a single
 * pane of THIS web app, opened as a native engine tab on its OWN ORIGIN — `melon://<kind>/?…params`.
 *
 * Per-tool origins give each tool an UNFORGEABLE identity: the engine relays the requesting page's
 * origin to the Core (which the page cannot spoof — `history.replaceState` can't cross origins), so the
 * Core gates capabilities on it (capabilities.ts). The tool kind is the URL HOST, not a `?tool=` query.
 *
 * In the dev/Vite host there are no per-origin `melon://` hosts (everything is one `http://127.0.0.1`
 * origin), so there we fall back to the legacy `?tool=<kind>` query form. `window.open(toolURL(...))`
 * from inside a tool routes to a NEW native tab (the engine turns window.open into a Melon tab).
 */

/** Tools that render as a single-pane native tab. The HOST of a `melon://<kind>/` tool URL. */
export const TOOL_KINDS = [
  "terminal",
  "agents",
  "editor",
  "files",
  "git",
  "notes",
  "tasks",
  "search",
  "activity",
  "screenshot",
  "videostudio",
  "preview",
  "docs",
  "logs",
] as const;

const TOOL_SET = new Set<string>(TOOL_KINDS);

/** Whether we're running on the portless `melon://` scheme (packaged app) vs dev http. */
function onMelonScheme(): boolean {
  return typeof window !== "undefined" && window.location.protocol === "melon:";
}

/** The modifier keys of the click (or key press) that asked to open something. */
export type OpenModifiers = { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; button?: number };

/** Open another tool page the way a link opens: in this tab by default (the editor and Files share one tab, moving
 *  between each other); ⌘-click (or a middle click) in a new tab; ⌥-click in a split beside this one (routed to the
 *  native shell through the melon:// console bridge). */
export function openToolPage(url: string, ev?: OpenModifiers | null): void {
  if (ev?.metaKey || ev?.ctrlKey || ev?.button === 1) {
    window.open(url, "_blank");
    return;
  }
  if (ev?.altKey) {
    console.log("__MELON_OPEN_SPLIT__" + url);
    return;
  }
  window.location.href = url;
}

export function toolURL(tool: string, params: Record<string, unknown> = {}): string {
  if (onMelonScheme()) {
    // Per-tool origin: the tool kind is the host. `melon://terminal/?spaceId=…&sid=…`.
    const u = new URL(`melon://${tool}/`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    }
    return u.toString();
  }
  // Dev/Vite single-origin host: encode the tool in the query.
  const base = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const u = new URL(base + "/");
  u.searchParams.set("tool", tool);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
  }
  return u.toString();
}

/** The tool kind this document is rendering, or null if it's the full dev-host chrome. */
export function currentTool(): string | null {
  if (typeof window === "undefined") return null;
  // Per-tool origin (packaged app): the host IS the tool (melon://terminal/ → "terminal").
  if (onMelonScheme()) {
    const host = window.location.hostname;
    return TOOL_SET.has(host) ? host : null;
  }
  // Dev host: the legacy ?tool= query.
  return new URLSearchParams(window.location.search).get("tool");
}

/** Whether this document is a single-pane tool tab (vs the full dev-host chrome). */
export function isSinglePane(): boolean {
  return currentTool() !== null;
}
