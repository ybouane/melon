/**
 * A note's Yjs document bound to a host (docs/NOTES.md §5). The host is whatever stores and relays the note: the Mac
 * Core over RPC, or the Melon Mobile app over the WebKit bridge. This file has no DOM and no editor: the editor binds
 * `session.doc` to ProseMirror, and the session moves updates:
 *
 * - local changes (any transaction whose origin is not `REMOTE`) are merged and pushed at most every `batchMs`;
 * - remote updates are applied with origin `REMOTE`, so they're never pushed back (no echo);
 * - the Markdown (from the editor's serializer) follows local changes, debounced `markdownMs`, riding the next push,
 *   or an `EMPTY_UPDATE` push of its own when nothing else is pending;
 * - a failed push is kept (merged with what comes after) and retried, so nothing typed is lost while the host is down.
 */
import * as Y from "yjs";
import { EMPTY_UPDATE, fromB64, toB64 } from "./b64.js";

export interface NoteOpenResult {
  /** The note's full Yjs state (base64 update). */
  state: string;
  /** Markdown to load into an empty document once (a pending import). */
  seed?: string;
}

/** Where a note lives. One instance per mounted editor. */
export interface NoteHost {
  open(id: string): Promise<NoteOpenResult>;
  /** Persist and relay one (merged) local update; `markdown` is the note's current Markdown when it changed. */
  push(update: string, markdown?: string): Promise<void> | void;
  /** Updates from elsewhere (other editors, the cloud). Returns an unsubscribe. */
  onRemote(cb: (update: string) => void): () => void;
  /** The editor is going away (after a last push). */
  close?(): Promise<void> | void;
  /** A link in the note was clicked. */
  openLink?(url: string): void;
}

/** Transaction origin of updates that came from the host. */
export const REMOTE: unique symbol = Symbol("melon-notes-remote");

export type SaveStatus = "saved" | "saving" | "error";

export interface SessionOptions {
  batchMs?: number;
  markdownMs?: number;
  retryMs?: number;
  onStatus?: (s: SaveStatus) => void;
}

export class NoteSession {
  readonly doc = new Y.Doc();
  private pending: Uint8Array[] = [];
  private buffered: string[] = [];
  private opened = false;
  private closed = false;
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private mdTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private mdDirty = false;
  private lastMarkdown: string | null = null;
  private failedMarkdown: string | undefined;
  private chain: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private failed = false;
  private unsubscribe: (() => void) | null = null;
  private markdownSource: (() => string | null) | null = null;
  private readonly batchMs: number;
  private readonly markdownMs: number;
  private readonly retryMs: number;

  constructor(
    readonly host: NoteHost,
    readonly id: string,
    private readonly opts: SessionOptions = {},
  ) {
    this.batchMs = opts.batchMs ?? 250;
    this.markdownMs = opts.markdownMs ?? 1000;
    this.retryMs = opts.retryMs ?? 2000;
    this.doc.on("update", this.onUpdate);
  }

  /** Subscribe, then load the state (remote updates arriving meanwhile are buffered and applied after it). */
  async open(): Promise<{ seed?: string }> {
    this.unsubscribe = this.host.onRemote((u) => {
      if (this.closed) return;
      if (this.opened) this.applyRemote(u);
      else this.buffered.push(u);
    });
    const { state, seed } = await this.host.open(this.id);
    if (this.closed) return {};
    if (state) this.applyRemote(state);
    for (const u of this.buffered.splice(0)) this.applyRemote(u);
    this.opened = true;
    return seed ? { seed } : {};
  }

  /** Where the Markdown comes from (the editor's serializer); without one, pushes carry no Markdown. */
  setMarkdownSource(fn: (() => string | null) | null): void {
    this.markdownSource = fn;
  }

  /** Whether the document has no content yet (a seed may then be loaded). */
  isEmpty(): boolean {
    return this.doc.getXmlFragment("prosemirror").length === 0;
  }

  /** The full state, for a snapshot (compaction). */
  encodeState(): string {
    return toB64(Y.encodeStateAsUpdate(this.doc));
  }

  applyRemote(update: string): void {
    try {
      Y.applyUpdate(this.doc, fromB64(update), REMOTE);
    } catch (e) {
      console.warn("notes: dropped a malformed update", e);
    }
  }

  /** Push everything pending now (Markdown too, if it changed). */
  flush(withMarkdown = true): Promise<void> {
    clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    let markdown: string | undefined;
    if (withMarkdown && this.mdDirty) {
      clearTimeout(this.mdTimer);
      this.mdTimer = undefined;
      markdown = this.takeMarkdown();
    }
    if (this.failedMarkdown !== undefined && markdown === undefined) markdown = this.failedMarkdown;
    this.failedMarkdown = undefined;
    if (!this.pending.length && markdown === undefined) return this.chain;
    const update = this.pending.length ? toB64(Y.mergeUpdates(this.pending.splice(0))) : EMPTY_UPDATE;
    return this.send(update, markdown);
  }

  /** Last push, unsubscribe, tell the host. Safe to call twice. */
  async close(): Promise<void> {
    if (this.closed) return;
    const last = this.opened ? this.flush(true) : Promise.resolve();
    this.closed = true;
    clearTimeout(this.mdTimer);
    clearTimeout(this.retryTimer);
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.doc.off("update", this.onUpdate);
    await last.catch(() => {});
    await this.host.close?.();
    this.doc.destroy();
  }

  get hasUnsaved(): boolean {
    return this.pending.length > 0 || this.inFlight > 0 || this.failed;
  }

  private onUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === REMOTE || this.closed) return;
    this.pending.push(update);
    this.mdDirty = true;
    this.status();
    if (!this.batchTimer && !this.failed) this.batchTimer = setTimeout(() => void this.flush(false), this.batchMs);
    clearTimeout(this.mdTimer);
    this.mdTimer = setTimeout(() => {
      this.mdTimer = undefined;
      if (!this.failed) void this.flush(true);
    }, this.markdownMs);
  };

  private takeMarkdown(): string | undefined {
    this.mdDirty = false;
    let md: string | null = null;
    try {
      md = this.markdownSource?.() ?? null;
    } catch {
      md = null;
    }
    if (md === null || md === this.lastMarkdown) return undefined;
    this.lastMarkdown = md;
    return md;
  }

  private send(update: string, markdown: string | undefined): Promise<void> {
    this.inFlight++;
    this.status();
    this.chain = this.chain.then(async () => {
      try {
        await this.host.push(update, markdown);
        this.failed = false;
      } catch {
        // Keep it: merged in front of whatever came after, pushed again on the retry.
        this.failed = true;
        this.pending.unshift(fromB64(update));
        if (markdown !== undefined) {
          this.failedMarkdown = markdown;
          this.lastMarkdown = null;
        }
        if (!this.closed) {
          clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => void this.flush(true), this.retryMs);
        }
      } finally {
        this.inFlight--;
        this.status();
      }
    });
    return this.chain;
  }

  private lastStatus: SaveStatus | null = null;
  private status(): void {
    const s: SaveStatus = this.failed ? "error" : this.pending.length || this.inFlight ? "saving" : "saved";
    if (s === this.lastStatus) return;
    this.lastStatus = s;
    this.opts.onStatus?.(s);
  }
}
