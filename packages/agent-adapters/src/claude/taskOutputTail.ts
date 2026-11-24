/**
 * Live Bash output for Claude (docs/AGENT-SESSIONS.md §10.4), ported from T3 Code's `ClaudeTaskOutputTail.ts`: "The
 * SDK withholds stdout until tool results; tail task_started files for live output". Claude Code writes a task's output
 * to `<tmp>/claude-<uid>/<project>/<session>/tasks/<task>.output`. That layout is private and can change: when the file
 * never shows up, the row just has no live output and keeps the final result.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const POLL_MS = 250;
/** Bound discovery when Claude never writes the file (40 × 250 ms = 10 s). */
const MAX_LOCATE_ATTEMPTS = 40;
/** Skip ahead of fast writers: only the tail is shown. */
const MAX_READ_BYTES = 256 * 1024;

/** Claude Code's per-user temp root, or none where there's no uid (Windows). */
export function claudeTaskOutputRoot(env: Readonly<Record<string, string | undefined>> | undefined, cwd: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  // Claude Code's macOS build falls back to /tmp and ignores the TMPDIR launchd sets; its other builds use os.tmpdir().
  const fallback = platform === "darwin" ? "/tmp" : env?.TMPDIR || env?.TMP || env?.TEMP || "/tmp";
  const base = env?.CLAUDE_CODE_TMPDIR?.trim() || fallback;
  return resolve(cwd || ".", base, `claude-${uid}`);
}

async function locate(root: string, sessionId: string, taskId: string): Promise<string | undefined> {
  let projects: string[];
  try {
    projects = await readdir(root);
  } catch {
    return undefined;
  }
  for (const p of projects) {
    const candidate = join(root, p, sessionId, "tasks", `${taskId}.output`);
    try {
      await stat(candidate);
      return candidate;
    } catch {
      /* not this project */
    }
  }
  return undefined;
}

export interface TaskOutputTail {
  /** Stop after one last read (the tool result or the turn end arrived). Resolves once the last chunk was delivered. */
  stop(): Promise<void>;
}

/**
 * Tail a task's output file: every 250 ms, deliver what was appended (at most the last 256 KB of a burst). `file`
 * skips discovery (a background task's `output_file`).
 */
export function tailTaskOutput(o: { root?: string; sessionId: string; taskId: string; file?: string; onChunk(chunk: string): void }): TaskOutputTail {
  let stopping = false;
  let wake: (() => void) | null = null;
  const pause = (): Promise<boolean> =>
    stopping
      ? Promise.resolve(true)
      : new Promise<boolean>((r) => {
          const t = setTimeout(() => {
            wake = null;
            r(stopping);
          }, POLL_MS);
          t.unref?.();
          wake = () => {
            clearTimeout(t);
            wake = null;
            r(true);
          };
        });
  const done = (async () => {
    let file = o.file;
    for (let attempt = 0; !file; attempt++) {
      if (o.root) file = await locate(o.root, o.sessionId, o.taskId);
      if (file) break;
      if (!o.root || attempt + 1 >= MAX_LOCATE_ATTEMPTS || (await pause())) return;
    }
    let decoder = new TextDecoder("utf-8", { fatal: false });
    let offset = 0;
    let last = stopping;
    for (;;) {
      let size = offset;
      try {
        size = (await stat(file)).size;
      } catch {
        /* gone: keep the offset */
      }
      if (size < offset) {
        offset = 0;
        decoder = new TextDecoder("utf-8", { fatal: false });
      }
      if (size > offset) {
        const start = size - offset > MAX_READ_BYTES ? size - MAX_READ_BYTES : offset;
        let bytes: Uint8Array | null = null;
        try {
          const fh = await open(file, "r");
          try {
            const buf = Buffer.alloc(size - start);
            const { bytesRead } = await fh.read(buf, 0, buf.length, start);
            bytes = buf.subarray(0, bytesRead);
          } finally {
            await fh.close();
          }
        } catch {
          bytes = null;
        }
        if (bytes) {
          // Skipped output must not splice two unrelated lines together, nor start inside a code point.
          const skipped = start > offset;
          let first = 0;
          if (skipped) {
            decoder = new TextDecoder("utf-8", { fatal: false });
            while (((bytes[first] ?? 0) & 0xc0) === 0x80) first++;
          }
          offset = start + bytes.byteLength;
          const text = (skipped ? "\n" : "") + decoder.decode(bytes.subarray(first), { stream: true });
          if (text) o.onChunk(text);
        }
      }
      if (last) {
        const rest = decoder.decode();
        if (rest) o.onChunk(rest);
        return;
      }
      last = await pause();
    }
  })().catch(() => {});
  return {
    stop: () => {
      stopping = true;
      wake?.();
      return done;
    },
  };
}

/** The last `max` bytes of a file as text (a background task's final output), or undefined. */
export async function readTail(file: string, max = 64 * 1024): Promise<string | undefined> {
  try {
    const { size } = await stat(file);
    const start = Math.max(0, size - max);
    const fh = await open(file, "r");
    try {
      const buf = Buffer.alloc(size - start);
      const { bytesRead } = await fh.read(buf, 0, buf.length, start);
      let first = 0;
      if (start > 0) while (((buf[first] ?? 0) & 0xc0) === 0x80) first++;
      return buf.subarray(first, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}
