/** Small async/stream utilities shared by the adapters. */
import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";

/**
 * A push-driven async queue: producers call push()/close(); consumers `for await`.
 * Used to turn callback-style process output into an AsyncIterable<AgentEvent>.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private resolvers: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const resolve = this.resolvers.shift();
    if (resolve) resolve({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.resolvers.splice(0)) {
      resolve({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.resolvers.push(resolve));
      },
    };
  }
}

/** Resolve a binary name on PATH; returns the absolute path or null. */
export async function which(bin: string, searchPath: string = process.env.PATH ?? ""): Promise<string | null> {
  const path = searchPath;
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, bin);
    try {
      await access(full, constants.X_OK);
      return full;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** Split a byte stream into complete lines, buffering the remainder across chunks. */
export function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = "";
  return (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) onLine(line);
    }
  };
}

export interface SpawnedProc {
  pid: number | undefined;
  write(data: string): void;
  kill(signal?: NodeJS.Signals): void;
}

/**
 * Spawn a process, wiring stdout/stderr through line splitters and returning a handle.
 * onExit fires with the exit code (or null on signal).
 */
export function spawnLines(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
  handlers: {
    onStdout?: (line: string) => void;
    onStderr?: (line: string) => void;
    onExit?: (code: number | null) => void;
    onError?: (err: Error) => void;
  },
): SpawnedProc {
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (handlers.onStdout) {
    const split = lineSplitter(handlers.onStdout);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", split);
  }
  if (handlers.onStderr) {
    const split = lineSplitter(handlers.onStderr);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", split);
  }
  child.on("exit", (code) => handlers.onExit?.(code));
  child.on("error", (err) => handlers.onError?.(err));
  return {
    pid: child.pid,
    write: (data: string) => child.stdin?.write(data),
    kill: (signal?: NodeJS.Signals) => child.kill(signal ?? "SIGTERM"),
  };
}
