/**
 * Notes v2 store (docs/NOTES.md §1, §2, §4): the per-Space tree of folders and notes, each note's Yjs document kept as
 * the append-only pieces (`noteops`) it is synced as, a Markdown cache per note (search, previews, export), seeds of
 * imported notes, and the sync state (cursor, pending flags, HLC). One SQLite file, `<MELON_HOME>/notes.db`.
 *
 * Network-free: `NotesSync` (sync.ts) moves records between this store and Melon Cloud through `collectOutgoing`,
 * `ack` and `applyPulled`. Everything works without it (signed out, no notes key): local changes stay queued.
 *
 * Row states:
 *  - nodes: `data_json` null = deleted (tombstone, kept for last-writer-wins); `pending` = a local change not yet
 *    accepted by Melon Cloud (its `hlc` assigned when it was queued); `in_cloud` = Melon Cloud has some version of it.
 *  - ops: `y` = the piece's bytes (null once tombstoned); `pushed` = Melon Cloud has it (pulled, or accepted); `applied`
 *    = its bytes are part of the note's state (updates always; snapshot parts once every part of the generation is
 *    here); `tomb` = a tombstone waiting to be uploaded (the row goes once it is accepted).
 *  - compactions: a snapshot generation this Core pushed and the ops it merged, tombstoned once every part is accepted.
 */
import * as Y from "yjs";
import { cleanLink } from "@melon/shell-model";
import { RpcError } from "@melon/rpc-protocol";
import type { NoteNode, NoteSearchHit } from "@melon/types";
import { openSqlite, type Db } from "../remote/db.js";
import { logWarn } from "../log.js";
import { GEN_ID, Hlc, NODE_ID, newGen, newNodeId, newUpdateId, parseHlc, snapshotOpId } from "./ids.js";

/** Largest `y` per record (base64 chars) and the bytes it encodes. */
export const PART_B64 = 36_000;
export const PART_BYTES = (PART_B64 / 4) * 3;
/** Compaction thresholds (§2): more than this many live pieces, or more than this many bytes of them. */
export const COMPACT_OPS = 40;
export const COMPACT_BYTES = 200 * 1024;
/** HLC suffix before the cloud session names this device (re-stamped at upload). */
export const PLACEHOLDER_DEVICE = "local";
const MAX_PARTS = 10_000;

export type Collection = "notes" | "noteops";
/** A record as read from Melon Cloud, its `data` already opened (null = tombstone). */
export interface InRecord {
  collection: string;
  id: string;
  data: unknown | null;
  hlc: string;
}
/** A record to upload (plain `data`; the sync seals it). */
export interface OutRecord {
  collection: Collection;
  id: string;
  data: unknown | null;
  hlc: string;
}
/** One `results[]` entry of a push. `current` is the opened stored record (refusals), or null when it didn't open. */
export interface PushResult {
  collection: string;
  id: string;
  accepted: boolean;
  current?: InRecord | null;
}

export interface NotesEvents {
  changed(spaceId: string): void;
  update(id: string, update: string, clientId: string): void;
}

