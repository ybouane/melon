/**
 * Reading native session files by byte offset (docs/AGENT-SESSIONS.md §9.3). Only complete lines are returned: a
 * partial last line (the provider is mid-write) waits for the next read. Offsets are byte offsets of the decompressed
 * text, so a `.jsonl.zst` rollout (Codex compresses older ones) has the same offsets as the `.jsonl` it was.
 *
 * Cost: a tail reads only the bytes after its offset (plain files seek). A compressed file can't seek, so reading it
 * from an offset decompresses from the start; those files are archived (they don't grow), so that happens once.
 *
 * The owner's provider folders are read-only to Melon: nothing here opens a file for writing.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync, readSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import * as zlib from "node:zlib";
import type { NativeLine } from "./types.js";

export const isZstd = (path: string): boolean => path.endsWith(".zst");

const NL = 0x0a;
const HASH_BYTES = 4096;

/** A decompressing stream for a zstd file: node:zlib when it has zstd (Node ≥ 22.15), else the `zstd` CLI. */
function zstdStream(path: string): Readable {
  const z = zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream };
  if (typeof z.createZstdDecompress === "function") {
    const src = createReadStream(path, { highWaterMark: 1 << 20 });
    const dec = z.createZstdDecompress();
    src.on("error", (e) => (dec as unknown as Readable).destroy(e));
    return src.pipe(dec) as unknown as Readable;
  }
  const p = spawn(process.env.MELON_ZSTD_BIN || "zstd", ["-dc", "--", path], { stdio: ["ignore", "pipe", "ignore"] });
  p.on("error", (e) => p.stdout.destroy(e));
  return p.stdout;
}

/** The raw bytes of a file from `from` (decompressed for zstd), as a stream of Buffers. */
async function* bytes(path: string, from: number, to?: number): AsyncGenerator<{ buf: Buffer; at: number }> {
  if (!isZstd(path)) {
    if (to !== undefined && to <= from) return;
    const s = createReadStream(path, { start: from, ...(to !== undefined ? { end: to - 1 } : {}), highWaterMark: 1 << 20 });
    let at = from;
    try {
      for await (const chunk of s as AsyncIterable<Buffer>) {
        yield { buf: chunk, at };
        at += chunk.length;
      }
    } finally {
      s.destroy();
    }
    return;
  }
  const s = zstdStream(path);
  let at = 0;
  try {
    for await (const chunk0 of s as AsyncIterable<Buffer>) {
      let chunk = chunk0;
      let start = at;
      at += chunk.length;
      if (at <= from) continue;
      if (start < from) {
        chunk = chunk.subarray(from - start);
        start = from;
      }
      if (to !== undefined && start >= to) break;
      if (to !== undefined && start + chunk.length > to) chunk = chunk.subarray(0, to - start);
      yield { buf: chunk, at: start };
      if (to !== undefined && start + chunk.length >= to) break;
    }
  } finally {
    s.destroy();
  }
}

export interface ReadOptions {
  /** Byte offset to start at. It must be a line start (an offset this reader returned, or 0). */
  from?: number;
  /** Stop before this byte offset (a line that crosses it is not returned). */
  to?: number;
  /** The first line is partial (a window that starts mid-file): skip it. */
  skipFirst?: boolean;
  /** Return a last line that has no newline yet when it is a complete JSON object (a file finished without one). */
  acceptUnterminated?: boolean;
}

/**
 * Complete lines of a file, with their byte offsets. Lines are split on "\n" at the byte level (a multi-byte UTF-8
 * character never splits). Empty lines are skipped (their bytes still count).
 */
