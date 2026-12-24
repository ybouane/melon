/**
 * Capability gating for the RPC bridge. Each workspace tool runs as its
 * own web origin (`melon://<kind>/` — terminal, editor, files, …). The engine relays that page's origin as
 * an UNFORGEABLE top-level field (surfaced to the Core as `x-melon-origin`; the renderer cannot spoof it —
 * `history.replaceState` cannot cross origins), so the Core can tell which tool made a call and restrict it
 * to the methods that tool legitimately needs — a compromised dependency inside, say, the editor pane
 * cannot read secrets or spawn terminals.
 *
 * Trust model: only requests with NO page behind them (the native shell on each platform) are TRUSTED and get full
 * access. Every `melon://` page, whatever its host, is restricted to its tool's allowlist. An unknown tool gets only the COMMON read-only context: a new tool must be
 * added below before it can reach files, terminals or secrets.
 */
import type { RpcMethodName } from "@melon/rpc-protocol";
import type { McpAccess } from "@melon/types";

type Cap = RpcMethodName | RegExp;

// Methods every tool may call: they read its Space, or make sure it's there. Nothing here changes anything.
const COMMON: Cap[] = ["spaces.get", "spaces.list", "spaces.open", "spaces.close", "profiles.list"];

// Looking at files, for a tool that shows them.
const READ_FILES: Cap[] = ["fs.tree", "fs.read", "fs.readBase64", "fs.readRange", "fs.stat", "fs.resolve"];

/**
 * What each tool calls, by name: a compromised page of one tool can do no more than that tool does. A pane that starts
 * calling something new adds it here (core/test/capabilities.test.ts reads the panes and says what is missing).
 */
const TOOL_CAPS: Record<string, Cap[]> = {
  terminal: ["pty.create", "pty.attach", "pty.resize", "pty.kill", "pty.list", "terminal.takeCommand", "ssh.disconnect", "fs.read"],
  editor: [...READ_FILES, "fs.write", "fs.mkdir", "fs.reveal", "fs.downloadLink", "fs.upload", "fs.uploadChunk", "lsp.open", "lsp.change", "lsp.close", "lsp.request", "search.files", "search.query", "search.find", "git.status", "git.diffDetail", "git.repoOf"],
  files: [
    ...READ_FILES, "fs.write", "fs.mkdir", "fs.rename", "fs.delete", "fs.copy", "fs.upload", "fs.uploadChunk", "fs.reveal", "fs.downloadLink",
    "fs.archiveStart", "fs.archiveRange", "fs.archiveDone", "fs.pickFolder", "fs.saveToFolder",
    "git.status", "git.ignored", "git.repoOf", "search.files", "search.find", "terminal.stageCommand",
  ],
  git: [
    "git.status", "git.repoOf", "git.diff", "git.diffDetail", "git.log", "git.branches", "git.ignored", "git.prList", "git.worktrees",
    "git.stage", "git.unstage", "git.discard", "git.commit", "git.checkout", "git.push", "git.pull", "git.prCreate",
    "git.worktreeAdd", "git.worktreeRemove", "git.worktreePrune", ...READ_FILES,
  ],
  agents: [
    "agents.authStatus", "agents.commandOutput", "agents.compact", "agents.defaults", "agents.detectModels", "agents.dispatch",
    "agents.draft", "agents.events", "agents.follow", "agents.fork", "agents.getMelonMcp", "agents.history",
    "agents.historyPage", "agents.importSession", "agents.interrupt", "agents.items", "agents.list", "agents.media",
    "agents.nativeSessions", "agents.permission", "agents.platforms", "agents.present", "agents.providerAction", "agents.queue",
    "agents.queued", "agents.readImage", "agents.release", "agents.respond", "agents.revert", "agents.searchSessions",
    "agents.sendMessage", "agents.setDraft", "agents.setEffort", "agents.setMelonMcp", "agents.setModel",
    "browser.savedReport",
    "agents.setPermission", "agents.start", "agents.stopTask", "agents.subscribe", "agents.takeOver", "agents.threads",
    "agents.unfollow", "agents.unsubscribe",
    "secrets.list", "secrets.set", "secrets.delete", ...READ_FILES, "fs.upload", "fs.uploadChunk", "fs.reveal",
    "git.status", "git.diffDetail", "git.log", "git.commit", "git.push", "git.prCreate", "git.repoOf", "git.branches",
    "search.files", "search.query", "remote.connectSpace", "terminal.stageCommand",
  ],
  notes: [
    "notes.close", "notes.create", "notes.list", "notes.markdown", "notes.open", "notes.push", "notes.read", "notes.remove", "notes.search", "notes.tree", "notes.updateNode",
    "tasks.create", ...READ_FILES, "search.files",
  ],
  // The day it shows, and what a task can link to: the names of notes and sessions, never what's in them.
  tasks: [/^tasks\./, "notes.tree", "agents.waiting", "fs.read"],
  search: ["search.query", "search.files", "search.find", ...READ_FILES],
  activity: ["activity.snapshot", "fs.read"],
  docs: READ_FILES,
  logs: [...READ_FILES, "activity.snapshot"],
  preview: READ_FILES,
  browser: [],
  // Settings ▸ Account & Sync (docs/CLOUD-CORE.md): the account, vault and sync calls. Never a workspace tool.
  settings: [/^cloud\./],
  // The studios edit pixels the shell hands them, and videos they are opened on.
  screenshot: [/^models\./, "fs.stat", "fs.readRange"],
  videostudio: [/^models\./, "fs.stat", "fs.readRange"],
};

