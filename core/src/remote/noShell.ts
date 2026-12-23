/**
 * Devices without `pty` (no terminal) can read and edit, not run programs. Files and git could still make the computer
 * run one for them (a git hook, `.git/config`, a Space's mcp.json), so those ways are closed for such a caller.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { RpcError } from "@melon/rpc-protocol";
import type { SpaceId } from "@melon/types";
import type { CoreContext } from "../ctx.js";

const store = new AsyncLocalStorage<true>();

/** Run a device's call knowing it has no terminal here. */
export const withoutShell = <T>(f: () => T): T => store.run(true, f);

/** Options every git command takes on behalf of such a caller: no hooks, no monitor program, no stray bare repository. */
export const gitGuardArgs = (): string[] =>
  store.getStore() ? ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit"] : [];

const denied = (method: string, why: string): RpcError => new RpcError("permission_denied", `${method}: ${why}`);

/** `.git` as a filesystem may spell it: any case, trailing dots or spaces and NTFS streams, the short name. */
const isGitName = (s: string): boolean => /^(\.git|git~\d+)$/.test(s.toLowerCase().split(":")[0]!.replace(/[. ]+$/, ""));
const entersGit = (p: string): boolean => p.split(/[\\/]/).some(isGitName);

/** `p` with the links of its nearest existing ancestor followed. */
function real(p: string): string {
  const tail: string[] = [];
  let probe = p;
  for (;;) {
    try {
      return join(realpathSync(probe), ...tail);
    } catch {
      const up = dirname(probe);
      if (up === probe) return p;
      tail.unshift(basename(probe));
      probe = up;
    }
  }
}

const FILE_CHANGES = /^fs\.(write|mkdir|rename|delete|copy|upload|uploadChunk)$/;

/** `confined`: the caller is also held to the Space's folder, so git may not reach a repository around it. */
export async function authorizeNoShellCall(ctx: CoreContext, method: string, params: unknown, confined: boolean): Promise<void> {
  if (method === "mcp.connect") throw denied(method, "starting an MCP server needs terminal access");
  const changes = FILE_CHANGES.test(method);
  const git = confined && method.startsWith("git.");
  if (!changes && !git) return;
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  if (typeof p.spaceId !== "string") return; // the handler refuses it
  const space = await ctx.store.getSpace(p.spaceId as SpaceId);
  if (!space) return;
  const local = !space.folder?.ssh && !space.folder?.environmentId;
  const root = resolve(ctx.spaceRoot(space));
  if (changes) {
    // A copy only reads `from`; a rename moves it.
    for (const v of [p.path, method === "fs.copy" ? undefined : p.from, p.to]) {
      if (typeof v !== "string" || !v) continue;
      if (entersGit(v) || (local && entersGit(real(resolve(root, v)).slice(real(root).length))))
        throw denied(method, "changing a repository's .git folder needs terminal access");
    }
    return;
  }
  if (!local) return;
  const top = real(root);
  let dir = real(typeof p.repo === "string" && p.repo ? resolve(root, p.repo) : root);
  // The repository git would use: the nearest folder upwards with a `.git`.
  while (!existsSync(join(dir, ".git"))) {
    const up = dirname(dir);
    if (up === dir) return;
    dir = up;
  }
  if (dir !== top && !dir.startsWith(top.endsWith(sep) ? top : top + sep))
    throw denied(method, "the repository around this Space's folder isn't shared with this device");
}
