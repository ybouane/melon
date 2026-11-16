/**
 * Capability gating for the RPC bridge (PLAN.md §10 "capability-scoped"). Each workspace tool runs as its
 * own web origin (`melon://<kind>/` — terminal, editor, files, …). The engine relays that page's origin as
 * an UNFORGEABLE top-level field (surfaced to the Core as `x-melon-origin`; the renderer cannot spoof it —
 * `history.replaceState` cannot cross origins), so the Core can tell which tool made a call and restrict it
 * to the methods that tool legitimately needs — a compromised dependency inside, say, the editor pane
 * cannot read secrets or spawn terminals.
 *
 * Trust model: requests with NO tool identity (the native Swift shell, or the full first-party chrome UI
 * at `melon://app/`) are TRUSTED and get full access. A request that DOES carry a tool identity is
 * restricted to that tool's allowlist. An unknown tool gets only the COMMON read-only context: a new tool must be
 * added below before it can reach files, terminals or secrets.
 */
import type { RpcMethodName } from "@melon/rpc-protocol";

type Cap = RpcMethodName | RegExp;

// Methods every tool may call (read-only Space/profile/activity context).
const COMMON: Cap[] = [
  "spaces.get",
  "spaces.list",
  "spaces.open",
  "spaces.close",
  "spaces.saveLayout",
  "profiles.list",
  "ssh.hosts",
  "ssh.check",
  "activity.snapshot",
];

const TOOL_CAPS: Record<string, Cap[]> = {
  terminal: ["pty.create", "pty.resize", "pty.kill", "pty.list", "ssh.disconnect", "fs.read"],
  editor: [/^fs\./, /^lsp\./, /^search\./, /^git\./],
  files: [/^fs\./, /^git\./, /^search\./, "pty.create"],
  git: [/^git\./, /^fs\./],
  agents: [/^agents\./, /^secrets\./, /^fs\./, /^git\./, /^mcp\./, "search.files", "search.query"],
  notes: [/^notes\./, /^fs\./, /^search\./],
  tasks: [/^tasks\./],
  search: [/^search\./, /^fs\./],
  activity: [/^activity\./, /^agents\./],
  docs: [/^fs\./, /^search\./],
  logs: [/^fs\./, "activity.snapshot"],
  preview: [/^fs\./, "pty.create"],
  browser: [],
  // The studios edit pixels the shell hands them; they need nothing beyond the common Space context.
  screenshot: [],
  videostudio: [],
};

/**
 * Derive the calling tool from the engine-relayed origin (UNFORGEABLE) — a per-tool origin encodes the
 * tool as the host (`melon://terminal` → "terminal"). Host `app` (the trusted full chrome UI) → null.
 * Falls back to the forgeable Referer for the dev/TCP transport, which has no engine origin relay.
 * null = trusted/chrome.
 */
export function toolFromOrigin(origin?: string, referer?: string): string | null {
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.protocol === "melon:") return u.hostname && u.hostname !== "app" ? u.hostname : null;
    } catch {
      /* malformed — fall through to Referer */
    }
  }
  return toolFromReferer(referer);
}

/** Derive the calling tool from the forwarded Referer (the requesting page's URL). null = trusted/chrome. */
export function toolFromReferer(referer?: string): string | null {
  if (!referer) return null;
  try {
    const u = new URL(referer);
    // A per-tool origin encodes the tool as the host (melon://terminal/…).
    if (u.protocol === "melon:" && u.hostname && u.hostname !== "app") return u.hostname;
    return u.searchParams.get("tool") || null;
  } catch {
    return null;
  }
}

/** Is `method` permitted for the calling `tool`? (null tool = trusted → always true.) */
export function isAllowed(tool: string | null, method: string): boolean {
  if (!tool) return true; // native shell / full chrome UI — trusted
  const caps = Object.hasOwn(TOOL_CAPS, tool) ? TOOL_CAPS[tool] : undefined;
  if (COMMON.some((c) => match(c, method))) return true;
  return caps ? caps.some((c) => match(c, method)) : false; // unknown tool → common context only
}

function match(c: Cap, method: string): boolean {
  return typeof c === "string" ? c === method : c.test(method);
}
