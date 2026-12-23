/**
 * Reconciliation (docs/AGENT-SESSIONS.md §9.3): when a native session advanced outside Melon, read its file from the
 * last byte offset Melon saw and add those turns to the thread (origin "external", with a divider saying who added
 * how many). Every native ref has a cursor `{dev, ino, size, offset, lastLineHash, fenceAt, state}`.
 *
 *  - The fence rule. While Melon owns a session it is the only writer (the RuntimeRegistry guard), so whenever a Melon
 *    turn settles or its runtime exits, the cursor moves to EOF (`fenceCursor`). Anything past it was written by
 *    someone else; Melon's own turns are never read back. Native-id dedupe is the safety net.
 *  - When: the holder exits; a client opens the thread and the file grew; every change in Follow mode (fs.watch,
 *    300 ms debounce, plus a slow poll); and always right before Melon resumes the session (inside the guard, before
 *    the spawn), so the UI is right and in order.
 *  - Rewrites (another inode with other bytes, a shrunk file, the bytes before the offset changed): a full re-read with
 *    dedupe, in the background; items the file lost are superseded, never deleted.
 *  - Never while a live Melon runtime has the session (its own writes would look external).
 *  - Plain-SSH threads read a local mirror of the host's file, kept up to date by byte ranges (nativeRemote.ts).
 */
import { existsSync, watch, type FSWatcher } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, basename } from "node:path";
import { native, sourceLabel } from "@melon/agent-adapters";
import type { ThreadEvent } from "@melon/types";
import { logDebug, logWarn } from "../../log.js";
import type { NativeApplyCommand, NativeCursor, ThreadRow } from "../model.js";
import { isActive } from "../ops.js";
import type { ThreadStore } from "../store.js";
import { capOutputs, startImport, syncSubagents, type ImportJob } from "./import.js";

const PROVIDERS = new Set(["claude", "codex"]);
const NATIVE_ORIGINS = new Set(["import", "external"]);
const isExternal = (a: string): boolean => a === "open_external" || a === "running_external";

export interface RemoteSource {
  /** Bring the local mirror of a plain-SSH thread's native file up to date; its path, or null when not found. */
  sync(threadId: string, host: string, t: ThreadRow, nativeId: string): Promise<string | null>;
}

export interface ReconcileDeps {
  store: ThreadStore;
  apply(cmd: NativeApplyCommand): void;
  /** A live Melon runtime has the session (never tail then). */
  live(threadId: string): boolean;
  /** The native file of a thread on this machine. */
  localPath(threadId: string): string | undefined;
  /** The plain-SSH host a thread runs on. */
  sshHost?(threadId: string): string | undefined;
  remote?: RemoteSource;
  mediaDir(threadId: string): string;
  /** For finding a Codex rollout that moved (compressed). */
  findRollout?(nativeId: string): string | undefined;
  /** Follow mode poll (ms): local, plain SSH. */
  pollMs?: { local: number; ssh: number };
  /** Does any client still have the thread open? (A follow whose clients all went away stops.) */
  wanted?(threadId: string): boolean;
}

export interface ReconcileResult {
  turns: number;
  messages: number;
  status: native.CursorStatus | "skipped" | "import";
}

interface Follow {
  keys: Set<string>;
  /** Keys that are event-downlink subscribers: when none of them has the thread open any more, the follow stops. */
  subscribers: Set<string>;
  watchers: FSWatcher[];
  poll: ReturnType<typeof setInterval>;
  debounce: ReturnType<typeof setTimeout> | null;
  path?: string;
}

export class NativeReconciler {
  /** Melon turns already looked at by recoverEmptyTurns (once per process). */
  private recoveryChecked = new Set<string>();
  private chains = new Map<string, Promise<unknown>>();
  private imports = new Map<string, ImportJob>();
  private follows = new Map<string, Follow>();
  /** The last holder label seen per thread (the holder is gone by the time its turns are read). */
  private labels = new Map<string, string>();
  /** Melon turns of plain-SSH threads seen active (their settle fences the host's file: no local fence effect). */
  private sshActive = new Set<string>();
  private disposed = false;

  constructor(private d: ReconcileDeps) {}

