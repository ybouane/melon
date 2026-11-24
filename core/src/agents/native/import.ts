/**
 * Importing a native session's whole history (docs/AGENT-SESSIONS.md §9.2). The file streams once, in the background,
 * in batches of 500 events per transaction (`native.apply`), with the thread's `importProgress` updated as it goes:
 *
 *  1. "recent": the last 4 MB, from its first turn start, so the newest page shows as soon as it is parsed. Its turns
 *     are numbered from RECENT_BASE; the cursor (where tailing carries on) is written when this pass ends.
 *  2. "history": everything before it, numbered below; then the recent turns are renumbered to follow.
 *  3. "subagents": Claude's subagent transcripts, as children of their Task/Agent calls.
 *
 * A re-read after a rewrite ("reparse") reads it all once with native-id dedupe, then marks the items the file no
 * longer has as superseded. Tool outputs over 64 KB are stored beside the thread (a head+tail preview on the item).
 * The provider's own folders are only ever read.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { native } from "@melon/agent-adapters";
import type { ImportProgress } from "@melon/types";
import { logWarn } from "../../log.js";
import { LARGE_OUTPUT, OUTPUT_PREVIEW, type NativeApplyCommand, type NativeCursor } from "../model.js";
import type { ThreadStore } from "../store.js";

type NativeEvent = native.NativeEvent;

export const RECENT_WINDOW = 4 * 1024 * 1024;
const INPUT_STRING_MAX = 16 * 1024;

export interface ImportDeps {
  store: ThreadStore;
  /** Run a native.apply command (through the orchestrator). */
  apply(cmd: NativeApplyCommand): void;
  mediaDir(threadId: string): string;
}

export interface ImportJob {
  /** The newest part is in and the cursor is written (a resume may go ahead). */
  recent: Promise<void>;
  done: Promise<void>;
}

export interface ImportOptions {
  reparse?: boolean;
  /** Who wrote it (external turns of a reparse). */
  label?: string;
}

type Kind = native.NativeKind;

export function startImport(d: ImportDeps, threadId: string, provider: Kind, path: string, o: ImportOptions = {}): ImportJob {
  let markRecent!: () => void;
  const recent = new Promise<void>((r) => (markRecent = r));
  const done = runImport(d, threadId, provider, path, o, () => markRecent())
    .catch((e: unknown) => {
      logWarn("agents", `could not read the history of ${threadId}`, e);
      try {
        const t = d.store.getThread(threadId);
        d.apply({
          type: "native.apply",
          commandId: "",
          threadId,
          events: [],
          origin: "import",
          progress: { ...(t?.importProgress ?? { phase: "history", bytesDone: 0, bytesTotal: 0, startedAt: Date.now() }), error: e instanceof Error ? e.message : String(e) },
        });
      } catch {
        /* the thread is gone */
      }
    })
    .finally(() => markRecent());
  return { recent, done };
}

async function runImport(d: ImportDeps, threadId: string, provider: Kind, path: string, o: ImportOptions, recentDone: () => void): Promise<void> {
  const id = native.fileId(path);
  if (!id) throw new Error("The session's file is no longer there.");
  const zst = native.isZstd(path);
  const startedAt = Date.now();
  const total = zst ? 0 : id.size;
  const progress = (phase: ImportProgress["phase"], bytesDone: number): ImportProgress => ({ phase, bytesDone, bytesTotal: total, startedAt });
  const seen = o.reparse ? new Set<string>() : null;
  const origin = o.reparse ? "external" : "import";
  const apply = (events: NativeEvent[], extra: Partial<NativeApplyCommand> = {}): void => {
    if (seen) for (const e of events) if (e.t === "item") seen.add(e.id);
    d.apply({ type: "native.apply", commandId: "", threadId, events: capOutputs(d, threadId, events), origin, ...(o.label ? { label: o.label } : {}), ...(o.reparse ? { reparse: true } : {}), ...extra });
  };

  // 1. The newest part (big plain files only: a compressed one can't seek).
  let windowStart: number | null = null;
  if (!zst && !o.reparse && id.size > RECENT_WINDOW) {
    windowStart = await native.firstTurnStart(provider, path, id.size - RECENT_WINDOW);
    if (windowStart === 0) windowStart = null;
  }
  const from = windowStart ?? 0;
  const phase1: ImportProgress["phase"] = o.reparse ? "reparse" : windowStart !== null ? "recent" : "history";
  apply([], { progress: progress(phase1, 0) });
  let last: native.NativeBatch | undefined;
  const placement = windowStart !== null ? { placement: "recent" as const } : {};
  for await (const b of native.streamNative(provider, path, { from })) {
    apply(b.events, { ...placement, progress: progress(phase1, b.end - from) });
    last = b;
  }
  const end = last?.end ?? from;
  const cursor: NativeCursor = {
    dev: id.dev,
    ino: id.ino,
    size: id.size,
    mtimeMs: id.mtimeMs,
    offset: end,
    lastLineHash: (await native.tailHash(path, end)) ?? "",
    state: last?.state,
    path,
  };
  // A turn the file leaves open with nobody writing it for a minute was cut off.
  const settle: NativeEvent[] = last?.open && Date.now() - id.mtimeMs > 60_000 ? [{ t: "end", turn: last.open, outcome: "interrupted" }] : [];
  apply(settle, { ...placement, cursor, ...(last?.head ? { head: last.head } : {}) });
  recentDone();

  // 2. Everything before it.
  if (windowStart !== null) {
    let p2: native.NativeBatch | undefined;
    for await (const b of native.streamNative(provider, path, { from: 0, to: windowStart })) {
      apply(b.events, { placement: "history", progress: progress("history", end - from + b.end) });
      p2 = b;
    }
    // The last turn before the window ended where the window's first turn began.
    apply(p2?.open ? [{ t: "end", turn: p2.open, outcome: "completed" }] : [], { placement: "history", renumber: true });
  }

  // 3. Subagent transcripts.
  if (provider === "claude") {
    apply([], { progress: progress("subagents", total) });
    await syncSubagents(d, threadId, path, o.reparse ? {} : (d.store.getCursor(threadId)?.subs ?? {}), origin);
  }

  // A rewritten file: what it no longer has is an earlier attempt.
  if (seen) {
    const gone = vanishedItems(d.store, threadId, seen);
    for (let i = 0; i < gone.length; i += 500) apply([], { supersede: gone.slice(i, i + 500) });
  }
  apply([], { progress: null });
}

