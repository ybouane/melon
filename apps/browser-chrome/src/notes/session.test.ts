import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EMPTY_UPDATE, fromB64, isEmptyUpdate, toB64 } from "./b64.js";
import { NoteSession, type NoteHost } from "./session.js";

/** A stand-in Core: one stored doc, relays every push to the other clients (never back to the sender). */
class FakeServer {
  doc = new Y.Doc();
  pushes: { client: string; update: string; markdown?: string }[] = [];
  seed: string | undefined;
  failing = false;
  private listeners = new Map<string, (u: string) => void>();

  host(client: string): NoteHost & { closed: boolean } {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the host's getters read the live test fields
    const self = this;
    return {
      closed: false,
      async open() {
        const r: { state: string; seed?: string } = { state: toB64(Y.encodeStateAsUpdate(self.doc)) };
        if (self.seed) r.seed = self.seed;
        return r;
      },
      async push(update, markdown) {
        if (self.failing) throw new Error("offline");
        self.pushes.push(markdown === undefined ? { client, update } : { client, update, markdown });
        Y.applyUpdate(self.doc, fromB64(update));
        for (const [c, l] of self.listeners) if (c !== client) l(update);
      },
      onRemote(cb) {
        self.listeners.set(client, cb);
        return () => self.listeners.delete(client);
      },
      close() {
        this.closed = true;
      },
    };
  }
  text(): string {
    return this.doc.getText("t").toString();
  }
}

const text = (s: NoteSession) => s.doc.getText("t");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("NoteSession", () => {
  it("round-trips base64", () => {
    const bytes = new Uint8Array(70000).map((_, i) => i % 251);
    expect(fromB64(toB64(bytes))).toEqual(bytes);
    expect(isEmptyUpdate(toB64(Y.encodeStateAsUpdate(new Y.Doc())))).toBe(true);
  });

  it("batches local changes (≤ 250 ms) and relays them to the other editor without echo", async () => {
    const server = new FakeServer();
    const a = new NoteSession(server.host("A"), "n1");
    const b = new NoteSession(server.host("B"), "n1");
    await a.open();
    await b.open();

    text(a).insert(0, "Hel");
    text(a).insert(3, "lo");
    expect(server.pushes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(server.pushes).toHaveLength(1); // two transactions, one push
    expect(text(b).toString()).toBe("Hello");
    expect(server.text()).toBe("Hello");

    // B applied it as remote: nothing pushed back.
    await vi.advanceTimersByTimeAsync(2000);
    expect(server.pushes.filter((p) => p.client === "B")).toHaveLength(0);

    // Concurrent edits converge.
    text(a).insert(5, "!");
    text(b).insert(0, ">");
    await vi.advanceTimersByTimeAsync(300);
    expect(text(a).toString()).toBe(">Hello!");
    expect(text(b).toString()).toBe(">Hello!");
    expect(server.text()).toBe(">Hello!");
  });

  it("sends Markdown debounced, on an empty update when nothing else is pending", async () => {
    const server = new FakeServer();
    const a = new NoteSession(server.host("A"), "n1");
    a.setMarkdownSource(() => text(a).toString());
    await a.open();
    text(a).insert(0, "one");
    await vi.advanceTimersByTimeAsync(300);
    text(a).insert(3, " two");
    await vi.advanceTimersByTimeAsync(300);
    expect(server.pushes.every((p) => p.markdown === undefined)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    const last = server.pushes.at(-1)!;
    expect(last.markdown).toBe("one two");
    expect(last.update).toBe(EMPTY_UPDATE);
    // Unchanged Markdown isn't sent again.
    const n = server.pushes.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.pushes).toHaveLength(n);
  });

  it("buffers remote updates that arrive before the state", async () => {
    const server = new FakeServer();
    const other = new Y.Doc();
    other.getText("t").insert(0, "base");
    Y.applyUpdate(server.doc, Y.encodeStateAsUpdate(other));
    let deliver: ((u: string) => void) | null = null;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const base = server.host("A");
    const host: NoteHost = {
      ...base,
      onRemote: (cb) => {
        deliver = cb;
        return () => {};
      },
      open: async (id) => {
        await gate;
        return base.open(id);
      },
    };
    const s = new NoteSession(host, "n1");
    const opening = s.open();
    other.getText("t").insert(4, "+late");
    deliver!(toB64(Y.encodeStateAsUpdate(other)));
    release();
    await opening;
    expect(text(s).toString()).toBe("base+late");
    await vi.advanceTimersByTimeAsync(2000);
    expect(server.pushes).toHaveLength(0);
  });

  it("keeps failed pushes and retries them merged", async () => {
    const server = new FakeServer();
    const statuses: string[] = [];
    const a = new NoteSession(server.host("A"), "n1", { onStatus: (s) => statuses.push(s) });
    await a.open();
    server.failing = true;
    text(a).insert(0, "abc");
    await vi.advanceTimersByTimeAsync(300);
    expect(statuses.at(-1)).toBe("error");
    text(a).insert(3, "def");
    server.failing = false;
    await vi.advanceTimersByTimeAsync(2500);
    expect(server.text()).toBe("abcdef");
    expect(statuses.at(-1)).toBe("saved");
  });

  it("flushes on close and tells the host", async () => {
    const server = new FakeServer();
    const host = server.host("A");
    const a = new NoteSession(host, "n1");
    a.setMarkdownSource(() => text(a).toString());
    await a.open();
    text(a).insert(0, "bye");
    await a.close();
    expect(server.text()).toBe("bye");
    expect(server.pushes.at(-1)!.markdown).toBe("bye");
    expect(host.closed).toBe(true);
  });

  it("reports an empty doc and passes the seed through", async () => {
    const server = new FakeServer();
    server.seed = "# Imported";
    const a = new NoteSession(server.host("A"), "n1");
    expect(await a.open()).toEqual({ seed: "# Imported" });
    expect(a.isEmpty()).toBe(true);
  });
});