interface NodeRow {
  id: string;
  space_id: string;
  parent_id: string | null;
  kind: string;
  data_json: string | null;
  hlc: string;
  pending: number;
  in_cloud: number;
}
interface OpRow {
  id: string;
  note_id: string;
  space_id: string;
  kind: "update" | "snapshot";
  gen: string | null;
  part: number | null;
  parts: number | null;
  y: Uint8Array | null;
  size: number;
  hlc: string;
  pushed: number;
  applied: number;
  tomb: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY, space_id TEXT NOT NULL, parent_id TEXT, kind TEXT NOT NULL, data_json TEXT,
    hlc TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0, in_cloud INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS nodes_space ON nodes(space_id, parent_id);
  CREATE INDEX IF NOT EXISTS nodes_pending ON nodes(pending);
  CREATE TABLE IF NOT EXISTS ops (
    id TEXT PRIMARY KEY, note_id TEXT NOT NULL, space_id TEXT NOT NULL, kind TEXT NOT NULL,
    gen TEXT, part INTEGER, parts INTEGER, y BLOB, size INTEGER NOT NULL DEFAULT 0, hlc TEXT NOT NULL,
    pushed INTEGER NOT NULL DEFAULT 0, applied INTEGER NOT NULL DEFAULT 0, tomb INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ops_note ON ops(note_id);
  CREATE INDEX IF NOT EXISTS ops_gen ON ops(gen);
  CREATE INDEX IF NOT EXISTS ops_pushed ON ops(pushed);
  CREATE TABLE IF NOT EXISTS markdown (note_id TEXT PRIMARY KEY, markdown TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS seeds (note_id TEXT PRIMARY KEY, markdown TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS compactions (gen TEXT PRIMARY KEY, note_id TEXT NOT NULL, op_ids TEXT NOT NULL, created_at INTEGER NOT NULL);
`;

const b64 = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString("base64");
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const invalid = (m: string) => new RpcError("invalid_params", m);
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** An empty title stays empty: clients show "Untitled" as a placeholder (it isn't text a person types after). */
function cleanTitle(t: unknown): string {
  if (typeof t !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const s = t.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500);
  return s;
}
function cleanIcon(i: unknown): string | null {
  if (i === null || i === undefined) return null;
  if (typeof i !== "string") throw invalid("icon must be an emoji or null");
  const s = i.trim();
  if (!s) return null;
  if (s.length > 32 || [...segmenter.segment(s)].length !== 1) throw invalid("icon must be one emoji");
  return s;
}
/** A website's address (null: none). Never with a name and password in it: the note may be shared. */
function cleanURL(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  let u: URL | null = null;
  try {
    u = new URL(String(v));
  } catch {
    /* refused below */
  }
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.href.length > 4096) throw invalid("url must be a website's address");
  u.username = u.password = "";
  return u.href;
}
/** The same page however it was reached: no scheme, "www.", trailing slash, tracking, or place in the page. */
function pageKey(raw: string): { site: string; page: string } | null {
  try {
    const u = new URL(cleanLink(raw));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const site = u.host.replace(/^www\./, "");
    return { site, page: site + u.pathname.replace(/\/+$/, "") + u.search };
  } catch {
    return null;
  }
}
function decodeUpdate(s: unknown): Uint8Array {
  if (typeof s !== "string" || !s) throw invalid("update must be base64");
  const u = new Uint8Array(Buffer.from(s, "base64"));
  if (!u.length || !validUpdate(u)) throw invalid("update is not a Yjs update");
  return u;
}
function validUpdate(u: Uint8Array): boolean {
  try {
    Y.decodeUpdate(u);
    return true;
  } catch {
    return false;
  }
}
const sortNodes = (a: NoteNode, b: NoteNode) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A pulled Node, normalized; null when it isn't one. */
function validNode(d: unknown, id: string): NoteNode | null {
  if (!isObj(d)) return null;
  const { spaceId, parentId, kind, title, icon, order, url, createdAt, updatedAt } = d;
  if (!NODE_ID.test(id) || (d.id !== undefined && d.id !== id)) return null;
  if (typeof spaceId !== "string" || !spaceId || (kind !== "folder" && kind !== "note")) return null;
  if (parentId !== null && parentId !== undefined && typeof parentId !== "string") return null;
  if (typeof title !== "string" || (icon !== null && icon !== undefined && typeof icon !== "string")) return null;
  if (typeof order !== "number" || !Number.isFinite(order)) return null;
  const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  const link = typeof url === "string" && url.length <= 4096 && /^https?:\/\//i.test(url) ? { url } : {};
  return { id, spaceId, parentId: parentId ?? null, kind, title, icon: icon ?? null, order, ...link, createdAt: num(createdAt), updatedAt: num(updatedAt) };
}

interface OpData {
  noteId: string;
  spaceId: string;
  kind: "update" | "snapshot";
  y: string;
  gen?: string;
  part?: number;
  parts?: number;
}
function validOp(d: unknown, id: string): OpData | null {
  if (!isObj(d)) return null;
  const { noteId, spaceId, kind, y, gen, part, parts } = d;
  if (typeof noteId !== "string" || !NODE_ID.test(noteId) || typeof spaceId !== "string" || typeof y !== "string" || !y) return null;
  if (kind === "update") return { noteId, spaceId, kind, y };
  if (kind !== "snapshot" || typeof gen !== "string" || !GEN_ID.test(gen)) return null;
  if (!Number.isSafeInteger(part) || !Number.isSafeInteger(parts)) return null;
  const p = part as number, n = parts as number;
  if (p < 0 || n < 1 || n > MAX_PARTS || p >= n || id !== snapshotOpId(gen, p)) return null;
  return { noteId, spaceId, kind, y, gen, part: p, parts: n };
}

export class NotesStore {
  readonly db: Db;
  private readonly hlc: Hlc;
  /** Docs of notes open in an editor (built from the stored pieces, kept current with every applied piece). */
  private readonly docs = new Map<string, Y.Doc>();
  /** Editors (clientId) per open note. */
  private readonly clients = new Map<string, Set<string>>();
  /** `collection/id` of records being uploaded right now. */
  private readonly inflight = new Set<string>();
  private readonly reported = new Set<string>();
  /** Spaces whose notes are uploaded (the cloud session's `notesSpaces`); empty without a session. */
  synced = new Set<string>();
  /** A local change is queued (the sync debounces a push). */
  onLocalChange: () => void = () => {};

  constructor(
    path: string,
    private readonly ev: NotesEvents,
    private readonly now: () => number = Date.now,
  ) {
    this.db = openSqlite(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
    this.setMeta("schema", "1");
    this.hlc = new Hlc(now, (ms, c) => this.setMeta("hlc", `${ms}:${c}`));
    const saved = this.meta("hlc")?.split(":").map(Number);
    if (saved && saved.length === 2 && saved.every(Number.isFinite)) this.hlc.restore(saved[0]!, saved[1]!);
  }

  shutdown(): void {
    this.docs.forEach((d) => d.destroy());
    this.docs.clear();
    this.db.close();
  }

  // ── meta ───────────────────────────────────────────────────────────────────────────────────────────

  meta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined)?.value;
  }
  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }
  get deviceId(): string {
    return this.meta("device_id") || PLACEHOLDER_DEVICE;
  }
  get cursor(): number {
    return Number(this.meta("cursor") ?? 0) || 0;
  }
  get resetPending(): boolean {
    return this.meta("reset_pending") === "1";
  }
  private tick(): string {
    return this.hlc.next(this.deviceId);
  }

  // ── tree ───────────────────────────────────────────────────────────────────────────────────────────

  private row(id: string): NodeRow | undefined {
    return this.db.prepare("SELECT * FROM nodes WHERE id=?").get(id) as NodeRow | undefined;
  }
  node(id: string): NoteNode | null {
    const r = this.row(id);
    return r?.data_json ? (JSON.parse(r.data_json) as NoteNode) : null;
  }
  private requireNode(id: unknown, kind?: "note" | "folder"): NoteNode {
    const n = typeof id === "string" ? this.node(id) : null;
    if (!n || (kind && n.kind !== kind)) throw new RpcError("not_found", `no such ${kind ?? "node"}: ${String(id)}`);
    return n;
  }
  tree(spaceId: string): NoteNode[] {
    return (this.db.prepare("SELECT data_json FROM nodes WHERE space_id=? AND data_json IS NOT NULL").all(spaceId) as { data_json: string }[]).map(
      (r) => JSON.parse(r.data_json) as NoteNode,
    );
  }
  private siblings(spaceId: string, parentId: string | null): NoteNode[] {
    return (
      this.db.prepare("SELECT data_json FROM nodes WHERE space_id=? AND parent_id IS ? AND data_json IS NOT NULL").all(spaceId, parentId) as { data_json: string }[]
    )
      .map((r) => JSON.parse(r.data_json) as NoteNode)
      .sort(sortNodes);
  }
  private orderFor(spaceId: string, parentId: string | null, afterId?: string, exclude?: string): number {
    const sibs = this.siblings(spaceId, parentId).filter((n) => n.id !== exclude);
    const i = afterId ? sibs.findIndex((n) => n.id === afterId) : -1;
    if (i >= 0) {
      const a = sibs[i]!, next = sibs[i + 1];
      return next && next.order > a.order ? (a.order + next.order) / 2 : a.order + 1;
    }
    return sibs.length ? sibs[sibs.length - 1]!.order + 1 : 1;
  }
  private checkParent(spaceId: string, parentId: unknown): string | null {
    if (parentId === null || parentId === undefined) return null;
    const p = typeof parentId === "string" ? this.node(parentId) : null;
    if (!p || p.kind !== "folder" || p.spaceId !== spaceId) throw invalid("parentId must be a folder of the same Space");
    return p.id;
  }
  /** Write a node locally: a new HLC, pending upload. */
  private writeNode(n: NoteNode): void {
    this.db
      .prepare(
        `INSERT INTO nodes(id,space_id,parent_id,kind,data_json,hlc,pending,in_cloud) VALUES(?,?,?,?,?,?,1,0)
         ON CONFLICT(id) DO UPDATE SET space_id=excluded.space_id, parent_id=excluded.parent_id, kind=excluded.kind,
           data_json=excluded.data_json, hlc=excluded.hlc, pending=1`,
      )
      .run(n.id, n.spaceId, n.parentId, n.kind, JSON.stringify(n), this.tick());
  }

  create(p: { spaceId: string; parentId: string | null; kind: "folder" | "note"; title?: string; icon?: string | null; url?: string | null; afterId?: string; markdown?: string }): NoteNode {
    if (typeof p?.spaceId !== "string" || !p.spaceId) throw invalid("spaceId required");
    if (p.kind !== "folder" && p.kind !== "note") throw invalid("kind must be folder or note");
    const icon = cleanIcon(p.icon);
    const url = p.kind === "note" ? cleanURL(p.url) : null;
    const node = this.db.transaction(() => {
      const parentId = this.checkParent(p.spaceId, p.parentId);
      const t = this.now();
      const n: NoteNode = {
        id: newNodeId(),
        spaceId: p.spaceId,
        parentId,
        kind: p.kind,
        title: cleanTitle(p.title),
        icon,
        order: this.orderFor(p.spaceId, parentId, p.afterId),
        ...(url ? { url } : {}),
        createdAt: t,
        updatedAt: t,
      };
      this.writeNode(n);
      if (n.kind === "note" && typeof p.markdown === "string" && p.markdown) {
        this.db.prepare("INSERT INTO seeds(note_id,markdown) VALUES(?,?)").run(n.id, p.markdown);
        this.setMarkdown(n.id, p.markdown);
      }
      return n;
    })();
    this.ev.changed(node.spaceId);
    this.onLocalChange();
    return node;
  }

  updateNode(p: { id: string; title?: string; icon?: string | null; url?: string | null; parentId?: string | null; order?: number }): NoteNode {
    const node = this.db.transaction(() => {
      const n = { ...this.requireNode(p?.id) };
      if (p.title !== undefined) n.title = cleanTitle(p.title);
      if (p.icon !== undefined) n.icon = cleanIcon(p.icon);
      if (p.url !== undefined) {
        const url = cleanURL(p.url);
        if (url && n.kind !== "note") throw invalid("only a note can have a website");
        if (url) n.url = url;
        else delete n.url;
      }
      let moved = false;
      if (p.parentId !== undefined && p.parentId !== n.parentId) {
        const parentId = this.checkParent(n.spaceId, p.parentId);
        // No loops: the new parent can't be the node or one of its descendants.
        for (let at = parentId, hops = 0; at && hops < 10_000; hops++) {
          if (at === n.id) throw invalid("can't move a folder into itself");
          at = this.node(at)?.parentId ?? null;
        }
        n.parentId = parentId;
        moved = true;
      }
      if (p.order !== undefined) {
        if (typeof p.order !== "number" || !Number.isFinite(p.order)) throw invalid("order must be a finite number");
        n.order = p.order;
      } else if (moved) n.order = this.orderFor(n.spaceId, n.parentId, undefined, n.id);
      n.updatedAt = this.now();
      this.writeNode(n);
      return n;
    })();
    this.ev.changed(node.spaceId);
    this.onLocalChange();
    return node;
  }

  /** A Space's notes about the page at `url`, then those about its whole site (linked to its front page). */
  forUrl(spaceId: string, url: string): NoteNode[] {
    const at = typeof url === "string" ? pageKey(url) : null;
    if (!at) return [];
    const page: NoteNode[] = [];
    const site: NoteNode[] = [];
    for (const n of this.tree(spaceId)) {
      const k = n.url ? pageKey(n.url) : null;
      if (k?.page === at.page) page.push(n);
      else if (k && k.page === at.site) site.push(n);
    }
    const latest = (a: NoteNode, b: NoteNode) => b.updatedAt - a.updatedAt;
    return [...page.sort(latest), ...site.sort(latest)];
  }

  /** Remove a node (a folder with every descendant) and every piece of the removed notes. Unknown ids: no-op. */
  remove(id: string): void {
    const n = typeof id === "string" ? this.node(id) : null;
    if (!n) return;
    this.db.transaction(() => {
      const all = this.tree(n.spaceId);
      const kids = new Map<string, NoteNode[]>();
      for (const x of all) if (x.parentId) kids.set(x.parentId, [...(kids.get(x.parentId) ?? []), x]);
      const gone: NoteNode[] = [];
      const seen = new Set<string>();
      for (const q = [n]; q.length; ) {
        const x = q.shift()!;
        if (seen.has(x.id)) continue;
        seen.add(x.id);
        gone.push(x);
        if (x.kind === "folder") q.push(...(kids.get(x.id) ?? []));
      }
      const tomb = this.db.prepare("UPDATE nodes SET data_json=NULL, hlc=?, pending=1 WHERE id=?");
      for (const x of gone) {
        tomb.run(this.tick(), x.id);
        if (x.kind === "note") this.dropNoteOps(x.id);
      }
    })();
    this.ev.changed(n.spaceId);
    this.onLocalChange();
  }

  /** Remove every note and folder of a Space (the Space is being deleted). Returns how many notes went. */
  removeSpace(spaceId: string): number {
    if (typeof spaceId !== "string" || !spaceId) return 0;
    let notes = 0;
    this.db.transaction(() => {
      const tomb = this.db.prepare("UPDATE nodes SET data_json=NULL, hlc=?, pending=1 WHERE id=?");
      for (const x of this.tree(spaceId)) {
        tomb.run(this.tick(), x.id);
        if (x.kind === "note") {
          notes++;
          this.dropNoteOps(x.id);
        }
      }
    })();
    this.ev.changed(spaceId);
    this.onLocalChange();
    return notes;
  }

  /** A note removed here: pieces Melon Cloud has (or is receiving) become tombstones to upload, the rest go. */
  private dropNoteOps(noteId: string): void {
    for (const r of this.db.prepare("SELECT id, pushed, tomb FROM ops WHERE note_id=?").all(noteId) as OpRow[]) {
      if (r.tomb) continue;
      if (r.pushed || this.inflight.has(`noteops/${r.id}`)) this.tombOp(r.id);
      else this.db.prepare("DELETE FROM ops WHERE id=?").run(r.id);
    }
    this.forgetNoteLocal(noteId);
  }
  private tombOp(id: string): void {
    this.db.prepare("UPDATE ops SET y=NULL, size=0, tomb=1, pushed=0, applied=0, hlc=? WHERE id=?").run(this.tick(), id);
  }
  private forgetNoteLocal(noteId: string): void {
    this.db.prepare("DELETE FROM markdown WHERE note_id=?").run(noteId);
    this.db.prepare("DELETE FROM seeds WHERE note_id=?").run(noteId);
    this.db.prepare("DELETE FROM compactions WHERE note_id=?").run(noteId);
    this.docs.get(noteId)?.destroy();
    this.docs.delete(noteId);
  }

  // ── documents ──────────────────────────────────────────────────────────────────────────────────────

  /** The applied pieces of a note, each one Yjs update (a snapshot generation's parts concatenated). */
  private pieces(noteId: string): Uint8Array[] {
    const rows = this.db
      .prepare("SELECT * FROM ops WHERE note_id=? AND applied=1 AND tomb=0 AND y IS NOT NULL ORDER BY created_at, rowid")
      .all(noteId) as OpRow[];
    const out: Uint8Array[] = [];
    const gens = new Map<string, OpRow[]>();
    for (const r of rows) {
      if (r.kind === "snapshot" && r.gen) {
        if (!gens.has(r.gen)) {
          gens.set(r.gen, []);
          out.push(new Uint8Array(0)); // placeholder, keeps the order
        }
        gens.get(r.gen)!.push(r);
      } else out.push(new Uint8Array(r.y!));
    }
    let gi = 0;
    const gs = [...gens.values()];
    return out
      .map((u) => (u.length ? u : new Uint8Array(Buffer.concat(gs[gi++]!.sort((a, b) => a.part! - b.part!).map((r) => r.y!)))))
      .filter((u) => u.length);
  }
  private docFor(noteId: string, keep: boolean): Y.Doc {
    const cached = this.docs.get(noteId);
    if (cached) return cached;
    const doc = new Y.Doc();
    for (const u of this.pieces(noteId)) {
      try {
        Y.applyUpdate(doc, u);
      } catch (e) {
        this.reportOnce(`apply/${noteId}`, `a piece of note ${noteId} doesn't apply`, e);
      }
    }
    if (keep) this.docs.set(noteId, doc);
    return doc;
  }
  private applyToOpenDoc(noteId: string, u: Uint8Array): void {
    const doc = this.docs.get(noteId);
    if (!doc) return;
    try {
      Y.applyUpdate(doc, u, "remote");
    } catch (e) {
      this.reportOnce(`apply/${noteId}`, `an update of note ${noteId} doesn't apply`, e);
    }
  }