/**
 * Derive the calling tool from the engine-relayed origin (UNFORGEABLE) — a per-tool origin encodes the
 * tool as the host (`melon://terminal` → "terminal"). `melon://app` is a page like any other: it once was the whole
 * chrome UI and trusted, which would have been a way out for a tool page that opens it.
 * Falls back to the forgeable Referer for the dev/TCP transport, which has no engine origin relay.
 * null = trusted/chrome.
 */
export function toolFromOrigin(origin?: string, referer?: string): string | null {
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.protocol === "melon:") return u.hostname || "unknown";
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
    if (u.protocol === "melon:" && u.hostname) return u.hostname;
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

/**
 * Which tools may see a Core event on their downlink (`GET /__melon/events`): the event goes to a tool that may call
 * the methods it reports on (terminal output to a tool that may run terminals, agent frames to one that may use
 * agents, file changes to one that may read files…). Space context goes to every tool; anything not
 * listed here (pairing requests, the server's status, privacy notices) only to the trusted shell.
 * Without this, a compromised page in any tool could watch terminals and agents.
 */
const EVENT_NEEDS: Array<[RegExp, RpcMethodName | RpcMethodName[] | null]> = [
  [/^(space\.updated|space\.removed|notify)$/, null],
  [/^activity\./, "activity.snapshot"],
  [/^pty\./, "pty.create"],
  [/^fs\./, "fs.read"],
  [/^git\./, "git.status"],
  [/^lsp\./, "lsp.open"],
  // (Not `agentMcp.*`: which programs may drive agents is asked and shown by the shell alone.)
  [/^agent\./, "agents.list"],
  // A terminal that gave up reconnecting starts again when its Space's connection comes back.
  [/^remote\.status$/, ["agents.list", "pty.create"]],
  [/^task\./, "tasks.list"],
  [/^notes\./, "notes.list"],
];

/** May `tool` receive the Core event `event`? (null tool = trusted → always.) */
export function eventAllowed(tool: string | null, event: string): boolean {
  if (!tool) return true;
  for (const [re, need] of EVENT_NEEDS) if (re.test(event)) return need === null || [need].flat().some((m) => isAllowed(tool, m));
  return false;
}

/** May `tool` see terminal streams (output) and write to them (input)? Only a tool that may run terminals. */
export function streamAllowed(tool: string | null): boolean {
  return isAllowed(tool, "pty.create");
}

function match(c: Cap, method: string): boolean {
  return typeof c === "string" ? c === method : c.test(method);
}

