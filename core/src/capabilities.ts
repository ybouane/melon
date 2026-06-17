/**
 * Capability gating for the RPC bridge (PLAN.md §10 "capability-scoped"). Each workspace tool runs as a
 * web page (`melon://app/?tool=<kind>` today; ideally a per-tool origin `melon://<kind>/` for an
 * UNFORGEABLE identity — see the architecture note). The engine forwards the page's `Referer`, so the
 * Core can tell which tool made a call and restrict it to the methods that tool legitimately needs — so a
 * compromised dependency inside, say, the editor pane cannot read secrets or spawn terminals.
 *
 * Trust model: requests with NO tool identity (the native Swift shell, or the full first-party chrome UI
 * which loads `melon://app/` without `?tool`) are TRUSTED and get full access. A request that DOES carry a
 * tool identity is restricted to that tool's allowlist. Unknown tools fail OPEN (forward-compat — a new
 * tool is never broken by an out-of-date allowlist here); only KNOWN tools are enforced.
 */
import type { RpcMethodName } from "@melon/rpc-protocol";

type Cap = RpcMethodName | RegExp;

// Methods every tool may call (read-only Space/profile/activity context).
const COMMON: Cap[] = [
  "spaces.get", "spaces.list", "spaces.open", "spaces.close", "spaces.saveLayout",
  "profiles.list", "ssh.hosts", "ssh.check", "activity.snapshot",
];

const TOOL_CAPS: Record<string, Cap[]> = {
  terminal: ["pty.create", "pty.resize", "pty.kill", "pty.list", "ssh.disconnect", "fs.read"],
  editor:   [/^fs\./, /^lsp\./, /^search\./, /^git\./],
  files:    [/^fs\./, /^git\./, /^search\./, "pty.create"],
  git:      [/^git\./, /^fs\./],
  agents:   [/^agents\./, /^secrets\./, /^fs\./, /^git\./, /^mcp\./, "search.files", "search.query"],
  notes:    [/^notes\./, /^fs\./, /^search\./],
  tasks:    [/^tasks\./],
  search:   [/^search\./, /^fs\./],
  activity: [/^activity\./, /^agents\./],
  docs:     [/^fs\./, /^search\./],
  logs:     [/^fs\./, "activity.snapshot"],
  preview:  [/^fs\./, "pty.create"],
};

/** Derive the calling tool from the forwarded Referer (the requesting page's URL). null = trusted/chrome. */
export function toolFromReferer(referer?: string): string | null {
  if (!referer) return null;
  try {
    const u = new URL(referer);
    // Future-proof: a per-tool origin encodes the tool as the host (melon://terminal/…).
    if (u.protocol === "melon:" && u.hostname && u.hostname !== "app") return u.hostname;
    return u.searchParams.get("tool") || null;
  } catch {
    return null;
  }
}

/** Is `method` permitted for the calling `tool`? (null tool = trusted → always true.) */
export function isAllowed(tool: string | null, method: string): boolean {
  if (!tool) return true; // native shell / full chrome UI — trusted
  const caps = TOOL_CAPS[tool];
  if (!caps) return true; // unknown tool → don't break it
  if (COMMON.some((c) => match(c, method))) return true;
  return caps.some((c) => match(c, method));
}

function match(c: Cap, method: string): boolean {
  return typeof c === "string" ? c === method : c.test(method);
}
