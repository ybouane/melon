/**
 * The live index's availability (docs/AGENT-SESSIONS.md §9.1): which listed sessions another program has open or is
 * running right now ("Running in Terminal"), from the same evidence as the monitor (§7.3): Claude Code's sessions
 * files (pid + start time) and processes holding a Codex writer lock. One `ps` and one `lsof` per page.
 */
import type { NativeSessionInfo } from "@melon/types";
import { claudeHolders, readClaudeSessions } from "../monitor/claude.js";
import { codexHolder, codexLockHolders, codexLockPath, codexRolloutBusy } from "../monitor/codex.js";
import { listProcesses, realExec, type Exec, type ProcTable } from "../monitor/proc.js";

export interface HolderOptions {
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  platform?: NodeJS.Platform;
  /** Melon's own provider pids (never "another program"). */
  ownPids?: Set<number>;
  corePid?: number;
}

/** `provider:sessionId` → who holds it, for the sessions that are held. */
export async function sessionAvailability(
  sessions: Array<{ provider: "claude" | "codex"; sessionId: string; path?: string }>,
  o: HolderOptions = {},
): Promise<Map<string, NonNullable<NativeSessionInfo["availability"]>>> {
  const out = new Map<string, NonNullable<NativeSessionInfo["availability"]>>();
  if (!sessions.length) return out;
  const env = o.env ?? process.env;
  let procs: ProcTable;
  try {
    procs = await listProcesses(o.exec ?? realExec);
  } catch {
    return out;
  }
  const own = o.ownPids ?? new Set<number>();
  const corePid = o.corePid ?? process.pid;
  if (sessions.some((s) => s.provider === "claude")) {
    const files = readClaudeSessions(env);
    if (files) {
      const held = claudeHolders(files, procs, own, corePid);
      for (const s of sessions) {
        if (s.provider !== "claude") continue;
        const h = held.get(s.sessionId);
        if (h) out.set(`claude:${s.sessionId}`, { state: h.busy ? "running_external" : "open_external", label: h.holder.label });
      }
    }
  }
  const codex = sessions.filter((s) => s.provider === "codex");
  if (codex.length) {
    const locks = await codexLockHolders(
      codex.map((s) => codexLockPath(s.sessionId, env)),
      { ...(o.exec ? { exec: o.exec } : {}), ...(o.platform ? { platform: o.platform } : {}) },
    ).catch(() => new Map<string, number[]>());
    for (const s of codex) {
      const pids = locks.get(codexLockPath(s.sessionId, env));
      if (!pids?.length) continue;
      const busy = s.path ? codexRolloutBusy(s.path) : false;
      const h = codexHolder(pids, procs, own, busy, corePid);
      if (h) out.set(`codex:${s.sessionId}`, { state: busy ? "running_external" : "open_external", label: h.label });
    }
  }
  return out;
}
