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

import type { useClient } from "@melon/client";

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
export type OpenModifiers = { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; button?: number };

/** Where a modified click opens, as on a web link in Arc: ⌘ (or a middle click) a background tab, ⌘⇧ a new tab in
 *  front, ⌥ a split, ⇧ a peek, ⌘⌥ Little Melon; none: here. */
export function openTarget(ev?: OpenModifiers | null): "here" | "bg" | "tab" | "split" | "peek" {
  if (!ev) return "here";
  const cmd = !!(ev.metaKey || ev.ctrlKey);
  if (ev.button === 1) return "bg";
  if (cmd && ev.altKey) return "peek";
  if (cmd) return ev.shiftKey ? "tab" : "bg";
  if (ev.altKey) return "split";
  if (ev.shiftKey) return "peek";
  return "here";
}

/** Open another tool page the way a link opens: in this tab by default (the editor and Files share one tab, moving
 *  between each other), elsewhere with a modifier (see openTarget). The shell reads `open=` off the URL. */
export function openToolPage(url: string, ev?: OpenModifiers | null): void {
  const target = openTarget(ev);
  if (target === "here") {
    window.location.href = url;
    return;
  }
  const u = new URL(url);
  u.searchParams.set("open", target);
  window.open(u.toString(), "_blank");
}

/** What the shell says about this page: the Space its tab is in and the theme. The engine relays it to the Core, which
 *  sets it in the page before any script runs; the page can't change it, and it's never in the URL. */
export interface PageContext {
  spaceId?: string;
  theme?: "light" | "dark";
  /** The language code the shell shows (docs/I18N.md). */
  language?: string;
}

export function pageContext(): PageContext | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { __melonContext?: PageContext }).__melonContext ?? null;
}

/** The Space this tool page works in. In the app, the tab's own Space (from the shell, never the URL: a URL can't open
 *  one Space's files in another); the dev host has no shell, so there the URL's `spaceId`. */
export function pageSpaceId(): string | null {
  if (onMelonScheme()) return pageContext()?.spaceId ?? null;
  return new URLSearchParams(typeof window === "undefined" ? "" : window.location.search).get("spaceId");
}

/** Query keys the shell supplies itself in the app (the tab's Space, the theme): never put in a tool URL there. */
const SHELL_KEYS = new Set(["spaceId", "theme"]);

export function toolURL(tool: string, params: Record<string, unknown> = {}): string {
  if (onMelonScheme()) {
    // Per-tool origin: the tool kind is the host. `melon://editor/?path=…`. The Space is the tab's, not the URL's.
    const u = new URL(`melon://${tool}/`);
    for (const [k, v] of Object.entries(params)) {
      if (SHELL_KEYS.has(k)) continue;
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

/** Open a terminal tab that runs `command`. The command is registered with the Core and the URL carries only a one-time
 *  ticket for it, so no address can make a terminal run anything. */
export async function openTerminalRunning(client: ReturnType<typeof useClient>, command: string, spaceId?: string | null): Promise<void> {
  const { ticket } = await client.call("pty.stageCommand", { command });
  window.open(toolURL("terminal", spaceId ? { spaceId, ticket } : { ticket }), "_blank");
}

/**
 * Keep what a tool page shows in its tab's URL (the folder Files is in, the file Git shows…), so a reload or a tab
 * restored after a restart opens it again: the shell saves the URL with the tab. `null`/`""` removes a key. Never a
 * new history entry (replaceState), and never the keys the shell supplies.
 */
export function keepInUrl(state: Record<string, string | number | null | undefined>): void {
  if (typeof window === "undefined") return;
  try {
    const u = new URL(window.location.href);
    for (const [k, v] of Object.entries(state)) {
      if (SHELL_KEYS.has(k)) continue;
      if (v === null || v === undefined || v === "") u.searchParams.delete(k);
      else u.searchParams.set(k, String(v));
    }
    if (u.href !== window.location.href) history.replaceState(history.state, "", u.href);
  } catch {
    /* not worth failing over */
  }
}

/** A query value of this page's URL as it opened (a restored tab's saved state). */
export function urlParam(key: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(key);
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