  // ── import ────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Read a picked-up session's whole history in the background (§9.2). */
  importThread(threadId: string, path?: string): ImportJob | null {
    const t = this.d.store.getThread(threadId);
    if (!t || !PROVIDERS.has(t.provider)) return null;
    const existing = this.imports.get(threadId);
    if (existing) return existing;
    let markRecent!: () => void;
    const recent = new Promise<void>((r) => (markRecent = r));
    const done = (async () => {
      try {
        const p = path ?? (await this.pathOf(t));
        if (!p) throw new Error("The session's file wasn't found.");
        const job = startImport(this.importDeps(), threadId, t.provider as native.NativeKind, p);
        await job.recent;
        markRecent();
        await job.done;
      } finally {
        markRecent();
      }
    })()
      .catch((e: unknown) => logWarn("agents", `import of ${threadId} failed`, e))
      .finally(() => this.imports.delete(threadId));
    const job = { recent, done };
    this.imports.set(threadId, job);
    return job;
  }

  importing(threadId: string): ImportJob | undefined {
    return this.imports.get(threadId);
  }

  private importDeps() {
    return { store: this.d.store, apply: (c: NativeApplyCommand) => this.d.apply(c), mediaDir: this.d.mediaDir };
  }

  // ── reconcile ─────────────────────────────────────────────────────────────────────────────────────────────────
  /** Read what the native file gained since the cursor. Serialized per thread. */
  reconcile(threadId: string, reason: "open" | "follow" | "holder_exit" | "resume" | "manual" = "manual"): Promise<ReconcileResult> {
    const imp = this.imports.get(threadId);
    const prev = this.chains.get(threadId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (imp) await (reason === "resume" ? imp.recent : imp.done);
        if (this.disposed) return { turns: 0, messages: 0, status: "skipped" as const };
        return this.tail(threadId, reason);
      });
    const tracked = next.finally(() => {
      if (this.chains.get(threadId) === tracked) this.chains.delete(threadId);
    });
    this.chains.set(threadId, tracked);
    return next;
  }

  /** Right before Melon resumes the session (inside the guard, before the spawn). Never throws, never hangs long. */
  async beforeResume(threadId: string): Promise<void> {
    try {
      await Promise.race([this.reconcile(threadId, "resume"), new Promise((r) => setTimeout(r, 20_000).unref?.())]);
    } catch (e) {
      logDebug("agents", `reconcile before resume of ${threadId} failed`, e);
    }
  }

  /** A client opened the thread. */
  onOpen(threadId: string): void {
    const t = this.d.store.getThread(threadId);
    if (!t || !PROVIDERS.has(t.provider) || this.d.live(threadId)) return;
    void this.reconcile(threadId, "open").catch((e) => logDebug("agents", `reconcile of ${threadId} failed`, e));
  }

  /** Committed events: a holder that went away leaves turns to read; remember holder labels. */
  onCommitted(events: ThreadEvent[]): void {
    for (const ev of events) {
      if (ev.type === "turn.upserted" && !NATIVE_ORIGINS.has(ev.turn.origin) && this.d.sshHost?.(ev.threadId)) {
        // The fence rule on a plain-SSH host: when Melon's turn settles, the mirror catches up and the cursor moves to
        // its end (only on that transition: a later upsert of an old turn must not skip what others wrote since).
        const id = ev.turn.turnId;
        if (isActive(ev.turn.status)) this.sshActive.add(id);
        else if (this.sshActive.delete(id)) void this.fenceRemote(ev.threadId).catch((e) => logDebug("agents", `remote fence of ${ev.threadId} failed`, e));
        continue;
      }
      if (ev.type !== "ownership.changed") continue;
      const a = ev.availability;
      if (a.holder?.label) this.labels.set(ev.threadId, a.holder.label);
      if (a.conflict?.label) this.labels.set(ev.threadId, a.conflict.label);
      if (isExternal(ev.previous.availability) && !isExternal(a.availability) && a.availability !== "melon") {
        void this.reconcile(ev.threadId, "holder_exit").catch((e) => logDebug("agents", `reconcile of ${ev.threadId} failed`, e));
      }
    }
  }

  /**
   * Melon turns that ended with nothing but their prompt (Melon took an earlier result for their end: an idle Claude
   * session's queued task notification ran first) though Claude went on to answer them in the file. The fence had
   * already moved the cursor past that answer; it is read from the prompt's line on, into the turn (native/apply.ts
   * adopts such a turn). Once per turn per process.
   */
  private async recoverEmptyTurns(t: ThreadRow, path: string): Promise<void> {
    const store = this.d.store;
    const recent = store.turnsWhere(t.threadId, ["completed"]).slice(-20);
    for (const turn of recent) {
      if (this.recoveryChecked.has(turn.turnId)) continue;
      this.recoveryChecked.add(turn.turnId);
      if (NATIVE_ORIGINS.has(turn.origin) || !turn.promptUuid || turn.usage?.outputTokens) continue;
      if (store.itemsOfTurns(t.threadId, [turn.turnId]).some((i) => i.type !== "user_message")) continue;
      try {
        const from = await lineOffsetOf(path, `"uuid":"${turn.promptUuid}"`);
        if (from === null) continue;
        const to = store.getCursor(t.threadId)?.offset;
        let n = 0;
        for await (const b of native.streamNative("claude", path, { from, ...(to && to > from ? { to } : {}) })) {
          n += b.events.length;
          this.d.apply({ type: "native.apply", commandId: "", threadId: t.threadId, events: capOutputs({ mediaDir: this.d.mediaDir }, t.threadId, b.events), origin: "external", label: this.label(t) });
        }
        logWarn("agents", `thread ${t.threadId}: read the answer to turn ${turn.turnId} from the file (${n} events): it had ended at an earlier result`);
      } catch (e) {
        logDebug("agents", `recovering turn ${turn.turnId} of ${t.threadId} failed`, e);
      }
    }
  }

  /** Plain SSH: bring the mirror up to date and fence at its end (serialized with the thread's reconciles). */
  fenceRemote(threadId: string): Promise<void> {
    const prev = this.chains.get(threadId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const t = this.d.store.getThread(threadId);
        if (!t || this.disposed) return;
        const path = await this.pathOf(t);
        if (!path) return;
        const cursor = fenceCursor(t.provider, path, this.d.store.getCursor(threadId));
        if (cursor) this.d.apply({ type: "native.apply", commandId: "", threadId, events: [], origin: "external", cursor });
      });
    const tracked = next.finally(() => {
      if (this.chains.get(threadId) === tracked) this.chains.delete(threadId);
    });
    this.chains.set(threadId, tracked);
    return next;
  }

  /** The thread's session file on this machine (a plain-SSH thread's: its mirror, brought up to date). */
  async fileOf(threadId: string): Promise<string | null> {
    const t = this.d.store.getThread(threadId);
    return t ? this.pathOf(t) : null;
  }

  private async pathOf(t: ThreadRow): Promise<string | null> {
    const ref = this.d.store.getRef(t.threadId);
    if (!ref?.nativeId) return null;
    const host = this.d.sshHost?.(t.threadId) ?? (ref.host || undefined) ?? t.internal?.host;
    if (host) return this.d.remote ? this.d.remote.sync(t.threadId, host, t, ref.nativeId) : null;
    const p = this.d.localPath(t.threadId);
    if (p && existsSync(p)) return p;
    // A Codex rollout is compressed (and renamed) when it gets old.
    if (t.provider === "codex") {
      const moved = this.d.findRollout?.(ref.nativeId);
      if (moved && existsSync(moved)) return moved;
    }
    return null;
  }

  private label(t: ThreadRow): string {
    return t.availability.holder?.label ?? t.availability.conflict?.label ?? this.labels.get(t.threadId) ?? sourceLabel(t.provider as native.NativeKind);
  }

  private async tail(threadId: string, reason: string): Promise<ReconcileResult> {
    const none = (status: ReconcileResult["status"]): ReconcileResult => ({ turns: 0, messages: 0, status });
    const store = this.d.store;
    const t = store.getThread(threadId);
    const ref = store.getRef(threadId);
    if (!t || t.deletedAt || !ref?.nativeId || !PROVIDERS.has(t.provider)) return none("skipped");
    // Melon's runtime has it, or Melon's turn was handed to the provider: Melon is the writer.
    if (this.d.live(threadId)) return none("skipped");
    const active = t.activeTurnId ? store.getTurn(t.activeTurnId) : undefined;
    if (active && isActive(active.status) && active.dispatchedAt) return none("skipped");
    const path = await this.pathOf(t);
    if (!path) return none("skipped");
    const provider = t.provider as native.NativeKind;
    if (provider === "claude" && !this.d.sshHost?.(threadId)) await this.recoverEmptyTurns(t, path);
    const cursor = store.getCursor(threadId);
    const { status, id } = await native.cursorStatus(path, cursor);
    if (!id) return none("skipped");
    if (status === "new") {
      // A picked-up session never read: its whole history. One picked up before cursors existed already holds its
      // (capped) history and maybe Melon turns since: like a Melon thread, everything in the file so far is in it.
      if (t.origin === "import" && store.countTurns(threadId) === 0) {
        this.importThread(threadId, path);
        return none("import");
      }
      // A Melon thread from before cursors: everything in the file so far is its own.
      const fence = fenceCursor(provider, path, cursor);
      if (fence) this.d.apply({ type: "native.apply", commandId: "", threadId, events: [], origin: "external", cursor: fence });
      return none("new");
    }
    if (status === "rewrite") {
      logDebug("agents", `native file of ${threadId} was rewritten (${reason}): reading it again`);
      const job = startImport(this.importDeps(), threadId, provider, path, { reparse: true, label: this.label(t) });
      await job.done;
      return none("rewrite");
    }
    let turns = 0;
    let messages = 0;
    let firstTurn: string | undefined;
    if (status === "append") {
      const label = this.label(t);
      let last: native.NativeBatch | undefined;
      for await (const b of native.streamNative(provider, path, { from: cursor!.offset ?? 0, state: cursor!.state })) {
        last = b;
        const stats = { turns: 0, messages: 0 } as NonNullable<NativeApplyCommand["stats"]>;
        const next: NativeCursor = {
          ...cursor,
          dev: id.dev,
          ino: id.ino,
          size: id.size,
          mtimeMs: id.mtimeMs,
          offset: b.end,
          lastLineHash: (await native.tailHash(path, b.end)) ?? "",
          state: b.state,
          path,
        };
        this.d.apply({
          type: "native.apply",
          commandId: "",
          threadId,
          events: capOutputs({ mediaDir: this.d.mediaDir }, threadId, b.events),
          origin: "external",
          label,
          cursor: next,
          ...(b.head ? { head: b.head } : {}),
          stats,
        });
        turns += stats.turns;
        messages += stats.messages;
        firstTurn ??= stats.firstTurn;
      }
      // A turn left open after its holder went away (or a minute with no writes and no holder) was cut off.
      const fresh = store.getThread(threadId);
      const quiet = Date.now() - id.mtimeMs > 60_000;
      if (last?.open && fresh && !isExternal(fresh.availability.availability) && (reason === "holder_exit" || quiet))
        this.d.apply({ type: "native.apply", commandId: "", threadId, events: [{ t: "end", turn: last.open, outcome: "interrupted" }], origin: "external" });
      if (firstTurn && (turns || messages)) {
        const when = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        const n = Math.max(messages, turns);
        this.d.apply({ type: "native.apply", commandId: "", threadId, events: [], origin: "external", divider: { turnId: firstTurn, text: `${n} message${n === 1 ? "" : "s"} added in ${label} · ${when}` } });
      }
    }
    if (provider === "claude" && !this.d.sshHost?.(threadId)) {
      const subs = store.getCursor(threadId)?.subs ?? {};
      await syncSubagents(this.importDeps(), threadId, path, subs, "external");
    }
    return { turns, messages, status };
  }

  // ── Follow live (§8) ──────────────────────────────────────────────────────────────────────────────────────────
  /** Keep the thread's timeline fed from its native file while a client follows it. */
  follow(threadId: string, key = "default", o: { subscriber?: boolean } = {}): void {
    const f = this.follows.get(threadId);
    if (f) {
      f.keys.add(key);
      if (o.subscriber) f.subscribers.add(key);
      return;
    }
    const ssh = !!this.d.sshHost?.(threadId);
    const kick = (): void => {
      const cur = this.follows.get(threadId);
      if (!cur) return;
      if (this.d.wanted && cur.keys.size === cur.subscribers.size && !this.d.wanted(threadId)) {
        this.stopFollow(threadId, cur);
        return;
      }
      if (cur.debounce) clearTimeout(cur.debounce);
      cur.debounce = setTimeout(() => {
        cur.debounce = null;
        void this.reconcile(threadId, "follow").catch((e) => logDebug("agents", `follow of ${threadId} failed`, e));
      }, 300);
      cur.debounce.unref?.();
    };
    const pollMs = ssh ? (this.d.pollMs?.ssh ?? 5_000) : (this.d.pollMs?.local ?? 2_000);
    const poll = setInterval(kick, pollMs);
    poll.unref?.();
    const entry: Follow = { keys: new Set([key]), subscribers: new Set(o.subscriber ? [key] : []), watchers: [], poll, debounce: null };
    this.follows.set(threadId, entry);
    if (!ssh) {
      const p = this.d.localPath(threadId);
      if (p) {
        entry.path = p;
        for (const target of [p, join(dirname(p), basename(p, ".jsonl"), "subagents")]) {
          try {
            const w = watch(target, { persistent: false }, kick);
            w.on("error", () => {});
            entry.watchers.push(w);
          } catch {
            /* not there (yet): the poll covers it */
          }
        }
      }
    }
    kick();
  }

  unfollow(threadId: string, key = "default"): void {
    const f = this.follows.get(threadId);
    if (!f) return;
    f.keys.delete(key);
    f.subscribers.delete(key);
    if (!f.keys.size) this.stopFollow(threadId, f);
  }

  following(threadId: string): boolean {
    return this.follows.has(threadId);
  }

  private stopFollow(threadId: string, f: Follow): void {
    clearInterval(f.poll);
    if (f.debounce) clearTimeout(f.debounce);
    for (const w of f.watchers) w.close();
    this.follows.delete(threadId);
  }

  /** Wait for the thread's queued work (tests). */
  async idle(threadId?: string): Promise<void> {
    for (;;) {
      const pending = threadId ? [this.chains.get(threadId), this.imports.get(threadId)?.done] : [...this.chains.values(), ...[...this.imports.values()].map((j) => j.done)];
      const live = pending.filter(Boolean);
      if (!live.length) return;
      await Promise.allSettled(live);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const [id, f] of this.follows) this.stopFollow(id, f);
  }
}

