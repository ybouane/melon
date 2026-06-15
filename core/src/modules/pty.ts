/**
 * Terminal module — node-pty in the Core, xterm.js in the view (PLAN.md §9.2). I/O flows as
 * raw streams (streamId = terminal id) bypassing fine-grained sync. Sessions are Core-owned
 * resources that survive a view reload. node-pty is loaded lazily so the Core still boots if
 * the native addon isn't built.
 */
import { randomUUID } from "node:crypto";
import { env as processEnv } from "node:process";
import type { TerminalSession } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

interface IPtyLike {
  onData(cb: (data: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

interface NodePty {
  spawn(
    file: string,
    args: string[] | string,
    opts: { name?: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
  ): IPtyLike;
}

export const ptyModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const terms = new Map<string, { pty: IPtyLike; session: TerminalSession; spaceId: string }>();
  let nodePty: NodePty | null = null;
  let loadAttempted = false;

  async function ptyLib(): Promise<NodePty> {
    if (!loadAttempted) {
      loadAttempted = true;
      try {
        nodePty = (await import("node-pty")) as unknown as NodePty;
      } catch {
        nodePty = null;
      }
    }
    if (!nodePty) throw new Error("node-pty is not available (native addon not built)");
    return nodePty;
  }

  // Expose live terminals to the activity module (PLAN.md §13).
  ctx.runtime.listTerminals = () => [...terms.values()].map((t) => t.session);

  return {
    name: "pty",
    handlers: {
      "pty.create": async ({ spaceId, cwd, cols, rows, shell }) => {
        const space = await ctx.requireSpace(spaceId);
        const lib = await ptyLib();
        const id = randomUUID();
        const remote = space.folder?.ssh;
        let p: IPtyLike;
        let sessionCwd: string;
        let sessionShell: string;
        if (remote) {
          // Remote space: the PTY runs an ssh session into the host (Codex model — OpenSSH handles auth
          // from ~/.ssh/config). Force a TTY (-tt); cd into the remote project path, then a login shell.
          // ${SHELL:-/bin/bash} guards a remote where $SHELL is unset (otherwise `exec  -l` exits at once
          // → an instant "session ended"). Skip cd for "~"/empty so a literal-tilde cd can't fail.
          const rp = space.folder?.path ?? "";
          const cd = rp && rp !== "~" ? `cd '${rp.replace(/'/g, "'\\''")}' 2>/dev/null; ` : "";
          const remoteCmd = `${cd}exec "\${SHELL:-/bin/bash}" -l`;
          p = lib.spawn(
            "ssh",
            ["-tt", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", remote, remoteCmd],
            {
              name: "xterm-256color",
              cols,
              rows,
              cwd: processEnv.HOME ?? ".",
              env: processEnv,
            },
          );
          sessionCwd = rp || "~";
          sessionShell = `ssh ${remote}`;
        } else {
          const dir = cwd ? ctx.resolveInSpace(space, cwd) : (space.folder?.path ?? processEnv.HOME ?? ".");
          const sh = shell ?? processEnv.SHELL ?? "/bin/zsh";
          p = lib.spawn(sh, [], { name: "xterm-color", cols, rows, cwd: dir, env: processEnv });
          sessionCwd = dir;
          sessionShell = sh;
        }
        const session: TerminalSession = {
          id: id as TerminalSession["id"],
          cwd: sessionCwd,
          shell: sessionShell,
          cols,
          rows,
          title: remote ? remote : (sessionShell.split("/").pop() ?? "shell"),
          alive: true,
          createdAt: Date.now(),
        };
        terms.set(id, { pty: p, session, spaceId });
        p.onData((data) => ctx.streamOut({ t: "stream.data", streamId: id, data }));
        p.onExit(() => {
          session.alive = false;
          ctx.streamOut({ t: "stream.close", streamId: id });
          terms.delete(id);
        });
        ctx.streamOut({ t: "stream.open", streamId: id, kind: "pty", meta: { cwd: sessionCwd } });
        return session;
      },
      "pty.resize": ({ id, cols, rows }) => {
        const t = terms.get(id);
        if (t) {
          t.pty.resize(cols, rows);
          t.session.cols = cols;
          t.session.rows = rows;
        }
      },
      "pty.kill": ({ id }) => {
        terms.get(id)?.pty.kill();
        terms.delete(id);
      },
      // Disconnect a REMOTE space without closing it: kill its live ssh terminal sessions (the persistent
      // logins). One-shot ssh ops (fs/git) re-auth on demand, so there's nothing else to drop.
      "ssh.disconnect": ({ spaceId }) => {
        let killed = 0;
        for (const [id, t] of terms) {
          if (t.spaceId !== spaceId) continue;
          try {
            t.pty.kill();
          } catch {
            /* already gone */
          }
          ctx.streamOut({ t: "stream.close", streamId: id });
          terms.delete(id);
          killed++;
        }
        return { killed };
      },
      "pty.list": async ({ spaceId }) => {
        await ctx.requireSpace(spaceId);
        return [...terms.values()].map((t) => t.session);
      },
    },
    onStreamData(streamId, data) {
      terms.get(streamId)?.pty.write(data);
    },
    dispose() {
      for (const t of terms.values()) {
        try {
          t.pty.kill();
        } catch {
          /* already gone */
        }
      }
      terms.clear();
    },
  };
};