  open(id: string, clientId: string): { state: string; seed?: string } {
    this.requireNode(id, "note");
    if (typeof clientId === "string" && clientId) {
      if (!this.clients.has(id)) this.clients.set(id, new Set());
      this.clients.get(id)!.add(clientId);
    }
    const doc = this.docFor(id, true);
    const state = b64(Y.encodeStateAsUpdate(doc));
    const seed = (this.db.prepare("SELECT markdown FROM seeds WHERE note_id=?").get(id) as { markdown: string } | undefined)?.markdown;
    return seed !== undefined && doc.getXmlFragment("prosemirror").length === 0 ? { state, seed } : { state };
  }

  push(p: { id: string; update: string; markdown?: string; clientId: string }): void {
    const n = this.requireNode(p?.id, "note");
    const u = decodeUpdate(p.update);
    if (!this.changes(n.id, u)) {
      // Markdown only (the editor sends an empty update, "AAA="): cache it, nothing to sync or broadcast.
      if (typeof p.markdown === "string") this.setMarkdown(n.id, p.markdown);
      return;
    }
    this.db.transaction(() => {
      this.storeLocalUpdate(n, u);
      if (typeof p.markdown === "string") this.setMarkdown(n.id, p.markdown);
      this.db.prepare("DELETE FROM seeds WHERE note_id=?").run(n.id);
    })();
    this.applyToOpenDoc(n.id, u);
    this.ev.update(n.id, p.update, typeof p.clientId === "string" ? p.clientId : "");
    this.maybeCompact(n.id);
    this.onLocalChange();
  }

