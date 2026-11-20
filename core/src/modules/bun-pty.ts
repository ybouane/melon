/**
 * A node-pty-shaped PTY on Bun's built-in terminal support (`Bun.spawn({ terminal })`), used when the Core runs on Bun
 * (the single-binary Melon Server). node-pty's N-API addon loads under Bun, but its tty.ReadStream plumbing doesn't
 * work there: no data or exit events, and resize fails with EBADF. Same interface as node-pty's `spawn`, so pty.ts
 * doesn't care which one it got.
 */
import { constants as osConstants } from "node:os";
import type { IPtyLike } from "./remote-pty.js";

interface SpawnOpts {
  name?: string;
  cols: number;
  rows: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

interface BunTerminal {
  write(data: string | Uint8Array): number;
  resize(cols: number, rows: number): void;
  close(): void;
}
interface BunSubprocess {
  pid: number;
  exited: Promise<number>;
  signalCode: string | null;
  terminal?: BunTerminal;
  kill(signal?: string | number): void;
}
interface BunRuntime {
  spawn(
    argv: string[],
    o: {
      cwd: string;
      env: Record<string, string | undefined>;
      terminal: { cols: number; rows: number; data(t: unknown, chunk: Uint8Array): void };
    },
  ): BunSubprocess;
  Terminal?: unknown;
}

const bun = (): BunRuntime | undefined => (globalThis as { Bun?: BunRuntime }).Bun;

/** Whether this runtime can open terminals this way (Bun 1.3.5+ has `Bun.Terminal`). */
export const available = (): boolean => typeof bun()?.Terminal === "function";

export function spawn(file: string, args: string[] | string, opts: SpawnOpts): IPtyLike & { pid: number } {
  const B = bun();
  if (!B || !available()) throw new Error("this runtime has no Bun.Terminal");
  const dataCbs: ((d: string) => void)[] = [];
  const exitCbs: ((e: { exitCode: number; signal?: number }) => void)[] = [];
  const dec = new TextDecoder("utf-8");
  const argv = [file, ...(typeof args === "string" ? [args] : args)];
  const env = { ...opts.env, TERM: opts.name ?? opts.env.TERM ?? "xterm-256color" };
  const proc = B.spawn(argv, {
    cwd: opts.cwd,
    env,
    terminal: {
      cols: opts.cols,
      rows: opts.rows,
      data(_t: unknown, chunk: Uint8Array) {
        const s = dec.decode(chunk, { stream: true }); // never split a multi-byte character between two events
        if (s) for (const cb of dataCbs) cb(s);
      },
    },
  });
  let exited = false;
  void proc.exited.then((code) => {
    exited = true;
    // node-pty reports a death by signal as exitCode 0 + signal; Bun gives 128+n. Keep node-pty's shape.
    const sig = proc.signalCode ? ((osConstants.signals as Record<string, number>)[proc.signalCode] ?? 0) : 0;
    const e = { exitCode: sig ? 0 : code, signal: sig };
    // Let pending output drain first: node-pty emits exit after the last data.
    setTimeout(() => {
      const tail = dec.decode();
      if (tail) for (const cb of dataCbs) cb(tail);
      try {
        proc.terminal?.close();
      } catch {
        /* already closed */
      }
      for (const cb of exitCbs) cb(e);
    }, 0);
  });
  return {
    pid: proc.pid,
    onData: (cb) => void dataCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    write: (d) => {
      if (!exited) proc.terminal?.write(d);
    },
    resize: (c, r) => {
      if (!exited) proc.terminal?.resize(c, r);
    },
    kill: (signal = "SIGHUP") => {
      if (!exited) proc.kill(signal);
    },
  } as IPtyLike & { pid: number };
}