// ── MCP callers (docs/AGENT-SESSIONS.md §14.2) ────────────────────────────────────────────────────────────────────
// The third kind of caller: `mcp:<clientId>`, resolved from its token (or bound to one of Melon's own threads) before
// dispatch, never from anything the client sends. Its access level gates each MCP tool here; the tool handlers then
// call the agents RPCs as that caller. The Core socket is user-only, but any process of the user can reach it: a token
// gives identity and an access level, not a security boundary against the user's own processes.

/** Lowest first (T3 RuntimeMode order, plus read-only for clients). */
export const MCP_ACCESS_LEVELS: readonly McpAccess[] = ["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"];

export function isMcpAccess(v: unknown): v is McpAccess {
  return typeof v === "string" && (MCP_ACCESS_LEVELS as readonly string[]).includes(v);
}

export function mcpAccessRank(a: McpAccess): number {
  return MCP_ACCESS_LEVELS.indexOf(a);
}

/** The access a thread's permission mode amounts to (a Melon thread's own MCP session gets exactly this). Plan mode
 *  changes nothing until the plan is approved, so its session may only read. Unknown modes ask first. */
export function accessForPermissionMode(mode: string | undefined): McpAccess {
  switch (mode) {
    case "plan":
      return "read-only";
    case "acceptEdits":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    case "bypassPermissions":
      return "full-access";
    default:
      return "approval-required";
  }
}

/** The broadest permission mode a client with `access` may give a thread it launches when it names none (Full access
 *  is never picked for it: it has to ask for `bypassPermissions` by name). */
export function defaultPermissionModeFor(access: McpAccess): string {
  switch (access) {
    case "full-access":
    case "auto":
      return "auto";
    case "auto-accept-edits":
      return "acceptEdits";
    default:
      return "default";
  }
}

/** "The target cannot run with broader modes than yours" (T3): may `access` launch or send to a thread in `mode`? */
export function mcpModeWithin(mode: string | undefined, access: McpAccess): boolean {
  return mcpAccessRank(accessForPermissionMode(mode)) <= mcpAccessRank(access);
}

const R: McpAccess = "read-only";
const W: McpAccess = "approval-required";
const A: McpAccess = "auto";
const F: McpAccess = "full-access";
/** What each MCP tool needs (§14.4). Tools with a read and a write side list their read actions; `*` is the rest. */
export const MCP_TOOL_ACCESS: Record<string, McpAccess | Record<string, McpAccess>> = {
  melon_space_list: R,
  melon_thread_list: R,
  melon_thread_read: R,
  melon_thread_wait: R,
  melon_events: R,
  melon_today: R,
  melon_session_search: R,
  melon_thread_launch: W,
  melon_thread_send: W,
  melon_thread_interrupt: W,
  melon_thread_fork: W,
  melon_thread_handoff: W,
  melon_session_import: W,
  // Browser control (docs/BROWSER-MCP.md): the page can act with the person's logins, so it starts at Auto; script, the
  // person's own tabs and file: pages need Full access (checked in the tools).
  browser_tabs: A,
  browser_navigate: A,
  browser_snapshot: A,
  browser_act: A,
  browser_read: A,
  browser_screenshot: A,
  browser_wait: A,
  browser_problems: A,
  browser_report: A,
  browser_eval: F,
  melon_task: { list: R, "*": W },
  melon_queue: { list: R, read: R, "*": W },
  melon_pending_request: { list: R, read: R, "*": W },
};

/** The access an MCP tool (and action) needs; null = no such tool. */
export function mcpToolNeeds(tool: string, action?: string): McpAccess | null {
  const need = Object.hasOwn(MCP_TOOL_ACCESS, tool) ? MCP_TOOL_ACCESS[tool] : undefined;
  if (!need) return null;
  if (typeof need === "string") return need;
  return (action && Object.hasOwn(need, action) ? need[action] : need["*"]) ?? W;
}

/** May a caller with `access` (null = not paired yet) use `tool` / `action`? */
export function mcpAllowed(access: McpAccess | null, tool: string, action?: string): boolean {
  const need = mcpToolNeeds(tool, action);
  return !!access && !!need && mcpAccessRank(access) >= mcpAccessRank(need);
}

/** The receipt/turn `client` of an MCP caller. */
export const mcpCaller = (clientId: string): string => `mcp:${clientId}`;