  /** Does this update change the note? An empty update never does; against an open doc, one it already has doesn't either. */
  private changes(noteId: string, u: Uint8Array): boolean {
    const d = Y.decodeUpdate(u);
    if (!d.structs.length && !d.ds.clients.size) return false;
    const doc = this.docs.get(noteId);
    if (!doc || d.ds.clients.size) return true;
    const sv = Y.encodeStateVector(doc);
    const missing = Y.diffUpdate(u, sv);
    return Y.decodeUpdate(missing).structs.length > 0;
  }

  close(id: string, clientId: string): void {
    const set = this.clients.get(id);
    set?.delete(clientId);
    if (set && set.size) return;
    this.clients.delete(id);
    if (this.node(id)) this.maybeCompact(id);
    this.docs.get(id)?.destroy();
    this.docs.delete(id);
  }

  isOpen(id: string): boolean {
    return (this.clients.get(id)?.size ?? 0) > 0;
  }

  private insertOp(o: { id: string; noteId: string; spaceId: string; kind: "update" | "snapshot"; gen?: string; part?: number; parts?: number; y: Uint8Array; hlc: string; pushed: boolean; applied: boolean }): void {
    this.db
      .prepare("INSERT INTO ops(id,note_id,space_id,kind,gen,part,parts,y,size,hlc,pushed,applied,tomb,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)")
      .run(o.id, o.noteId, o.spaceId, o.kind, o.gen ?? null, o.part ?? null, o.parts ?? null, o.y, o.y.byteLength, o.hlc, o.pushed, o.applied, this.now());
  }
  /** One local update: an `update` piece, or a snapshot generation of its own when it is too big for one record. */
  private storeLocalUpdate(n: NoteNode, u: Uint8Array): void {
    if (u.byteLength <= PART_BYTES)
      this.insertOp({ id: newUpdateId(), noteId: n.id, spaceId: n.spaceId, kind: "update", y: u, hlc: this.tick(), pushed: false, applied: true });
    else this.insertSnapshot(n, u);
  }
  private insertSnapshot(n: NoteNode, u: Uint8Array): string {
    const gen = newGen();
    const parts = Math.max(1, Math.ceil(u.byteLength / PART_BYTES));
    for (let i = 0; i < parts; i++)
      this.insertOp({
        id: snapshotOpId(gen, i), noteId: n.id, spaceId: n.spaceId, kind: "snapshot", gen, part: i, parts,
        y: u.slice(i * PART_BYTES, (i + 1) * PART_BYTES), hlc: this.tick(), pushed: false, applied: true,
      });
    return gen;
  }