/** Claude subagent transcripts that grew since `subs` (agent id → offset read), as children of their calls. */
export async function syncSubagents(d: ImportDeps, threadId: string, path: string, subs: Record<string, number>, origin: "import" | "external"): Promise<number> {
  let n = 0;
  for (const f of native.claudeSubagentFiles(path)) {
    const from = subs[f.agentId] ?? 0;
    const fid = native.fileId(f.path);
    if (!fid || fid.size <= from) continue;
    const toolUseId = f.toolUseId ?? callOfAgent(d.store, threadId, f.agentId);
    if (!toolUseId) continue; // its call isn't read yet: next time
    for await (const b of native.streamSubagent({ ...f, toolUseId }, from)) {
      n += b.events.length;
      d.apply({ type: "native.apply", commandId: "", threadId, events: capOutputs(d, threadId, b.events), origin, subs: { [f.agentId]: b.end } });
    }
  }
  return n;
}

/** The Task/Agent call whose result named this agent (older CLIs write no `.meta.json`). */
function callOfAgent(store: ThreadStore, threadId: string, agentId: string): string | undefined {
  const r = store.db
    .prepare("SELECT native_id FROM ag_items WHERE thread_id=? AND type='subagent' AND json_extract(payload_json,'$.payload.taskId')=? LIMIT 1")
    .get(threadId, agentId) as { native_id: string | null } | undefined;
  return r?.native_id ?? undefined;
}

/** Items of native turns whose native id a full re-read didn't see. */
function vanishedItems(store: ThreadStore, threadId: string, seen: Set<string>): string[] {
  const rows = store.db
    .prepare(
      `SELECT i.item_id, i.native_id FROM ag_items i JOIN ag_turns t ON t.turn_id=i.turn_id
       WHERE i.thread_id=? AND i.native_id IS NOT NULL AND t.origin IN ('import','external') AND i.item_id NOT LIKE '%:user'`,
    )
    .all(threadId) as { item_id: string; native_id: string }[];
  return rows.filter((r) => !seen.has(r.native_id)).map((r) => r.item_id);
}

const preview = (s: string): string => `${s.slice(0, OUTPUT_PREVIEW)}\n…\n${s.slice(-OUTPUT_PREVIEW)}`;

/** Outputs over 64 KB go to a file beside the thread (named after the native id: a re-read writes it once). */
export function capOutputs(d: Pick<ImportDeps, "mediaDir">, threadId: string, events: NativeEvent[]): NativeEvent[] {
  return events.map((e) => {
    if (e.t !== "item" && e.t !== "update") return e;
    const p = e.payload;
    if (!p) return e;
    let payload = p;
    const out = p.output;
    if (typeof out === "string" && out.length > LARGE_OUTPUT) {
      const name = `out-n-${createHash("sha1").update(e.id).digest("hex").slice(0, 16)}.txt`;
      let ref: string | undefined = name;
      try {
        const dir = d.mediaDir(threadId);
        if (!existsSync(join(dir, name))) {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, name), out);
        }
      } catch (err) {
        logWarn("agents", "could not store a large imported output", err);
        ref = undefined;
      }
      payload = { ...payload, output: preview(out), outputBytes: Buffer.byteLength(out), ...(ref ? { outputRef: ref } : {}) };
    }
    if (payload.input && typeof payload.input === "object") {
      const input = payload.input as Record<string, unknown>;
      let big = false;
      for (const v of Object.values(input)) if (typeof v === "string" && v.length > INPUT_STRING_MAX) big = true;
      if (big) payload = { ...payload, input: Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === "string" && v.length > INPUT_STRING_MAX ? preview(v) : v])) };
    } else if (typeof payload.input === "string" && payload.input.length > LARGE_OUTPUT) payload = { ...payload, input: preview(payload.input) };
    return payload === p ? e : { ...e, payload };
  });
}
