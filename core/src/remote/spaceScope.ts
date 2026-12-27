/**
 * Space-restricted device principals (Melon Mobile). A device paired through a Space grant may only touch the
 * Spaces on its device row. For such a principal:
 *   - every method must name an allowed Space: `params.spaceId`, `params.id` for `spaces.*`, or a resource that
 *     belongs to one (terminal `id`, agent `runId`); unknown resources are denied, never guessed;
 *   - a small allowlist of Space-less methods is let through (`NO_SPACE_ALLOW`); everything else is denied;
 *   - listings (`spaces.list`, `agents.list`, `pty.list`) are filtered to the allowed Spaces;
 *   - file paths are confined to the Space root (lexically, and through realpath for local folders);
 *   - events and PTY stream frames are delivered only when they belong to an allowed Space.
 * Unrestricted principals (every pairing made before grants existed) never reach this code.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { RpcError } from "@melon/rpc-protocol";
import type { Space, SpaceId } from "@melon/types";
import type { CoreContext } from "../ctx.js";

/** Methods that target no Space and are harmless for a restricted device. */
export const NO_SPACE_ALLOW: ReadonlySet<string> = new Set([
  "remote.info",
  "agents.models",
  // The new-thread defaults (model ids and effort levels per provider).
  "agents.defaults",
  // The server's current signed addresses (no secrets): a device admitted through a grant must learn a new tunnel name
  // over its own session, like any other device.
  "remote.endpoint",
  // Account access: an account device may read it and narrow it (turning "Available on all my devices" off); the handler
  // enforces what each device may change.
  "account.access.get",
  "account.access.set",
  "account.access.remove",
  "account.access.clear",
]);

/** Never callable by a restricted device, even with an allowed Space. */
const DENY =
  /^(secrets|ssh|profiles|activity|remote)\.|^spaces\.(create|delete|reorder)$|^fs\.reveal$|^git\.worktree(Add|Remove|Prune)$/;

/** `spaces.update` fields a restricted device may change (cosmetic + pins; never folder, profile or sync). */
export const SPACE_PATCH_ALLOW = new Set(["name", "icon", "accent", "accent2", "background", "pinned"]);

/** Methods whose Space is `params.id`. */
const SPACE_BY_ID = /^spaces\.(get|update|open|close|saveLayout)$/;
/** Methods whose Space is the owning Space of the terminal `params.id`. */
const PTY_BY_ID = /^pty\.(attach|resize|kill)$/;
/** `agents.*` methods whose handler acts on `spaceId`: they need one, whatever else they carry. */
const AGENTS_BY_SPACE = /^agents\.(start|nativeSessions|searchSessions|importSession|subscribeSpace|unsubscribeSpace|platforms|authStatus|providerAction|detectModels)$/;

const denied = (method: string, why = "not allowed for this device"): RpcError =>
  new RpcError("permission_denied", `${method}: ${why}`);

/** The Space an agent run belongs to, or undefined when this Core doesn't know the run. */
export function runSpace(ctx: CoreContext, runId: string): string | undefined {
  const local = ctx.runtime.agentRuns.get(runId)?.spaceId as string | undefined;
  if (local) return local;
  const mapped = ctx.runtime.runSpaces.get(runId);
  if (mapped) return mapped;
  try {
    const db = ctx.getDb();
    const row = (db?.prepare("SELECT space_id FROM ag_threads WHERE thread_id=?").get(runId) ??
      db?.prepare("SELECT space_id FROM agent_sessions WHERE run_id=?").get(runId)) as { space_id: string } | undefined;
    return row?.space_id;
  } catch {
    return undefined;
  }
}

/** The Space an event belongs to (null when it belongs to none: never delivered to a restricted device). */
export function eventSpace(ctx: CoreContext, event: string, payload: any): string | null {
  if (!payload || typeof payload !== "object") return null;
  switch (event) {
    case "space.updated":
      return payload.space?.id ?? null;
    case "space.removed":
      return payload.id ?? null;
    case "agent.updated":
      return payload.run?.spaceId ?? null;
    case "agent.event":
      return typeof payload.runId === "string" ? (runSpace(ctx, payload.runId) ?? null) : null;
    case "agent.thread":
    case "agent.live":
    case "agent.commandOutput":
    case "agent.resync":
    case "agent.draft":
      return typeof payload.threadId === "string" ? (runSpace(ctx, payload.threadId) ?? null) : null;
    case "agent.shell":
      return payload.summary?.spaceId ?? null;
    case "fs.changed":
    case "git.changed":
    case "lsp.diagnostics":
    case "lsp.status":
    case "pty.status":
    case "pty.exited":
    case "pty.resized":
    case "notes.changed":
    case "task.updated":
    case "notify":
      return typeof payload.spaceId === "string" ? payload.spaceId : null;
    default:
      return null; // activity.updated, ssh.*, remote.status, anything new: not for restricted devices
  }
}

