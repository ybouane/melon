/**
 * Native sessions (docs/AGENT-SESSIONS.md §9): Claude Code logs and Codex rollouts read as turn and item events with
 * byte offsets (import, reconciliation), and the live index of every session on the machine (discovery).
 *
 *   claudeLog.ts     Claude jsonl → events (sidechains / subagent files, compaction, `/rewind` branches)
 *   codexRollout.ts  Codex rollout → events (response items and ThreadItems, compaction, zstd)
 *   tail.ts          byte-offset line reader, cursors, rewrite detection
 *   index.ts         the driver (`streamNative`) and the live index (`NativeIndex`)
 */
import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { claudeHome, codexHome, invalidateNativeListings } from "../sessions.js";
import { ClaudeLogParser, ClaudeSubagentParser, type ClaudeSubagentFile } from "./claudeLog.js";
import { CodexRolloutParser, sniffCodexRich } from "./codexRollout.js";
import { isZstd, readLines } from "./tail.js";
import type { NativeEvent, NativeKind, NativeParser } from "./types.js";

export * from "./types.js";
export { ClaudeLogParser, ClaudeSubagentParser, claudeSubagentFiles, claudeToolItem, claudeLastUuid, type ClaudeState, type ClaudeSubagentFile } from "./claudeLog.js";
export { CodexRolloutParser, sniffCodexRich, type CodexState } from "./codexRollout.js";
export { readLines, lineStartAfter, fileId, tailHash, tailHashSync, cursorStatus, isZstd, type FileId, type TailCursor, type CursorStatus, type ReadOptions } from "./tail.js";

export interface StreamOptions {
  /** A line start to begin at (0, or an offset a batch returned). */
  from?: number;
  /** Stop before this offset. */
  to?: number;
  /** Parser state to carry on with (a batch's `state`). */
  state?: unknown;
  /** Skip lines until the first turn start (a window that begins mid-file; `from` may then be mid-line). */
  alignToTurn?: boolean;
  /** Codex: ThreadItem tools (sniffed from the file's start when the state doesn't say). */
  rich?: boolean;
  /** Events per batch (default 500). */
  batchEvents?: number;
  /** Accept a last line without its newline when it is complete JSON (a finished file). */
  acceptUnterminated?: boolean;
}

export interface NativeBatch {
  events: NativeEvent[];
  /** Everything before this offset has been read (the next `from`). */
  end: number;
  /** The parser state at `end`. */
  state: unknown;
  /** With `alignToTurn`: the offset of the first turn start (where parsing began). */
  firstTurn?: number;
  /** The newest conversation record (→ `head_ref`). */
  head?: string;
  /** The turn still open at `end` (no end record yet). */
  open?: string;
}

export async function makeParser(provider: NativeKind, path: string, state?: unknown, rich?: boolean): Promise<NativeParser> {
  if (provider === "claude") return new ClaudeLogParser(state);
  const s = state as { rich?: boolean } | undefined;
  const r = s?.rich ?? rich ?? (await sniffCodexRich(path).catch(() => false));
  return new CodexRolloutParser(state, r);
}

/**
 * A native file as batches of events, from `from` to its end (or `to`). Memory stays bounded by the batch size and
 * the longest line: the file streams, nothing is kept once a batch is yielded.
 */
export async function* streamNative(provider: NativeKind, path: string, o: StreamOptions = {}): AsyncGenerator<NativeBatch> {
  const parser = await makeParser(provider, path, o.state, o.rich);
  const max = o.batchEvents ?? 500;
  let events: NativeEvent[] = [];
  let end = o.from ?? 0;
  let aligning = !!o.alignToTurn;
  let firstTurn: number | undefined;
  for await (const l of readLines(path, { from: end, ...(o.to !== undefined ? { to: o.to } : {}), skipFirst: !!o.alignToTurn && end > 0, acceptUnterminated: !!o.acceptUnterminated })) {
    if (aligning) {
      if (!parser.isTurnStart(l.text)) {
        end = l.end;
        continue;
      }
      aligning = false;
      firstTurn = l.offset;
    }
    parser.line(l, events);
    end = l.end;
    if (events.length >= max) {
      yield batchOf(parser, events, end, firstTurn);
      events = [];
    }
  }
  yield batchOf(parser, events, end, firstTurn);
}

function batchOf(parser: NativeParser, events: NativeEvent[], end: number, firstTurn?: number): NativeBatch {
  const head = parser.head();
  const open = parser.openTurn();
  return { events, end, state: parser.snapshot(), ...(firstTurn !== undefined ? { firstTurn } : {}), ...(head ? { head } : {}), ...(open ? { open } : {}) };
}

/** The offset of the first turn start at or after `from` (null when none follows). */
export async function firstTurnStart(provider: NativeKind, path: string, from: number): Promise<number | null> {
  const parser = await makeParser(provider, path);
  for await (const l of readLines(path, { from, skipFirst: from > 0 })) if (parser.isTurnStart(l.text)) return l.offset;
  return null;
}

/** A Claude subagent transcript as batches of child-item events (ids prefixed with its agent id). */
export async function* streamSubagent(f: ClaudeSubagentFile & { toolUseId: string }, from = 0, batchEvents = 500): AsyncGenerator<NativeBatch> {
  const p = new ClaudeSubagentParser(f.agentId, f.toolUseId);
  let events: NativeEvent[] = [];
  let end = from;
  for await (const l of readLines(f.path, { from })) {
    p.line(l, events);
    end = l.end;
    if (events.length >= batchEvents) {
      yield { events, end, state: null };
      events = [];
    }
  }
  yield { events, end, state: null };
}

/**
 * The live index (§9.1): watches the provider folders and says when the "Earlier sessions" listing may have changed
 * (a new session, one that grew, a rename), debounced. The listing itself is `findNativeSessions` /
 * `scanNativeSessions` (cached by mtime and size); a change drops the cached directory walk so the next page re-lists.
 */
export class NativeIndex {
  private watchers: FSWatcher[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = 0;

  constructor(
    private o: {
      env?: NodeJS.ProcessEnv;
      /** Debounce (default 1 s); at most one notification per `minIntervalMs` (default 3 s). */
      debounceMs?: number;
      minIntervalMs?: number;
      onChange(): void;
    },
  ) {}

  get running(): boolean {
    return this.watchers.length > 0;
  }

  start(): void {
    if (this.watchers.length) return;
    const env = this.o.env ?? process.env;
    const dirs = [join(claudeHome(env), "projects"), join(codexHome(env), "sessions"), codexHome(env)];
    for (const [i, dir] of dirs.entries()) {
      try {
        const w = watch(dir, { recursive: i < 2, persistent: false }, (_ev, name) => {
          if (i === 2 && name !== "session_index.jsonl") return;
          if (name && !/\.jsonl(\.zst)?$/.test(String(name)) && i < 2) return;
          this.bump();
        });
        w.on("error", () => {});
        this.watchers.push(w);
      } catch {
        /* missing folder: nothing to watch there */
      }
    }
  }

  private bump(): void {
    if (this.timer) clearTimeout(this.timer);
    const wait = Math.max(this.o.debounceMs ?? 1000, this.last + (this.o.minIntervalMs ?? 3000) - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.last = Date.now();
      invalidateNativeListings();
      try {
        this.o.onChange();
      } catch {
        /* a listener's problem */
      }
    }, wait);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }
}

export const nativeFileIsCompressed = isZstd;