export async function* readLines(path: string, o: ReadOptions = {}): AsyncGenerator<NativeLine> {
  const from = o.from ?? 0;
  let parts: Buffer[] = [];
  let partsLen = 0;
  let lineStart = from;
  let skipping = !!o.skipFirst;
  for await (const { buf, at } of bytes(path, from, o.to)) {
    let i = 0;
    while (i < buf.length) {
      const nl = buf.indexOf(NL, i);
      if (nl < 0) {
        parts.push(buf.subarray(i));
        partsLen += buf.length - i;
        break;
      }
      const piece = buf.subarray(i, nl);
      const end = at + nl + 1;
      if (skipping) skipping = false;
      else {
        const lineBuf = partsLen ? Buffer.concat([...parts, piece], partsLen + piece.length) : piece;
        if (lineBuf.length && !(lineBuf.length === 1 && lineBuf[0] === 0x0d)) yield { offset: lineStart, end, text: lineBuf.toString("utf8") };
      }
      parts = [];
      partsLen = 0;
      lineStart = end;
      i = nl + 1;
    }
  }
  if (partsLen && o.acceptUnterminated && !skipping) {
    const text = Buffer.concat(parts, partsLen).toString("utf8");
    const tr = text.trim();
    if (tr.startsWith("{") && tr.endsWith("}")) {
      try {
        JSON.parse(tr);
        yield { offset: lineStart, end: lineStart + partsLen, text };
      } catch {
        /* torn: it waits */
      }
    }
  }
}

/** The first line start at or after `at` (for a window that starts mid-file). */
export async function lineStartAfter(path: string, at: number): Promise<number> {
  if (at <= 0) return 0;
  for await (const { buf, at: pos } of bytes(path, at - 1)) {
    const nl = buf.indexOf(NL);
    if (nl >= 0) return pos + nl + 1;
  }
  return Number.MAX_SAFE_INTEGER;
}

export interface FileId {
  dev: number;
  ino: number;
  /** On-disk size (compressed for zstd). */
  size: number;
  mtimeMs: number;
}

export function fileId(path: string): FileId | null {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** `tailHash` of a plain (uncompressed) file, synchronously. */
export function tailHashSync(path: string, offset: number): string | null {
  if (offset <= 0) return "";
  const start = Math.max(0, offset - HASH_BYTES);
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(offset - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    if (n < buf.length) return null;
    return hash(buf);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** A hash of the (at most) 4 KB before `offset`: says whether the bytes Melon already read are still there. */
export async function tailHash(path: string, offset: number): Promise<string | null> {
  if (offset <= 0) return "";
  const start = Math.max(0, offset - HASH_BYTES);
  if (!isZstd(path)) return tailHashSync(path, offset);
  const chunks: Buffer[] = [];
  let len = 0;
  try {
    for await (const { buf } of bytes(path, start, offset)) {
      chunks.push(buf);
      len += buf.length;
    }
  } catch {
    return null;
  }
  if (len < offset - start) return null;
  return hash(Buffer.concat(chunks, len));
}

const hash = (b: Buffer): string => createHash("sha1").update(b).digest("hex").slice(0, 20);

/** Where a reader left a file. */
export interface TailCursor {
  dev?: number;
  ino?: number;
  /** On-disk size when last read. */
  size?: number;
  mtimeMs?: number;
  /** The next byte to read (a line start). */
  offset?: number;
  /** `tailHash(offset)`. */
  lastLineHash?: string;
}

export type CursorStatus =
  /** Nothing to read. */
  | "unchanged"
  /** New bytes after the offset; the ones before are intact. */
  | "append"
  /** The bytes before the offset changed (rewritten, truncated, replaced): read it all again. */
  | "rewrite"
  /** Never read. */
  | "new";

/**
 * Compare a file with where Melon left it. A different inode alone isn't a rewrite (an atomic replace, or Codex
 * compressing a rollout): the bytes before the offset decide.
 */
export async function cursorStatus(path: string, c: TailCursor | undefined): Promise<{ status: CursorStatus; id: FileId | null }> {
  const id = fileId(path);
  if (!id) return { status: "unchanged", id };
  if (!c || c.offset === undefined) return { status: "new", id };
  const sameFile = c.ino === id.ino && c.dev === id.dev;
  if (sameFile && c.size === id.size && (c.mtimeMs === undefined || c.mtimeMs === id.mtimeMs)) return { status: "unchanged", id };
  if (!isZstd(path) && id.size < c.offset) return { status: "rewrite", id };
  if (c.lastLineHash !== undefined) {
    const h = await tailHash(path, c.offset);
    if (h === null || h !== c.lastLineHash) return { status: "rewrite", id };
  } else if (!sameFile) return { status: "rewrite", id };
  if (!isZstd(path) && id.size === c.offset) return { status: "unchanged", id };
  return { status: "append", id };
}