  // ── Markdown cache + search ────────────────────────────────────────────────────────────────────────

  private setMarkdown(noteId: string, md: string): void {
    this.db
      .prepare("INSERT INTO markdown(note_id,markdown,updated_at) VALUES(?,?,?) ON CONFLICT(note_id) DO UPDATE SET markdown=excluded.markdown, updated_at=excluded.updated_at")
      .run(noteId, md, this.now());
  }
  markdown(id: string): string {
    this.requireNode(id, "note");
    const r = this.db.prepare("SELECT markdown FROM markdown WHERE note_id=?").get(id) as { markdown: string } | undefined;
    return r?.markdown ?? "";
  }
  search(spaceId: string, q: string): NoteSearchHit[] {
    const needle = typeof q === "string" ? q.trim().toLowerCase() : "";
    if (!needle) return [];
    const md = new Map(
      (this.db
        .prepare("SELECT m.note_id, m.markdown FROM markdown m JOIN nodes n ON n.id=m.note_id WHERE n.space_id=? AND n.data_json IS NOT NULL")
        .all(spaceId) as { note_id: string; markdown: string }[]).map((r) => [r.note_id, r.markdown]),
    );
    const titled: NoteSearchHit[] = [], bodied: NoteSearchHit[] = [];
    for (const n of this.tree(spaceId).filter((x) => x.kind === "note").sort((a, b) => b.updatedAt - a.updatedAt)) {
      const text = md.get(n.id) ?? "";
      const at = text.toLowerCase().indexOf(needle);
      const snippet = at >= 0 ? snippetAt(text, at, needle.length) : "";
      if (n.title.toLowerCase().includes(needle)) titled.push({ id: n.id, title: n.title, icon: n.icon, snippet });
      else if (at >= 0) bodied.push({ id: n.id, title: n.title, icon: n.icon, snippet });
    }
    return [...titled, ...bodied].slice(0, 50);
  }

  // ── compaction (§2) ────────────────────────────────────────────────────────────────────────────────

