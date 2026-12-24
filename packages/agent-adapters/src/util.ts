/** Small async/stream utilities shared by the adapters. */
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import { findNpmShim } from "./npmShim.js";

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

/** The file a program called `bin` has on `platform`. On Windows only real executables count: a `.cmd` shim (what npm
 *  installs) can't be spawned without a shell. */
export function executableName(bin: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${bin}.exe` : bin;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Windows names the variable `Path`, and a copy of `process.env` is an ordinary object that keeps that spelling. */
const pathKeys = (env: Env): string[] => Object.keys(env).filter((k) => k.toUpperCase() === "PATH");

/** `env`'s PATH. With two spellings on Windows, the one added last (on top of the inherited one). */
export function envPath(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return env.PATH ?? "";
  const key = pathKeys(env).at(-1);
  return (key && env[key]) || "";
}

/** `env` with the folders agent CLIs usually install into appended to its PATH. */
export function withCliPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  inherited: Env = process.env,
  osHome: string = homedir(),
): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const p = windows ? win32 : posix;
  const home = windows ? env.USERPROFILE || osHome : (env.HOME ?? "");
  // Without a home folder these would be folders at the root of the drive, which others may be able to write.
  const extra = home ? [".local", ".cursor", ".opencode"].map((d) => p.join(home, d, "bin")) : [];
  if (!windows) extra.push("/opt/homebrew/bin", "/usr/local/bin");
  const value = [envPath(env, platform), ...extra].filter(Boolean).join(windows ? ";" : ":");
  const out = { ...env };
  // The inherited spelling, so that merging with the inherited environment again replaces it rather than adding one.
  const key = windows ? (pathKeys(inherited)[0] ?? pathKeys(env)[0] ?? "Path") : "PATH";
  if (windows) for (const k of pathKeys(out)) delete out[k];
  out[key] = value;
  return out;
}

/**
 * The full path of the program `bin` on Windows: a `.exe` on PATH, else the native program an npm shim there starts.
 * Only absolute PATH folders: a bare name, or a relative entry, would be looked up in the working folder.
 */
export function findWindowsProgram(bin: string, searchPath: string, platform: NodeJS.Platform = "win32"): string | null {
  for (const dir of searchPath.split(";")) {
    if (!dir || !isAbsolute(dir)) continue;
    const full = join(dir, executableName(bin, platform));
    try {
      if (statSync(full).isFile()) return full;
    } catch {
      // keep looking
    }
  }
  const shim = findNpmShim(bin, searchPath, { platform });
  return shim && !shim.script ? shim.path : null;
}

/** Resolve a binary name on PATH; returns the absolute path or null. */
export async function which(bin: string, searchPath: string = envPath(process.env), platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (platform === "win32") return findWindowsProgram(bin, searchPath, platform);
  for (const dir of searchPath.split(":")) {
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

// ── Images ────────────────────────────────────────────────────────────────────────────────────────

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** The image type a path names, for the formats every provider accepts (png, jpeg, gif, webp). */
export function imageMime(path: string): string | undefined {
  return IMAGE_MIME[(/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? "").toLowerCase()];
}

const ATTACHED_RE = /^\[Attached image: (.+)\]$/gm;
/** Images the composer attached to a message (`[Attached image: <path>]` lines), resolved against the run's folder.
 *  The lines stay in the text too, so a harness that can't take image input still finds the files. */
export function attachedImagePaths(text: string, cwd: string): string[] {
  return [...text.matchAll(ATTACHED_RE)].map((m) => m[1]!.trim()).filter((p) => imageMime(p)).map((p) => (isAbsolute(p) ? p : resolve(cwd, p)));
}

/** Read attached images as base64 for a provider that takes them inline; missing or oversized files are skipped. */
export function readImages(paths: string[], maxBytes = 10 * 1024 * 1024): Array<{ mime: string; data: string }> {
  const out: Array<{ mime: string; data: string }> = [];
  for (const p of paths) {
    try {
      if (statSync(p).size > maxBytes) continue;
      out.push({ mime: imageMime(p)!, data: readFileSync(p).toString("base64") });
    } catch {
      /* not on this machine (a remote run) or unreadable: the path in the text still points at it */
    }
  }
  return out;
}

/** Split a tool result into its text and the images inside it (Anthropic `image` blocks, MCP `image` content,
 *  Codex `inputImage` data URLs), so the transcript keeps readable text and the UI can draw the pictures. */
export function splitResultImages(result: unknown): { result: unknown; images: Array<{ mime: string; data: string }> } {
  if (!Array.isArray(result)) return { result, images: [] };
  const images: Array<{ mime: string; data: string }> = [];
  const rest: unknown[] = [];
  for (const b of result as Array<Record<string, unknown>>) {
    const src = b?.source as { type?: string; media_type?: string; data?: string } | undefined;
    const url = typeof b?.imageUrl === "string" ? b.imageUrl : typeof b?.image_url === "string" ? b.image_url : undefined;
    const dataUrl = url && /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (b?.type === "image" && src?.type === "base64" && src.data) images.push({ mime: src.media_type ?? "image/png", data: src.data });
    else if (b?.type === "image" && typeof b.data === "string") images.push({ mime: String(b.mimeType ?? "image/png"), data: b.data });
    else if (dataUrl) images.push({ mime: dataUrl[1]!, data: dataUrl[2]! });
    else rest.push(b);
  }
  if (!images.length) return { result, images };
  const text = rest.every((b) => ["text", "inputText"].includes(String((b as { type?: string })?.type)))
    ? rest.map((b) => String((b as { text?: unknown }).text ?? "")).join("\n")
    : rest;
  return { result: text, images };
}
