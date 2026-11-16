/**
 * Auto-reconnecting PTY for remote (ssh) terminals. ssh exits 255 when the connection itself dies (network
 * drop, ServerAlive timeout, refused/unreachable host). Anything else (remote shell exit 0, `exit 3`, a
 * user-initiated kill) is a genuine end and is passed through. On a drop we respawn with bounded exponential
 * backoff + full jitter and report lifecycle via `onStatus`; after `maxAttempts` consecutive failures we give
 * up with a typed `unavailable` RpcError.
 */
import { RpcError } from "@melon/rpc-protocol";
import type { ConnError, ConnState } from "@melon/rpc-protocol";
import { backoffDelay } from "../retry.js";

export interface IPtyLike {
  onData(cb: (data: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface PtyConnStatus {
  state: ConnState;
  attempt: number;
  maxAttempts: number;
  delayMs?: number;
  error?: ConnError;
}

export interface ReconnectOptions {
  spawn: (cols: number, rows: number) => IPtyLike;
  cols: number;
  rows: number;
  onStatus: (s: PtyConnStatus) => void;
  /** Max consecutive reconnect attempts before giving up (default 6). */
  maxAttempts?: number;
  baseMs?: number;
  maxMs?: number;
  /** A session alive this long counts as established: emits "connected" and resets the attempt counter. */
  establishedMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** ssh's own "connection failed / dropped" exit status. */
export const SSH_NETWORK_EXIT = 255;
const dim = (s: string): string => `\r\n\x1b[90m${s}\x1b[0m\r\n`;

export function createReconnectingPty(o: ReconnectOptions): IPtyLike & { lastError(): RpcError | null } {
  const maxAttempts = o.maxAttempts ?? 6;
  const establishedMs = o.establishedMs ?? 3000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const dataCbs: ((d: string) => void)[] = [];
  const exitCbs: ((e: { exitCode: number }) => void)[] = [];
  let cols = o.cols;
  let rows = o.rows;
  let cur: IPtyLike | null = null;
  let killed = false;
  let finished = false;
  let attempt = 0; // consecutive failures since last established
  let everEstablished = false;
  let err: RpcError | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const emitData = (d: string): void => {
    for (const cb of dataCbs) cb(d);
  };
  const finish = (exitCode: number): void => {
    if (finished) return;
    finished = true;
    for (const cb of exitCbs) cb({ exitCode });
  };

  const start = (): void => {
    if (killed) return;
    let child: IPtyLike;
    const startedAt = Date.now();
    try {
      child = o.spawn(cols, rows);
    } catch (e) {
      cur = null;
      onDrop(e instanceof Error ? e.message : String(e), startedAt);
      return;
    }
    cur = child;
    let established = false;
    timer = setTimeout(() => {
      timer = null;
      if (cur !== child || killed) return;
      established = true;
      const wasReconnect = everEstablished || attempt > 0;
      attempt = 0;
      everEstablished = true;
      if (wasReconnect) emitData(dim("[reconnected]"));
      o.onStatus({ state: "connected", attempt: 0, maxAttempts });
    }, establishedMs);
    child.onData((d) => {
      if (cur === child) emitData(d);
    });
    child.onExit((e) => {
      if (cur !== child) return;
      cur = null;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (killed || e.exitCode !== SSH_NETWORK_EXIT) {
        finish(e.exitCode);
        return;
      }
      onDrop(established ? "connection lost" : "could not connect", startedAt);
    });
  };

  const onDrop = (why: string, _startedAt: number): void => {
    attempt++;
    if (attempt > maxAttempts) {
      err = new RpcError(
        "unavailable",
        `ssh connection lost; gave up after ${maxAttempts} reconnect attempts (${why})`,
        { attempts: maxAttempts },
      );
      emitData(dim(`[connection lost — gave up after ${maxAttempts} attempts]`));
      o.onStatus({ state: "failed", attempt: maxAttempts, maxAttempts, error: err.toJSON() });
      finish(SSH_NETWORK_EXIT);
      return;
    }
    const delayMs = backoffDelay(attempt, o.baseMs ?? 500, o.maxMs ?? 15000, o.random);
    emitData(dim(`[${why} — reconnecting ${attempt}/${maxAttempts}…]`));
    o.onStatus({ state: "reconnecting", attempt, maxAttempts, delayMs });
    void sleep(delayMs).then(() => start());
  };

  o.onStatus({ state: "connecting", attempt: 0, maxAttempts });
  start();

  return {
    onData: (cb) => {
      dataCbs.push(cb);
    },
    onExit: (cb) => {
      exitCbs.push(cb);
    },
    write: (d) => {
      cur?.write(d);
    },
    resize: (c, r) => {
      cols = c;
      rows = r;
      cur?.resize(c, r);
    },
    kill: () => {
      killed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        cur?.kill();
      } catch {
        /* already gone */
      }
    },
    lastError: () => err,
  };
}

const sq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * Remote command for the ssh PTY: cd into the project, then (when `sid` is given and persistence is on)
 * attach-or-create a tmux/screen session named after the stable sid so a reconnect lands in the SAME shell;
 * else a login shell. `${SHELL:-/bin/bash}` guards a remote where $SHELL is unset.
 */
export function remoteShellCommand(remotePath: string, sid: string | undefined, persist = true): string {
  const cd = remotePath && remotePath !== "~" ? `cd ${sq(remotePath)} 2>/dev/null; ` : "";
  const shell = `exec "\${SHELL:-/bin/bash}" -l`;
  const name = sid ? "melon-" + sid.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48) : "";
  if (!persist || !name || name === "melon-") return `${cd}${shell}`;
  return (
    `${cd}if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${name} \\; set-option status off; ` +
    `elif command -v screen >/dev/null 2>&1; then exec screen -dRR ${name}; ` +
    `else ${shell}; fi`
  );
}