  private compactionLists(noteId: string): { gen: string; ids: string[] }[] {
    return (this.db.prepare("SELECT gen, op_ids FROM compactions WHERE note_id=?").all(noteId) as { gen: string; op_ids: string }[]).map((r) => ({
      gen: r.gen,
      ids: JSON.parse(r.op_ids) as string[],
    }));
  }
  /** Live pieces of a note not already waiting to be tombstoned by a compaction. */
  liveStats(noteId: string): { count: number; bytes: number } {
    const waiting = new Set(this.compactionLists(noteId).flatMap((c) => c.ids));
    const rows = this.db.prepare("SELECT id, size FROM ops WHERE note_id=? AND applied=1 AND tomb=0 AND y IS NOT NULL").all(noteId) as OpRow[];
    let count = 0, bytes = 0;
    for (const r of rows) if (!waiting.has(r.id)) [count, bytes] = [count + 1, bytes + r.size];
    return { count, bytes };
  }
  maybeCompact(noteId: string): string | null {
    const { count, bytes } = this.liveStats(noteId);
    return count > COMPACT_OPS || bytes > COMPACT_BYTES ? this.compact(noteId) : null;
  }
  /**
   * Push the note's full state as a new snapshot generation; the pieces it merged are tombstoned once every part is
   * accepted (`finalizeCompactions`). Pieces Melon Cloud never had (and isn't receiving) just go now: the snapshot holds them.
   */
  compact(noteId: string): string | null {
    const n = this.node(noteId);
    if (!n || n.kind !== "note") return null;
    const doc = this.docFor(noteId, false);
    const state = Y.encodeStateAsUpdate(doc);
    if (!this.docs.has(noteId)) doc.destroy();
    const gen = this.db.transaction(() => {
      const before = this.db.prepare("SELECT id FROM ops WHERE note_id=? AND applied=1 AND tomb=0 AND y IS NOT NULL").all(noteId) as { id: string }[];
      const merged = new Set([...before.map((r) => r.id), ...this.compactionLists(noteId).flatMap((c) => c.ids)]);
      const gen = this.insertSnapshot(n, state);
      const wait: string[] = [];
      for (const id of merged) {
        const r = this.db.prepare("SELECT id, pushed, tomb FROM ops WHERE id=?").get(id) as OpRow | undefined;
        if (!r || r.tomb) continue;
        if (r.pushed || this.inflight.has(`noteops/${id}`)) wait.push(id);
        else this.db.prepare("DELETE FROM ops WHERE id=?").run(id);
      }
      this.db.prepare("DELETE FROM compactions WHERE note_id=?").run(noteId);
      if (wait.length) this.db.prepare("INSERT INTO compactions(gen,note_id,op_ids,created_at) VALUES(?,?,?,?)").run(gen, noteId, JSON.stringify(wait), this.now());
      return gen;
    })();
    this.onLocalChange();
    return gen;
  }
  /** Compactions whose every part was accepted: tombstone the pieces they merged. */
  finalizeCompactions(): void {
    let queued = false;
    for (const c of this.db.prepare("SELECT gen, op_ids FROM compactions").all() as { gen: string; op_ids: string }[]) {
      const parts = this.db.prepare("SELECT id, pushed FROM ops WHERE gen=? AND tomb=0").all(c.gen) as OpRow[];
      if (parts.some((r) => !r.pushed || this.inflight.has(`noteops/${r.id}`))) continue;
      const ids = JSON.parse(c.op_ids) as string[];
      if (ids.some((id) => this.inflight.has(`noteops/${id}`))) continue;
      this.db.transaction(() => {
        for (const id of ids) {
          const r = this.db.prepare("SELECT id, pushed, tomb FROM ops WHERE id=?").get(id) as OpRow | undefined;
          if (!r || r.tomb) continue;
          if (r.pushed) {
            this.tombOp(id);
            queued = true;
          } else this.db.prepare("DELETE FROM ops WHERE id=?").run(id);
        }
        this.db.prepare("DELETE FROM compactions WHERE gen=?").run(c.gen);
      })();
    }
    if (queued) this.onLocalChange();
  }

  // ── sync ───────────────────────────────────────────────────────────────────────────────────────────

