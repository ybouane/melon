/**
 * Notes v2 (docs/NOTES.md): the tree, Yjs documents (open / push / merge), compaction, and cloud sync between two
 * Cores through a small in-process fake Melon Cloud (push / pull with `include`, LWW by hlc, seq, live `changed`).
 */
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import * as Y from "yjs";
import { COMPACT_OPS, NotesStore, PART_B64, type NotesEvents } from "../src/notes/store.js";
import { NotesSync } from "../src/notes/sync.js";
import { NOTES_V2_METHOD, parseHlc } from "../src/notes/ids.js";
import { notesModule } from "../src/modules/notes.js";
import { remoteModule } from "../src/modules/remote.js";
import { EventBus } from "../src/bus.js";
import { setCloudBuild } from "../src/remote/cloud.js";
import { sealWithKey } from "../src/secure/vault.js";
import type { CoreContext } from "../src/ctx.js";

const dir = mkdtempSync(join(tmpdir(), "melon-notes-v2-"));
let n = 0;
const stores: NotesStore[] = [];
const syncs: NotesSync[] = [];
after(() => {
  syncs.forEach((s) => s.stop());
  stores.forEach((s) => s.shutdown());
});

function newStore() {
  const events: { event: string; payload: Record<string, unknown> }[] = [];
  const ev: NotesEvents = {
    changed: (spaceId) => events.push({ event: "notes.changed", payload: { spaceId } }),
    update: (id, update, clientId) => events.push({ event: "notes.update", payload: { id, update, clientId } }),
  };
  const store = new NotesStore(join(dir, `notes-${++n}.db`), ev);
  stores.push(store);
  return { store, events };
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
/** An editor: a Y.Doc bound to the note's "prosemirror" fragment, collecting its own updates. */
function editor(state?: string) {
  const doc = new Y.Doc();
  if (state) Y.applyUpdate(doc, Buffer.from(state, "base64"));
  const out: string[] = [];
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin !== "remote") out.push(b64(u));
  });
  const frag = doc.getXmlFragment("prosemirror");
  return {
    doc,
    out,
    write(text: string) {
      const p = new Y.XmlElement("paragraph");
      p.insert(0, [new Y.XmlText(text)]);
      frag.insert(frag.length, [p]);
    },
    apply(update: string) {
      Y.applyUpdate(doc, Buffer.from(update, "base64"), "remote");
    },
    text: () => frag.toString(),
  };
}
const textOf = (state: string) => editor(state).text();