/** Confine one Space-relative (or absolute) path to the Space root. Throws permission_denied on escape. */
export function confinePath(space: Space, root: string, rel: unknown, method: string): void {
  if (rel === undefined || rel === null || rel === "") return;
  if (typeof rel !== "string" || rel.includes("\0")) throw denied(method, "bad path");
  const hosted = !!(space.folder?.ssh || space.folder?.environmentId);
  // `~` is the home directory to whatever opens the path (ctx.resolveInSpace), never a folder named `~` in the Space.
  const home = rel === "~" || rel.startsWith("~/");
  if (hosted) {
    // A path on another machine: lexical confinement only (the host resolves it).
    const r = posix.normalize(root).replace(/\/+$/, "") || "/";
    const abs = rel.startsWith("/") || home ? posix.normalize(rel) : posix.normalize(posix.join(r, rel));
    if (r.startsWith("~") && rel.startsWith("/")) throw denied(method, "path escapes Space folder");
    if (abs !== r && !abs.startsWith(r === "/" ? "/" : r + "/")) throw denied(method, "path escapes Space folder");
    return;
  }
  const r = resolve(root);
  const path = home ? join(homedir(), rel.slice(2)) : rel;
  const abs = isAbsolute(path) ? resolve(path) : resolve(r, path);
  const inside = (p: string, base: string): boolean => p === base || p.startsWith(base.endsWith(sep) ? base : base + sep);
  if (!inside(abs, r)) throw denied(method, "path escapes Space folder");
  // Symlinks: the nearest existing ancestor must resolve inside the real root.
  let realRoot: string;
  try {
    realRoot = realpathSync(r);
  } catch {
    return; // the root itself is missing: the handler fails on its own
  }
  let probe = abs;
  for (;;) {
    try {
      const real = realpathSync(probe);
      if (!inside(real, realRoot)) throw denied(method, "path escapes Space folder");
      return;
    } catch (e) {
      if (e instanceof RpcError) throw e;
      const up = dirname(probe);
      if (up === probe) return;
      probe = up;
    }
  }
}

function pathsOf(method: string, params: any): unknown[] {
  if (!params || typeof params !== "object") return [];
  // Another repository than the Space folder's: it, and every path in the call taken from it, stay inside the Space.
  if (method.startsWith("git.") && params.repo !== undefined && params.repo !== null && params.repo !== "") {
    const repo = params.repo;
    if (typeof repo !== "string") return [42];
    const inner = pathsOf(method, { ...params, repo: undefined });
    return [repo, ...inner.map((p) => (typeof p === "string" && !p.startsWith("/") ? posix.join(repo, p) : p))];
  }
  if (method === "git.repoOf") return [params.path];
  if (method === "search.find" || method === "search.grep" || method === "search.types") return [params.dir];
  if (method.startsWith("fs.")) {
    if (params.paths !== undefined && !Array.isArray(params.paths)) return [42];
    return [params.path, params.dir, params.from, params.to, ...(params.paths ?? [])];
  }
  if (method.startsWith("lsp.")) return [params.path];
  if (method === "git.diff" || method === "git.diffDetail") return [params.path];
  if (/^git\.(stage|unstage|discard|commit|ignored)$/.test(method)) {
    const ps = params.paths;
    if (ps !== undefined && !Array.isArray(ps)) return [42]; // malformed: rejected as a bad path
    return ps ?? [];
  }
  if (method === "pty.create") return [params.cwd];
  // Where `git worktree add` puts the checkout, when the caller says.
  if (method === "git.worktreeAdd") return [params.path];
  if (method === "agents.readImage") return [params.path];
  if (method.startsWith("agents.")) {
    const lists = [params.attachments, params.request?.attachments, params.request?.contextFiles];
    if (lists.some((l) => l !== undefined && l !== null && !Array.isArray(l))) return [42];
    const [attached = [], requested = [], context = []] = lists.map((l) => l ?? []);
    // The folder a new session runs in: held to the Space's folder like any path.
    const folder = method === "agents.start" && params.request?.cwd && params.request.cwd !== "." ? [params.request.cwd] : [];
    return [...folder, ...[...attached, ...requested].map((a: any) => a?.path), ...context];
  }
  return [];
}