/** The byte offset of the first line of a file that contains `needle`, or null. */
async function lineOffsetOf(path: string, needle: string): Promise<number | null> {
  const want = Buffer.from(needle);
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let pos = 0;
    let carry = Buffer.alloc(0);
    let carryAt = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) return null;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      let start = 0;
      for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, start)) {
        if (data.subarray(start, nl).includes(want)) return carryAt + start;
        start = nl + 1;
      }
      carry = Buffer.from(data.subarray(start));
      carryAt += start;
    }
  } finally {
    await fh.close();
  }
}

/**
 * The fence (§9.3): Melon was the only writer up to the file's end. The cursor moves there, and the parser state is
 * told a Melon turn ended (Claude: the chain head is the file's last record, and anything before it is "earlier",
 * so a `/rewind` past Melon's turn supersedes it). Subagent transcripts written so far are Melon's too.
 */
export function fenceCursor(provider: string, path: string, prev: NativeCursor | undefined): NativeCursor | null {
  if (native.isZstd(path)) return null;
  const id = native.fileId(path);
  if (!id) return null;
  const state = fencedState(provider, path, prev?.state);
  const subs: Record<string, number> = { ...(prev?.subs ?? {}) };
  if (provider === "claude")
    for (const f of native.claudeSubagentFiles(path)) {
      const fid = native.fileId(f.path);
      if (fid) subs[f.agentId] = Math.max(subs[f.agentId] ?? 0, fid.size);
    }
  return {
    dev: id.dev,
    ino: id.ino,
    size: id.size,
    mtimeMs: id.mtimeMs,
    offset: id.size,
    fenceAt: id.size,
    lastLineHash: native.tailHashSync(path, id.size) ?? "",
    ...(state !== undefined ? { state } : {}),
    ...(Object.keys(subs).length ? { subs } : {}),
    path,
  };
}

function fencedState(provider: string, path: string, prev: unknown): unknown {
  if (provider === "claude") {
    const p = (prev && typeof prev === "object" ? prev : { v: 1, items: 0, ring: [], agents: [] }) as native.ClaudeState;
    const head = native.claudeLastUuid(path);
    // Melon's turn counts as a turn and an item: a `/rewind` to before it is a branch that supersedes it.
    return { ...p, open: false, fenced: true, agents: [], items: (p.items ?? 0) + 1, turns: (p.turns ?? 0) + 1, lastItem: `melon:${Date.now()}`, ...(head ? { head } : {}), msg: undefined, usage: undefined, compaction: undefined };
  }
  if (provider === "codex") {
    const p = (prev && typeof prev === "object" ? prev : { v: 1, texts: [] }) as native.CodexState;
    return { ...p, open: false, texts: [], usage: undefined };
  }
  return prev;
}