async function until(what: string, fn: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("v2 methods are told apart from v1 (v2 never leaves this Core)", () => {
  for (const m of ["notes.tree", "notes.create", "notes.updateNode", "notes.remove", "notes.open", "notes.push", "notes.close", "notes.markdown", "notes.search"])
    assert.ok(NOTES_V2_METHOD.test(m), m);
  for (const m of ["notes.list", "notes.read", "notes.write", "notes.backlinks"]) assert.ok(!NOTES_V2_METHOD.test(m), m);
});

test("tree: create, order, update, move, remove a folder with its descendants, search", () => {
  const { store, events } = newStore();
  const S = "sp_1";
  const a = store.create({ spaceId: S, parentId: null, kind: "note", title: "Alpha" });
  const b = store.create({ spaceId: S, parentId: null, kind: "note", title: "Beta", icon: "📝" });
  assert.match(a.id, /^n_[0-9A-Za-z]{22}$/);
  assert.equal(a.order, 1);
  assert.equal(b.order, 2);
  assert.equal(b.icon, "📝");
  const c = store.create({ spaceId: S, parentId: null, kind: "note", afterId: a.id });
  assert.equal(c.order, 1.5);
  assert.equal(c.title, "");
  const d = store.create({ spaceId: S, parentId: null, kind: "note", afterId: b.id });
  assert.equal(d.order, 3);
  const f = store.create({ spaceId: S, parentId: null, kind: "folder", title: "Folder" });
  const g = store.create({ spaceId: S, parentId: f.id, kind: "folder", title: "Sub" });
  const inF = store.create({ spaceId: S, parentId: f.id, kind: "note", title: "In F" });
  const inG = store.create({ spaceId: S, parentId: g.id, kind: "note", title: "In G", markdown: "# Imported\n\nhello world body" });
  assert.equal(inF.order, 2, "after the subfolder");
  assert.throws(() => store.create({ spaceId: S, parentId: a.id, kind: "note" }), /folder/);
  assert.throws(() => store.create({ spaceId: "other", parentId: f.id, kind: "note" }), /folder/);
  assert.throws(() => store.create({ spaceId: S, parentId: null, kind: "note", icon: "ab" }), /emoji/);
  store.create({ spaceId: "sp_2", parentId: null, kind: "note", title: "Elsewhere" });
  assert.equal(store.tree(S).length, 8);
  assert.equal(events.filter((e) => e.event === "notes.changed" && e.payload.spaceId === S).length, 8);

  const ren = store.updateNode({ id: a.id, title: "  Alpha 2 ", icon: null });
  assert.equal(ren.title, "Alpha 2");
  const moved = store.updateNode({ id: b.id, parentId: f.id });
  assert.equal(moved.parentId, f.id);
  assert.equal(moved.order, 3, "last in its new folder");
  assert.throws(() => store.updateNode({ id: f.id, parentId: g.id }), /itself/);
  assert.throws(() => store.updateNode({ id: f.id, parentId: f.id }), /itself/);
  assert.equal(store.updateNode({ id: c.id, order: 0.5 }).order, 0.5);

  // Search: title and cached Markdown (the import seed is cached), case-insensitive, with a snippet.
  const hits = store.search(S, "HELLO");
  assert.deepEqual(hits.map((h) => h.id), [inG.id]);
  assert.match(hits[0]!.snippet, /hello world/);
  assert.deepEqual(store.search(S, "alpha").map((h) => [h.id, h.snippet]), [[a.id, ""]]);
  assert.equal(store.markdown(inG.id), "# Imported\n\nhello world body");
  assert.equal(store.open(inG.id, "c1").seed, "# Imported\n\nhello world body");

  // Removing the folder removes the subfolder, every note under them and the moved note.
  events.length = 0;
  store.remove(f.id);
  const left = store.tree(S).map((x) => x.id).sort();
  assert.deepEqual(left, [a.id, c.id, d.id].sort());
  assert.deepEqual(events, [{ event: "notes.changed", payload: { spaceId: S } }]);
  assert.throws(() => store.open(inG.id, "c1"), /no such note/);
  assert.deepEqual(store.search(S, "hello"), []);
  store.remove(f.id); // already gone: no-op

  // Deleting the Space removes its whole tree (and only its own): notes counted, the other Space untouched.
  events.length = 0;
  assert.equal(store.removeSpace(S), 3);
  assert.deepEqual(store.tree(S), []);
  assert.equal(store.tree("sp_2").length, 1);
  assert.deepEqual(events, [{ event: "notes.changed", payload: { spaceId: S } }]);
  assert.equal(store.removeSpace(S), 0);
});

test("a note belongs to a website: found on that page, or anywhere on a site it's linked to as a whole", () => {
  const { store } = newStore();
  const page = store.create({ spaceId: "s", parentId: null, kind: "note", title: "PR", url: "https://me:pw@www.example.com/pull/7/#top" });
  const site = store.create({ spaceId: "s", parentId: null, kind: "note", title: "Site", url: "https://example.com" });
  store.create({ spaceId: "other", parentId: null, kind: "note", title: "Elsewhere", url: "https://example.com/pull/7" });
  assert.equal(page.url, "https://www.example.com/pull/7/#top");
  const at = (url: string) => store.forUrl("s", url).map((n) => n.title);
  assert.deepEqual(at("http://example.com/pull/7?utm_source=mail"), ["PR", "Site"]);
  assert.deepEqual(at("https://example.com/pull/8"), ["Site"]);
  assert.deepEqual(at("https://example.com/"), ["Site"]);
  assert.deepEqual(at("https://example.org/pull/7"), []);
  assert.deepEqual(at("melon://notes/"), []);
  // Renaming keeps it; null takes it off.
  assert.equal(store.updateNode({ id: site.id, title: "The site" }).url, "https://example.com/");
  assert.equal("url" in store.updateNode({ id: site.id, url: null }), false);
  assert.throws(() => store.updateNode({ id: page.id, url: "javascript:alert(1)" }), /website/);
  assert.throws(() => store.create({ spaceId: "s", parentId: null, kind: "note", url: "file:///etc/passwd" }), /website/);
  assert.match("notes.forUrl", NOTES_V2_METHOD);
});

test("documents: open, push, two concurrent editors merge, seed until the first push", () => {
  const { store, events } = newStore();
  const note = store.create({ spaceId: "s", parentId: null, kind: "note", markdown: "seeded" });
  const first = store.open(note.id, "e1");
  assert.equal(first.seed, "seeded");
  const e1 = editor(first.state);
  const e2 = editor(store.open(note.id, "e2").state);
  e1.write("from one");
  e2.write("from two"); // concurrently: neither has seen the other's change
  store.push({ id: note.id, update: e1.out[0]!, markdown: "from one", clientId: "e1" });
  store.push({ id: note.id, update: e2.out[0]!, clientId: "e2" });
  const ups = events.filter((e) => e.event === "notes.update");
  assert.deepEqual(ups.map((e) => e.payload.clientId), ["e1", "e2"]);
  // Each editor applies the other's broadcast update; all three converge.
  e1.apply(ups[1]!.payload.update as string);
  e2.apply(ups[0]!.payload.update as string);
  const merged = store.open(note.id, "e3");
  assert.equal(merged.seed, undefined, "seed gone once the doc has content");
  assert.equal(textOf(merged.state), e1.text());
  assert.equal(e1.text(), e2.text());
  assert.match(e1.text(), /from one/);
  assert.match(e1.text(), /from two/);
  assert.equal(store.markdown(note.id), "from one");
  // Markdown-only pushes (an empty update) and re-sent updates: cached, never queued or broadcast.
  const opsBefore = (store.db.prepare("SELECT COUNT(*) AS c FROM ops").get() as { c: number }).c;
  const evBefore = events.length;
  store.push({ id: note.id, update: "AAA=", markdown: "md only", clientId: "e1" });
  store.push({ id: note.id, update: b64(Y.encodeStateAsUpdate(new Y.Doc())), clientId: "e1" });
  store.push({ id: note.id, update: e1.out[0]!, clientId: "e1" });
  assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM ops").get() as { c: number }).c, opsBefore);
  assert.equal(events.length, evBefore);
  assert.equal(store.markdown(note.id), "md only");
  store.push({ id: note.id, update: e1.out[0]!, markdown: "from one", clientId: "e1" });
  // A fresh store over the same file rebuilds the same doc from the stored pieces.
  store.close(note.id, "e1");
  store.close(note.id, "e2");
  store.close(note.id, "e3");
  assert.equal(textOf(store.open(note.id, "e4").state), e1.text());
  assert.throws(() => store.push({ id: note.id, update: "bm90IGEgeWpzIHVwZGF0ZQ==", clientId: "x" }), /Yjs/);
});

test("compaction: snapshot parts, merged pieces tombstoned only after every part is accepted; big updates split", () => {
  const { store } = newStore();
  const S = "sp_c";
  const note = store.create({ spaceId: S, parentId: null, kind: "note" });
  const e = editor(store.open(note.id, "e").state);
  store.synced = new Set([S]);
  // Upload and accept the node and a first batch of updates.
  for (let i = 0; i < 20; i++) {
    e.write(`line ${i}`);
    store.push({ id: note.id, update: e.out.at(-1)!, clientId: "e" });
  }
  let out = store.collectOutgoing(500);
  assert.equal(out.length, 21);
  store.ack(out, out.map((r) => ({ collection: r.collection, id: r.id, accepted: true })));
  assert.equal(store.collectOutgoing(500).length, 0);

  // Past 40 live pieces: a snapshot generation; the 20 accepted pieces wait, the not-yet-uploaded ones go at once.
  for (let i = 20; i < COMPACT_OPS + 1; i++) {
    e.write(`line ${i}`);
    store.push({ id: note.id, update: e.out.at(-1)!, clientId: "e" });
  }
  const rows = () => store.db.prepare("SELECT id, kind, gen, part, parts, pushed, tomb, length(y) AS len FROM ops WHERE note_id=?").all(note.id) as {
    id: string; kind: string; gen: string; part: number; parts: number; pushed: number; tomb: number; len: number;
  }[];
  const snaps = rows().filter((r) => r.kind === "snapshot");
  assert.equal(snaps.length, 1);
  assert.match(snaps[0]!.id, /^s_g_[0-9A-Za-z]{16}_0$/);
  assert.equal(rows().filter((r) => r.kind === "update").length, 20, "only the accepted ones remain");
  out = store.collectOutgoing(500);
  assert.deepEqual(out.map((r) => r.id), [snaps[0]!.id]);
  assert.equal(rows().filter((r) => r.tomb).length, 0, "nothing tombstoned before the snapshot is accepted");
  store.release(out);
  out = store.collectOutgoing(500);
  store.ack(out, []); // no result for it: still pending
  assert.equal(rows().filter((r) => r.tomb).length, 0);
  out = store.collectOutgoing(500);
  store.ack(out, out.map((r) => ({ collection: r.collection, id: r.id, accepted: true })));
  const tombs = store.collectOutgoing(500);
  assert.equal(tombs.length, 20);
  assert.ok(tombs.every((r) => r.collection === "noteops" && r.data === null && r.id.startsWith("u_")));
  store.ack(tombs, tombs.map((r) => ({ collection: r.collection, id: r.id, accepted: true })));
  assert.deepEqual(rows().map((r) => r.id), [snaps[0]!.id], "the snapshot is all that is left");
  store.close(note.id, "e");
  assert.equal(textOf(store.open(note.id, "e").state), e.text());

  // A single update bigger than one record: pushed as a snapshot generation of its own.
  e.write(randomBytes(30_000).toString("hex"));
  store.push({ id: note.id, update: e.out.at(-1)!, clientId: "e" });
  const big = store.collectOutgoing(500);
  assert.equal(big.length, 3);
  for (const [i, r] of big.entries()) {
    const d = r.data as { kind: string; part: number; parts: number; y: string; gen: string };
    assert.equal(d.kind, "snapshot");
    assert.equal(d.part, i);
    assert.equal(d.parts, 3);
    assert.ok(d.y.length <= PART_B64);
    assert.equal(r.id, `s_${d.gen}_${i}`);
  }
  store.close(note.id, "e");
  assert.equal(textOf(store.open(note.id, "z").state), e.text());

  // In a Space that isn't synced, compaction deletes the local pieces it merged right away.
  const { store: local } = newStore();
  const ln = local.create({ spaceId: "x", parentId: null, kind: "note" });
  const le = editor(local.open(ln.id, "e").state);
  for (let i = 0; i < 100; i++) {
    le.write(`p${i}`);
    local.push({ id: ln.id, update: le.out.at(-1)!, clientId: "e" });
  }
  assert.ok(local.liveStats(ln.id).count <= COMPACT_OPS + 1);
  local.close(ln.id, "e");
  assert.equal(textOf(local.open(ln.id, "e").state), le.text());
});

// ── a fake Melon Cloud ────────────────────────────────────────────────────────────────────────────────

const BUILD = { version: "0.0.0-test", key: "k".repeat(40) };
interface Rec {
  collection: string;
  id: string;
  data: unknown;
  hlc: string;
  deviceId: string;
  seq: number;
}
class FakeCloud {
  readonly records = new Map<string, Rec>();
  seq = 0;
  readonly queries: string[] = [];
  readonly sockets = new Set<WebSocket>();
  readonly tokens = new Map<string, string>([["tok-a", "dev_a"], ["tok-b", "dev_b"]]);
  pushCalls = 0;
  private server!: Server;
  private wss!: WebSocketServer;
  url = "";

  async start(): Promise<void> {
    this.wss = new WebSocketServer({ noServer: true });
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const r = this.handle(req, body);
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(JSON.stringify(r.body));
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      if (!this.verify(req, "GET") || !this.device(req)) {
        socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on("close", () => this.sockets.delete(ws));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const a = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${a.port}`;
  }
  async stop(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    this.wss.close();
    await new Promise((r) => this.server.close(r));
  }
  private verify(req: IncomingMessage, method: string): boolean {
    const v = req.headers["x-melon-version"], ts = req.headers["x-melon-timestamp"], sig = req.headers["x-melon-signature"];
    if (v !== BUILD.version || typeof ts !== "string") return false;
    const path = new URL(req.url!, "http://x").pathname;
    return sig === createHmac("sha256", BUILD.key).update(`${v}\n${ts}\n${method}\n${path}`).digest("hex");
  }
  private device(req: IncomingMessage): string | undefined {
    return this.tokens.get(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
  }
  /** A write by "another device" (e.g. a record sealed with a key this Mac doesn't have). */
  inject(collection: string, id: string, data: unknown, hlc: string): void {
    this.records.set(`${collection}/${id}`, { collection, id, data, hlc, deviceId: "dev_x", seq: ++this.seq });
    this.notify();
  }
  private notify(): void {
    for (const s of this.sockets) s.send(JSON.stringify({ type: "changed", cursor: this.seq }));
  }
  private handle(req: IncomingMessage, body: string): { status: number; body: unknown } {
    if (!this.verify(req, req.method!)) return { status: 403, body: { error: { code: "client_unverified" } } };
    const device = this.device(req);
    if (!device) return { status: 401, body: { error: { code: "unauthenticated" } } };
    const u = new URL(req.url!, "http://x");
    if (req.method === "GET" && u.pathname === "/v1/sync/pull") {
      this.queries.push(u.search);
      const cursor = Number(u.searchParams.get("cursor") ?? 0);
      const limit = Math.min(1000, Number(u.searchParams.get("limit") ?? 1000));
      if (cursor > this.seq) return { status: 200, body: { reset: true, collections: ["tabs"] } };
      const include = new Set((u.searchParams.get("include") ?? "").split(","));
      const all = [...this.records.values()].filter((r) => r.seq > cursor).sort((a, b) => a.seq - b.seq);
      const page = all.slice(0, limit);
      const more = all.length > limit;
      const visible = page.filter((r) => !["notes", "noteops"].includes(r.collection) || include.has(r.collection));
      return {
        status: 200,
        body: {
          records: visible,
          cursor: more ? page.at(-1)!.seq : this.seq,
          more,
          collections: ["tabs", ...["notes", "noteops"].filter((c) => include.has(c))],
        },
      };
    }
    if (req.method === "POST" && u.pathname === "/v1/sync/push") {
      this.pushCalls++;
      const { ops } = JSON.parse(body) as { ops: { collection: string; id: string; data: unknown; hlc: string }[] };
      if (!Array.isArray(ops) || ops.length > 500) return { status: 400, body: { error: { code: "too_many" } } };
      const results = [];
      let moved = false;
      for (const op of ops) {
        const d = op.data as { v?: number; n?: unknown; c?: unknown } | null;
        if (d !== null && !(d.v === 2 && typeof d.n === "string" && typeof d.c === "string"))
          return { status: 400, body: { error: { code: "encryption_required" } } };
        if (d !== null && JSON.stringify(d).length > 64 * 1024) return { status: 413, body: { error: { code: "record_too_large" } } };
        const key = `${op.collection}/${op.id}`;
        const cur = this.records.get(key);
        if (cur && !(op.hlc > cur.hlc)) {
          results.push({ collection: op.collection, id: op.id, accepted: false, current: cur });
          continue;
        }
        const rec = { collection: op.collection, id: op.id, data: op.data, hlc: op.hlc, deviceId: device, seq: ++this.seq };
        this.records.set(key, rec);
        results.push({ collection: op.collection, id: op.id, accepted: true, seq: rec.seq });
        moved = true;
      }
      if (moved) this.notify();
      return { status: 200, body: { results, cursor: this.seq } };
    }
    return { status: 404, body: { error: { code: "not_found" } } };
  }
}

test("cloud sync: two Cores sync a note both ways, LWW on the tree, a record that doesn't open is ignored", async () => {
  setCloudBuild(BUILD);
  const cloud = new FakeCloud();
  await cloud.start();
  try {
    const nk1 = randomBytes(32), nk2 = randomBytes(32);
    const keys = { "1": nk1.toString("base64url"), "2": nk2.toString("base64url") };
    const S = "sp_sync";
    const A = newStore(), B = newStore();
    // Live `changed` frames drive the pulls (the 60 s poll is out of the picture).
    const sa = new NotesSync(A.store, { debounceMs: 20, pollMs: 3_600_000 });
    const sb = new NotesSync(B.store, { debounceMs: 20, pollMs: 3_600_000 });
    syncs.push(sa, sb);
    A.store.onLocalChange = () => sa.schedulePush();
    B.store.onLocalChange = () => sb.schedulePush();

    // A has notes from before signing in (queued locally), one of them in a Space it doesn't sync.
    const note = A.store.create({ spaceId: S, parentId: null, kind: "note", title: "Shared" });
    const priv = A.store.create({ spaceId: "sp_private", parentId: null, kind: "note", title: "Private" });
    const ea = editor(A.store.open(note.id, "ea").state);
    ea.write("hello from A");
    A.store.push({ id: note.id, update: ea.out.at(-1)!, markdown: "hello from A", clientId: "ea" });
    assert.equal(cloud.records.size, 0);

    sa.setSession({ url: `${cloud.url}/ignored/path`, accessToken: "tok-a", notesKeys: keys, notesSpaces: [S], deviceId: "dev_a" });
    sb.setSession({ url: cloud.url, accessToken: "tok-b", notesKeys: keys, notesSpaces: [S], deviceId: "dev_b" });
    await until("B sees the note", () => B.store.tree(S).some((x) => x.id === note.id));
    await until("B has its content", () => textOf(B.store.open(note.id, "eb").state).includes("hello from A"));
    assert.ok(cloud.queries.every((q) => q.includes("include=notes,noteops") && q.includes("limit=1000")));
    assert.ok(![...cloud.records.values()].some((r) => r.id === priv.id), "a Space that isn't synced never leaves the Mac");
    for (const r of cloud.records.values()) {
      assert.equal((r.data as { e: number }).e, 2, "sealed with the current epoch");
      const h = parseHlc(r.hlc);
      assert.ok(h && h.device === r.deviceId, `hlc ${r.hlc} carries the session's device id`);
    }
    assert.ok(B.events.some((e) => e.event === "notes.changed" && e.payload.spaceId === S));

    // B edits; A's open editor receives it from the cloud and both converge.
    const eb = editor(B.store.open(note.id, "eb").state);
    eb.write("and from B");
    B.store.push({ id: note.id, update: eb.out.at(-1)!, clientId: "eb" });
    await until("A gets B's edit", () => A.events.some((e) => e.event === "notes.update" && e.payload.clientId === "cloud"));
    for (const e of A.events.filter((x) => x.event === "notes.update" && x.payload.clientId === "cloud")) ea.apply(e.payload.update as string);
    assert.match(ea.text(), /and from B/);
    assert.equal(textOf(A.store.open(note.id, "ea").state), eb.text());

    // Concurrent renames: last writer (by hlc) wins on both.
    A.store.updateNode({ id: note.id, title: "From A" });
    await new Promise((r) => setTimeout(r, 5));
    B.store.updateNode({ id: note.id, title: "From B" });
    await until("titles converge", () => A.store.node(note.id)?.title === B.store.node(note.id)?.title && A.store.node(note.id)?.title === "From B");

    // A folder made on B with a note in it, then removed on A: gone on both, its pieces tombstoned.
    const fold = B.store.create({ spaceId: S, parentId: null, kind: "folder", title: "F" });
    const child = B.store.create({ spaceId: S, parentId: fold.id, kind: "note", title: "child" });
    const ec = editor(B.store.open(child.id, "ec").state);
    ec.write("child text");
    B.store.push({ id: child.id, update: ec.out.at(-1)!, clientId: "ec" });
    await until("A sees the child's piece", () => {
      const r = A.store.db.prepare("SELECT COUNT(*) AS c FROM ops WHERE note_id=?").get(child.id) as { c: number };
      return r.c === 1 && !!A.store.node(child.id);
    });
    A.store.remove(fold.id);
    await until("B loses the folder", () => !B.store.node(fold.id) && !B.store.node(child.id));
    await until("the child's piece is a tombstone in the cloud", () =>
      [...cloud.records.values()].some((r) => r.collection === "noteops" && r.data === null && B.store.db.prepare("SELECT 1 FROM ops WHERE note_id=?").get(child.id) === undefined),
    );

    // A record sealed with a key we don't have, and one sealed for another id: ignored, never applied.
    const stray = "n_" + "Z".repeat(22);
    const strayNode = { id: stray, spaceId: S, parentId: null, kind: "note", title: "Stray", icon: null, order: 9, createdAt: 1, updatedAt: 1 };
    cloud.inject("notes", stray, sealWithKey(randomBytes(32), 2, "notes", stray, strayNode), "999999999999999-0000-dev_x");
    const moved = "n_" + "Y".repeat(22);
    cloud.inject("notes", moved, sealWithKey(nk2, 2, "notes", stray, { ...strayNode, id: moved }), "999999999999999-0000-dev_x");
    // …and a valid one sealed with the OLDER epoch still opens.
    const old = "n_" + "X".repeat(22);
    cloud.inject("notes", old, sealWithKey(nk1, 1, "notes", old, { ...strayNode, id: old, title: "Old epoch" }), "000000000000001-0000-dev_x");
    await until("B applies the old-epoch record", () => B.store.node(old)?.title === "Old epoch");
    assert.equal(B.store.node(stray), null);
    assert.equal(B.store.node(moved), null);

    // Signing out stops the loop: local changes queue, then go when the session comes back.
    sb.setSession(null);
    const later = B.store.create({ spaceId: S, parentId: null, kind: "note", title: "offline" });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!cloud.records.has(`notes/${later.id}`));
    sb.setSession({ url: cloud.url, accessToken: "tok-b", notesKeys: keys, notesSpaces: [S], deviceId: "dev_b" });
    await until("A sees B's offline note", () => A.store.node(later.id)?.title === "offline");

    // A Space that starts syncing uploads its whole notes state (one snapshot per note).
    const pe = editor(A.store.open(priv.id, "pe").state);
    for (const t of ["one", "two", "three"]) {
      pe.write(t);
      A.store.push({ id: priv.id, update: pe.out.at(-1)!, clientId: "pe" });
    }
    sa.setSession({ url: cloud.url, accessToken: "tok-a", notesKeys: keys, notesSpaces: [S, "sp_private"], deviceId: "dev_a" });
    await until("B gets the private Space's note", () => !!B.store.node(priv.id) && textOf(B.store.open(priv.id, "x").state).includes("three"));
    const privOps = [...cloud.records.values()].filter((r) => r.collection === "noteops" && r.id.startsWith("s_") && r.data);
    assert.ok(privOps.length >= 1);

    // `reset` (a cursor Melon Cloud doesn't know): pull again from 0; nothing local is lost or duplicated.
    await Promise.all([sa.idle(), sb.idle()]);
    const before = B.store.tree(S).map((x) => `${x.id}:${x.title}`).sort();
    B.store.setMeta("cursor", "999999");
    await sb.pull();
    await sb.idle();
    assert.equal(B.store.resetPending, false);
    assert.ok(B.store.cursor <= cloud.seq);
    assert.deepEqual(B.store.tree(S).map((x) => `${x.id}:${x.title}`).sort(), before);
    assert.match(textOf(B.store.open(note.id, "eb").state), /and from B/);
  } finally {
    await cloud.stop();
    setCloudBuild(null);
  }
});