  private reportOnce(key: string, what: string, err?: unknown): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    logWarn("notes", what, err);
  }
  reportUnopened(collection: string, id: string): void {
    this.reportOnce(`open/${collection}/${id}`, `ignoring ${collection}/${id}: it doesn't open with the notes keys`);
  }

  /** The device id at Melon Cloud. Another device id than before (another account or a new sign-in): pull everything again. */
  setDevice(deviceId: string): void {
    if (!deviceId || deviceId === this.meta("device_id")) return;
    const had = this.meta("device_id");
    this.setMeta("device_id", deviceId);
    if (had) {
      this.setMeta("synced_spaces", "[]");
      this.beginReset();
    }
  }
  /** The Spaces this Mac syncs. A Space that starts syncing uploads its whole notes state. */
  setSyncedSpaces(spaces: string[]): void {
    this.synced = new Set(spaces);
    const before = new Set(JSON.parse(this.meta("synced_spaces") ?? "[]") as string[]);
    this.setMeta("synced_spaces", JSON.stringify([...this.synced]));
    if (this.resetPending) return; // the reset re-queues every synced Space once the pull is done
    for (const s of this.synced) if (!before.has(s)) this.requeueSpace(s);
  }
  /** Melon Cloud lost track of us (`reset`): pull from 0; what it no longer has is uploaded again afterwards. */
  beginReset(): void {
    this.db.transaction(() => {
      this.setMeta("cursor", "0");
      this.setMeta("reset_pending", "1");
      this.db.exec("UPDATE nodes SET in_cloud=0");
      this.db.exec("UPDATE ops SET pushed=0 WHERE tomb=0");
    })();
  }
  finishReset(): void {
    this.setMeta("reset_pending", "0");
    for (const s of this.synced) this.requeueSpace(s);
    this.onLocalChange();
  }
  /** Queue a Space's notes state Melon Cloud doesn't have: every such node, and one snapshot per note with several new pieces. */
  requeueSpace(spaceId: string): void {
    this.db.transaction(() => {
      for (const r of this.db.prepare("SELECT id FROM nodes WHERE space_id=? AND data_json IS NOT NULL AND in_cloud=0 AND pending=0").all(spaceId) as { id: string }[])
        this.db.prepare("UPDATE nodes SET pending=1, hlc=? WHERE id=?").run(this.tick(), r.id);
    })();
    const notes = this.db
      .prepare("SELECT note_id, COUNT(*) AS c FROM ops WHERE space_id=? AND pushed=0 AND tomb=0 AND applied=1 AND y IS NOT NULL GROUP BY note_id")
      .all(spaceId) as { note_id: string; c: number }[];
    for (const r of notes) if (r.c > 1) this.compact(r.note_id);
    this.onLocalChange();
  }

  /** Up to `limit` records to upload (Spaces in `synced` only), marked in flight until `ack` or `release`. */
  collectOutgoing(limit = 500): OutRecord[] {
    if (!this.synced.size || this.resetPending) return [];
    const spaces = [...this.synced];
    const inList = spaces.map(() => "?").join(",");
    const out: OutRecord[] = [];
    const device = this.deviceId;
    const stamp = (hlc: string, table: "nodes" | "ops", id: string): string => {
      if (device === PLACEHOLDER_DEVICE || parseHlc(hlc)?.device === device) return hlc;
      const h = this.tick();
      this.db.prepare(`UPDATE ${table} SET hlc=? WHERE id=?`).run(h, id);
      return h;
    };
    for (const r of this.db.prepare(`SELECT * FROM nodes WHERE pending=1 AND space_id IN (${inList}) LIMIT ?`).all(...spaces, limit + this.inflight.size) as NodeRow[]) {
      if (out.length >= limit) break;
      if (this.inflight.has(`notes/${r.id}`)) continue;
      if (!r.data_json && !r.in_cloud) {
        // Deleted before Melon Cloud ever had it: nothing to tell anyone.
        this.db.prepare("UPDATE nodes SET pending=0 WHERE id=? AND hlc=?").run(r.id, r.hlc);
        continue;
      }
      out.push({ collection: "notes", id: r.id, data: r.data_json ? JSON.parse(r.data_json) : null, hlc: stamp(r.hlc, "nodes", r.id) });
    }
    if (out.length < limit)
      for (const r of this.db
        .prepare(`SELECT * FROM ops WHERE pushed=0 AND (y IS NOT NULL OR tomb=1) AND space_id IN (${inList}) ORDER BY created_at, rowid LIMIT ?`)
        .all(...spaces, limit + this.inflight.size) as OpRow[]) {
        if (out.length >= limit) break;
        if (this.inflight.has(`noteops/${r.id}`)) continue;
        const data = r.tomb
          ? null
          : r.kind === "update"
            ? { noteId: r.note_id, spaceId: r.space_id, kind: "update", y: b64(r.y!) }
            : { noteId: r.note_id, spaceId: r.space_id, kind: "snapshot", gen: r.gen, part: r.part, parts: r.parts, y: b64(r.y!) };
        out.push({ collection: "noteops", id: r.id, data, hlc: stamp(r.hlc, "ops", r.id) });
      }
    for (const r of out) this.inflight.add(`${r.collection}/${r.id}`);
    return out;
  }
  /** An upload failed: its records are queued again. */
  release(sent: OutRecord[]): void {
    for (const r of sent) this.inflight.delete(`${r.collection}/${r.id}`);
  }
  /** Push results: accepted records stop being pending; a refusal's `current` is taken as a pulled record. */
  ack(sent: OutRecord[], results: PushResult[]): void {
    const byKey = new Map(results.map((r) => [`${r.collection}/${r.id}`, r]));
    const pulled: InRecord[] = [];
    this.db.transaction(() => {
      for (const s of sent) {
        const key = `${s.collection}/${s.id}`;
        this.inflight.delete(key);
        const r = byKey.get(key);
        if (!r) continue;
        if (r.accepted || !r.current) {
          // Accepted, or refused with a stored version we can't read (it wins: we never retry forever).
          if (!r.accepted) this.reportOnce(`refused/${key}`, `Melon Cloud kept a newer ${key} this Mac can't open`);
          if (s.collection === "notes") this.db.prepare("UPDATE nodes SET pending=0, in_cloud=1 WHERE id=? AND hlc=?").run(s.id, s.hlc);
          else if (s.data === null) this.db.prepare("DELETE FROM ops WHERE id=? AND hlc=? AND tomb=1").run(s.id, s.hlc);
          else this.db.prepare("UPDATE ops SET pushed=1 WHERE id=? AND hlc=? AND tomb=0").run(s.id, s.hlc);
        } else pulled.push(r.current);
      }
    })();
    if (pulled.length) this.applyPulled(pulled);
    this.finalizeCompactions();
  }

  /**
   * Records read from Melon Cloud (opened; others filtered out by the caller), in `seq` order. `notes`: last writer wins
   * by `hlc` (a pending local change wins only with a greater one). `noteops`: updates applied at once, snapshot parts
   * once every part of the generation is here, tombstones drop the stored piece. `cursor` is saved with them.
   */
  applyPulled(records: InRecord[], cursor?: number): void {
    const changed = new Set<string>();
    const updates: { id: string; u: Uint8Array }[] = [];
    const touched = new Set<string>();
    this.db.transaction(() => {
      for (const r of records) {
        if (typeof r?.id !== "string" || typeof r.hlc !== "string") continue;
        this.hlc.observe(r.hlc);
        if (r.collection === "notes") this.applyNode(r, changed);
        else if (r.collection === "noteops") this.applyOp(r, updates, touched);
      }
      if (cursor !== undefined) this.setMeta("cursor", String(cursor));
    })();
    for (const { id, u } of updates) {
      this.applyToOpenDoc(id, u);
      this.ev.update(id, b64(u), "cloud");
    }
    for (const s of changed) if (s) this.ev.changed(s);
    this.finalizeCompactions();
    for (const id of touched) if (this.isOpen(id)) this.maybeCompact(id);
  }

  private applyNode(r: InRecord, changed: Set<string>): void {
    const local = this.row(r.id);
    if (local) {
      const newer = r.hlc > local.hlc;
      if (!newer) {
        // Ours is newer (pending or not) or it is the same write: keep ours. Melon Cloud has a version either way.
        this.db.prepare("UPDATE nodes SET in_cloud=1, pending=CASE WHEN hlc=? THEN 0 ELSE pending END WHERE id=?").run(r.hlc, r.id);
        return;
      }
    }
    if (r.data === null) {
      this.db
        .prepare(
          `INSERT INTO nodes(id,space_id,parent_id,kind,data_json,hlc,pending,in_cloud) VALUES(?,?,NULL,'note',NULL,?,0,1)
           ON CONFLICT(id) DO UPDATE SET data_json=NULL, hlc=excluded.hlc, pending=0, in_cloud=1`,
        )
        .run(r.id, local?.space_id ?? "", r.hlc);
      if (local?.data_json) {
        changed.add(local.space_id);
        if (local.kind === "note") {
          this.db.prepare("DELETE FROM ops WHERE note_id=?").run(r.id);
          this.forgetNoteLocal(r.id);
        }
      }
      return;
    }
    const n = validNode(r.data, r.id);
    if (!n) return this.reportOnce(`bad/notes/${r.id}`, `ignoring notes/${r.id}: not a note node`);
    this.db
      .prepare(
        `INSERT INTO nodes(id,space_id,parent_id,kind,data_json,hlc,pending,in_cloud) VALUES(?,?,?,?,?,?,0,1)
         ON CONFLICT(id) DO UPDATE SET space_id=excluded.space_id, parent_id=excluded.parent_id, kind=excluded.kind,
           data_json=excluded.data_json, hlc=excluded.hlc, pending=0, in_cloud=1`,
      )
      .run(n.id, n.spaceId, n.parentId, n.kind, JSON.stringify(n), r.hlc);
    changed.add(n.spaceId);
    if (local?.data_json && local.space_id !== n.spaceId) changed.add(local.space_id);
  }

  private applyOp(r: InRecord, updates: { id: string; u: Uint8Array }[], touched: Set<string>): void {
    const local = this.db.prepare("SELECT id, tomb, y FROM ops WHERE id=?").get(r.id) as OpRow | undefined;
    if (r.data === null) {
      // Merged into a snapshot elsewhere: drop the stored piece, the doc keeps what it had.
      if (local) this.db.prepare("DELETE FROM ops WHERE id=?").run(r.id);
      return;
    }
    if (local) {
      if (!local.tomb) this.db.prepare("UPDATE ops SET pushed=1 WHERE id=?").run(r.id);
      return;
    }
    const d = validOp(r.data, r.id);
    if (!d) return this.reportOnce(`bad/noteops/${r.id}`, `ignoring noteops/${r.id}: not a note piece`);
    const note = this.row(d.noteId);
    if (note && !note.data_json) {
      // A piece of a deleted note (an edit that raced the delete): tombstone it too.
      this.db
        .prepare("INSERT INTO ops(id,note_id,space_id,kind,y,size,hlc,pushed,applied,tomb,created_at) VALUES(?,?,?,?,NULL,0,?,0,0,1,?)")
        .run(r.id, d.noteId, note.space_id || d.spaceId, d.kind, this.tick(), this.now());
      return;
    }
    const u = new Uint8Array(Buffer.from(d.y, "base64"));
    touched.add(d.noteId);
    if (d.kind === "update") {
      if (!u.length || !validUpdate(u)) return this.reportOnce(`bad/noteops/${r.id}`, `ignoring noteops/${r.id}: not a Yjs update`);
      this.insertOp({ id: r.id, noteId: d.noteId, spaceId: d.spaceId, kind: "update", y: u, hlc: r.hlc, pushed: true, applied: true });
      this.db.prepare("DELETE FROM seeds WHERE note_id=?").run(d.noteId);
      updates.push({ id: d.noteId, u });
      return;
    }
    this.insertOp({ id: r.id, noteId: d.noteId, spaceId: d.spaceId, kind: "snapshot", gen: d.gen, part: d.part, parts: d.parts, y: u, hlc: r.hlc, pushed: true, applied: false });
    const parts = this.db.prepare("SELECT * FROM ops WHERE gen=? AND tomb=0 AND y IS NOT NULL ORDER BY part").all(d.gen!) as OpRow[];
    const n = parts[0]!.parts!;
    if (parts.length !== n || parts.some((p, i) => p.part !== i || p.parts !== n) || parts.every((p) => p.applied)) return;
    const full = new Uint8Array(Buffer.concat(parts.map((p) => p.y!)));
    if (!validUpdate(full)) return this.reportOnce(`bad/gen/${d.gen}`, `ignoring snapshot ${d.gen}: not a Yjs update`);
    this.db.prepare("UPDATE ops SET applied=1 WHERE gen=?").run(d.gen!);
    this.db.prepare("DELETE FROM seeds WHERE note_id=?").run(d.noteId);
    updates.push({ id: d.noteId, u: full });
  }
}

function snippetAt(text: string, at: number, len: number): string {
  const start = Math.max(0, at - 40), end = Math.min(text.length, at + len + 80);
  const s = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${s}${end < text.length ? "…" : ""}`;
}