/** Hold every file path a call names to the folder of Space `spaceId`. */
export async function confineCall(ctx: CoreContext, spaceId: string, method: string, params: any): Promise<void> {
  const paths = pathsOf(method, params);
  if (!paths.some((p) => p !== undefined && p !== null && p !== "")) return;
  const space = await ctx.store.getSpace(spaceId as SpaceId);
  if (!space) throw new RpcError("not_found", `space not found: ${spaceId}`);
  let root = ctx.spaceRoot(space);
  if (method === "agents.readImage") {
    const run = ctx.runtime.agentRuns.get(params.runId);
    if (run?.cwd) root = run.cwd;
  }
  for (const p of paths) confinePath(space, root, p, method);
}

/**
 * Authorize a call by a Space-restricted principal. Resolves to the target Space id (or null for an allowlisted
 * Space-less method). Throws permission_denied otherwise.
 */
export async function authorizeSpaceCall(
  ctx: CoreContext,
  allowed: readonly string[],
  method: string,
  params: any,
  scopes?: readonly string[],
): Promise<string | null> {
  if (DENY.test(method) && !NO_SPACE_ALLOW.has(method)) throw denied(method);
  if (NO_SPACE_ALLOW.has(method)) return null;
  if (method === "spaces.list") return null; // filtered on the way out
  if (method === "agents.list" && !params?.spaceId) return null; // filtered on the way out
  if (method === "agents.threads" && !params?.spaceId) return null; // filtered on the way out
  let spaceId: unknown;
  if (SPACE_BY_ID.test(method)) spaceId = params?.id;
  else if (PTY_BY_ID.test(method)) spaceId = typeof params?.id === "string" ? ctx.runtime.ptySpaces.get(params.id) : undefined;
  else if (method.startsWith("agents.") && (params?.runId !== undefined || params?.threadId !== undefined)) {
    // Handlers read one of the two names, so both must be the same conversation, and a `spaceId` sent along must be
    // allowed as well.
    const ids = [params.threadId, params.runId].filter((x) => x !== undefined);
    if (ids.some((x) => typeof x !== "string") || new Set(ids).size > 1) throw denied(method, "conflicting conversation ids");
    spaceId = runSpace(ctx, ids[0] as string);
    if (params.spaceId !== undefined && method !== "agents.move" && !allowed.includes(String(params.spaceId))) throw denied(method, "Space not shared with this device");
    if (AGENTS_BY_SPACE.test(method) && typeof params.spaceId !== "string") throw denied(method, "no Space this device may use");
  }
  else spaceId = params?.spaceId;
  // A terminal id this server doesn't know (it exited, the server restarted): say so, not "forbidden".
  if (PTY_BY_ID.test(method) && typeof params?.id === "string" && !spaceId) throw new RpcError("not_found", `${method}: no such terminal`);
  if (typeof spaceId !== "string" || !spaceId) throw denied(method, "no Space this device may use");
  if (!allowed.includes(spaceId)) throw denied(method, "Space not shared with this device");

  if (method === "spaces.update") {
    const patch = params?.patch;
    if (!patch || typeof patch !== "object") throw new RpcError("invalid_params", "patch required");
    for (const k of Object.keys(patch)) if (!SPACE_PATCH_ALLOW.has(k)) throw denied(method, `cannot change ${k}`);
  }
  // Moving a conversation: the Space it goes to must be this device's too.
  if (method === "agents.move" && !allowed.includes(String(params?.spaceId ?? ""))) throw denied(method, "Space not shared with this device");
  if (method === "agents.start") {
    const fork = params?.request?.extra?.forkFromRunId;
    if (fork !== undefined && (typeof fork !== "string" || !allowed.includes(runSpace(ctx, fork) ?? "")))
      throw denied(method, "fork source not shared with this device");
  }
  // On a Melon Server, a device with a terminal in the Space (a shell, and agents, that go anywhere the server's user can)
  // gets the same reach in its files and editor: confining those to the folder protected nothing and only broke links to
  // other places. (The desktop app confines them all the same: appHost.ts.)
  if (scopes?.includes("pty") || scopes?.includes("*")) return spaceId;
  await confineCall(ctx, spaceId, method, params);
  return spaceId;
}

/** Narrow a listing result to the allowed Spaces. */
export function filterSpaceResult(ctx: CoreContext, allowed: readonly string[], method: string, result: any): any {
  if (!Array.isArray(result)) return result;
  if (method === "spaces.list") return result.filter((s) => allowed.includes(s?.id));
  if (method === "agents.list" || method === "agents.threads") return result.filter((r) => allowed.includes(r?.spaceId));
  if (method === "pty.list") return result.filter((t) => allowed.includes(ctx.runtime.ptySpaces.get(t?.id) ?? ""));
  return result;
}