test("module wiring: remote.cloudSession hands the notes session to the notes module; handlers serve v2", async () => {
  const home = mkdtempSync(join(tmpdir(), "melon-notes-home-"));
  const bus = new EventBus();
  const seen: string[] = [];
  bus.subscribe((e) => seen.push(e));
  const ctx = { config: { home }, bus, runtime: { agentRuns: new Map() } } as unknown as CoreContext;
  const notes = notesModule(ctx);
  const remote = remoteModule(ctx, null, null);
  let got: unknown = "unset";
  const orig = ctx.runtime.notesCloud!;
  ctx.runtime.notesCloud = (s) => {
    got = s;
    orig(s);
  };
  const h = notes.handlers as Record<string, (p: unknown) => unknown>;
  const { node } = (await h["notes.create"]!({ spaceId: "s1", parentId: null, kind: "note", title: "T" })) as { node: { id: string } };
  assert.equal(((await h["notes.tree"]!({ spaceId: "s1" })) as { nodes: unknown[] }).nodes.length, 1);
  assert.deepEqual(await h["notes.remove"]!({ id: node.id }), {});
  assert.ok(seen.includes("notes.changed"));
  await (remote.handlers as Record<string, (p: unknown) => Promise<unknown>>)["remote.cloudSession"]!({
    url: "http://127.0.0.1:9", accessToken: "t", version: "v", publishLocal: false, notesKeys: {}, notesSpaces: ["s1"], deviceId: "dev_q",
  });
  assert.deepEqual(got, { url: "http://127.0.0.1:9", accessToken: "t", notesKeys: {}, notesSpaces: ["s1"], deviceId: "dev_q" });
  await (remote.handlers as Record<string, (p: unknown) => Promise<unknown>>)["remote.cloudSession"]!({ signedOut: true });
  assert.equal(got, null);
  await notes.dispose?.();
});
