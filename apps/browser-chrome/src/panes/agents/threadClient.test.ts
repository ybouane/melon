import { describe, expect, it } from "vitest";
import type { ThreadEvent, ThreadLiveFrame } from "@melon/types";
import { emptyThreadState, itemText, orderedTurns, reduceThread, turnItems, type ThreadState } from "./threadClient.js";
import type { ThreadItem, ViewSnapshot } from "./threadTypes.js";

const item = (id: string, text = "", extra: Partial<ThreadItem> = {}): ThreadItem => ({
  itemId: id,
  turnId: "t1",
  ordinal: Number(id.replace(/\D/g, "")) || 0,
  type: "assistant_message",
  status: "running",
  payload: { text },
  ...extra,
});

const snap = (over: Partial<ViewSnapshot> = {}): ViewSnapshot => ({
  kind: "snapshot",
  seq: 10,
  thread: { threadId: "th" as never },
  turns: [{ turnId: "t1", ordinal: 1, status: "running" }],
  items: [item("i1", "Hello")],
  ...over,
});

/** A committed event as the Core sends it (WP1 `ThreadEvent`: the body's fields beside seq and ids). */
const ev = (seq: number, body: Record<string, unknown>): ThreadEvent =>
  ({ seq, eventId: `e${seq}`, threadId: "th" as never, at: 0, ...body }) as unknown as ThreadEvent;
const upsert = (seq: number, it: ThreadItem) => ({
  kind: "event" as const,
  seq,
  event: ev(seq, { type: "item.upserted", item: it }),
});
const live = (frame: ThreadLiveFrame) => ({ kind: "live" as const, frame });
const append = (itemId: string, from: number, text: string) =>
  live({ type: "item.append", itemId, from, text, kind: "text" });

const start = (): ThreadState => reduceThread(emptyThreadState(), { kind: "subscribe", result: snap() });

describe("thread client reducer", () => {
  it("applies a snapshot", () => {
    const s = start();
    expect(s.seq).toBe(10);
    expect(itemText(s, "i1")).toBe("Hello");
  });

  it("applies live upserts in order and drops ones already applied (dedupe by seq)", () => {
    let s = start();
    s = reduceThread(s, upsert(11, item("i1", "Hello there")));
    expect(itemText(s, "i1")).toBe("Hello there");
    // A replay overlapping the live stream resends seq 11 with older content: ignored.
    s = reduceThread(s, upsert(11, item("i1", "Hello")));
    s = reduceThread(s, upsert(9, item("i1", "stale")));
    expect(itemText(s, "i1")).toBe("Hello there");
    expect(s.seq).toBe(11);
  });

  it("folds a replay in seq order, skipping what it already has, and takes its live overlay", () => {
    let s = start();
    s = reduceThread(s, {
      kind: "subscribe",
      result: {
        kind: "replay",
        seq: 14,
        live: { phase: "tool", since: 1 },
        events: [
          ev(13, { type: "item.upserted", item: item("i2", "second") }),
          ev(12, { type: "item.upserted", item: item("i1", "first, final", { status: "completed" }) }),
          ev(9, { type: "item.upserted", item: item("i1", "ancient") }),
        ],
      },
    });
    expect(s.seq).toBe(14);
    expect(itemText(s, "i1")).toBe("first, final");
    expect(itemText(s, "i2")).toBe("second");
    expect(s.live?.phase).toBe("tool");
  });

  it("grows streamed text with item.append and ignores a resent overlap", () => {
    let s = start();
    s = reduceThread(s, append("i1", 5, ", wor"));
    s = reduceThread(s, append("i1", 7, "world"));
    expect(itemText(s, "i1")).toBe("Hello, world");
    const same = reduceThread(s, append("i1", 7, "world"));
    expect(itemText(same, "i1")).toBe("Hello, world");
    expect(turnItems(s, "t1")[0]!.payload.text).toBe("Hello, world");
    expect(turnItems(s, "t1")[0]!.streaming).toBe(true);
  });

  it("marks an item stale when an append starts past its text (a gap), and a refetch clears it", () => {
    let s = start();
    s = reduceThread(s, append("i1", 9, "!!"));
    expect(s.stale).toEqual(["i1"]);
    expect(itemText(s, "i1")).toBe("Hello");
    s = reduceThread(s, { kind: "items", items: [item("i1", "Hello you!!")] });
    expect(s.stale).toEqual([]);
    expect(itemText(s, "i1")).toBe("Hello you!!");
  });

  it("an append for an unknown item is fine from 0, a gap otherwise", () => {
    let s = start();
    s = reduceThread(s, append("i9", 0, "Hi"));
    expect(itemText(s, "i9")).toBe("Hi");
    s = reduceThread(s, append("i8", 4, "x"));
    expect(s.stale).toContain("i8");
  });

  it("a persisted upsert replaces the streamed overlay", () => {
    let s = start();
    s = reduceThread(s, append("i1", 5, " there"));
    s = reduceThread(s, upsert(11, item("i1", "Hello there.", { status: "completed" })));
    expect(s.appends.i1).toBeUndefined();
    expect(itemText(s, "i1")).toBe("Hello there.");
  });

  it("tracks the live phase, tool progress and ownership", () => {
    let s = start();
    s = reduceThread(
      s,
      live({ type: "thread.live", live: { phase: "retrying", since: 1, retry: { attempt: 2, max: 10 } } }),
    );
    s = reduceThread(s, live({ type: "tool.progress", itemId: "i1", elapsedMs: 4000 }));
    const availability = {
      availability: "running_external",
      holder: { label: "Claude Code (Terminal)", since: 0, confidence: "certain" },
      checkedAt: 1,
    };
    s = reduceThread(s, {
      kind: "event",
      seq: 12,
      event: ev(12, { type: "ownership.changed", availability, previous: { availability: "idle", checkedAt: 0 } }),
    });
    expect(s.live?.phase).toBe("retrying");
    expect(s.progress.i1).toBe(4000);
    expect(s.thread?.availability).toEqual(availability);
  });

  it("orders turns and keeps queued ones apart, by queue position", () => {
    const s = reduceThread(emptyThreadState(), {
      kind: "subscribe",
      result: snap({
        turns: [
          { turnId: "t2", ordinal: 2, status: "completed" },
          { turnId: "t1", ordinal: 1, status: "completed" },
          { turnId: "x", ordinal: 5, status: "cancelled" },
        ],
        queue: [
          { turnId: "q1", ordinal: 3, status: "queued", queuePos: 1 },
          { turnId: "q2", ordinal: 4, status: "queued", queuePos: 0.5 },
        ],
      }),
    });
    const o = orderedTurns(s);
    expect(o.timeline.map((t) => t.turnId)).toEqual(["t1", "t2"]);
    expect(o.queue.map((t) => t.turnId)).toEqual(["q2", "q1"]);
  });

  it("superseded items (an earlier branch) stay out of the turn", () => {
    const s = reduceThread(emptyThreadState(), {
      kind: "subscribe",
      result: snap({ items: [item("i1", "old", { payload: { text: "old", superseded: true } }), item("i2", "new")] }),
    });
    expect(turnItems(s, "t1").map((i) => i.itemId)).toEqual(["i2"]);
  });

  it("lazy history: turns older than the window aren't pushed in; pages merge (a split turn's parts by id); newer turns are", () => {
    let s = reduceThread(emptyThreadState(), {
      kind: "subscribe",
      result: snap({
        turns: [{ turnId: "t9", ordinal: 9, status: "completed" }],
        items: [item("i50", "tail of t9", { turnId: "t9" })],
        historyCursor: "tt9~50",
      }),
    });
    // An import writes history below the window: not applied.
    s = reduceThread(s, { kind: "event", seq: 11, event: ev(11, { type: "turn.upserted", turn: { turnId: "t2", ordinal: 2, status: "completed" } }) });
    expect(s.turns.t2).toBeUndefined();
    expect(s.seq).toBe(11);
    // A new turn at the end is.
    s = reduceThread(s, { kind: "event", seq: 12, event: ev(12, { type: "turn.upserted", turn: { turnId: "t10", ordinal: 10, status: "running" } }) });
    expect(s.turns.t10).toBeDefined();
    // The rest of t9, then the turn before it.
    s = reduceThread(s, { kind: "history", turns: [{ turnId: "t9", ordinal: 9, status: "completed" }], items: [item("i3", "head of t9", { turnId: "t9" })], cursor: "tt9" });
    s = reduceThread(s, { kind: "history", turns: [{ turnId: "t8", ordinal: 8, status: "completed" }], items: [item("i1", "t8", { turnId: "t8" })], cursor: null });
    expect(turnItems(s, "t9").map((i) => i.itemId)).toEqual(["i3", "i50"]);
    expect(orderedTurns(s).timeline.map((t) => t.turnId)).toEqual(["t8", "t9", "t10"]);
    expect(s.historyCursor).toBeNull();
    // With everything loaded, an older turn (a reconcile) is taken.
    s = reduceThread(s, { kind: "event", seq: 13, event: ev(13, { type: "turn.upserted", turn: { turnId: "t1", ordinal: 1, status: "completed" } }) });
    expect(s.turns.t1).toBeDefined();
  });

  it("drafts: from the snapshot, then by rev (an older one never undoes a newer one)", () => {
    let s = reduceThread(emptyThreadState(), { kind: "subscribe", result: snap({ draft: { text: "hi", rev: 3 } }) });
    expect(s.draft).toEqual({ text: "hi", rev: 3 });
    s = reduceThread(s, { kind: "draft", draft: { text: "old", rev: 2 } });
    expect(s.draft?.text).toBe("hi");
    s = reduceThread(s, { kind: "draft", draft: { text: "", rev: 4 } });
    expect(s.draft).toEqual({ text: "", rev: 4 });
    // An older Core: no draft field at all.
    expect(start().draft).toBeUndefined();
  });
});

describe("a resumed queue", () => {
  it("drops the paused notice: the Core's whole-thread upsert replaces the thread, so a removed field goes", () => {
    const base = { threadId: "th1", provider: "claude", title: "T", queuePaused: { reason: "core_restart", since: 1 } };
    let s = reduceThread(emptyThreadState(), { kind: "event", seq: 1, event: { type: "thread.upserted", thread: base } as unknown as ThreadEvent });
    expect(s.thread?.queuePaused).toBeTruthy();
    const { queuePaused: _gone, ...resumed } = base;
    s = reduceThread(s, { kind: "event", seq: 2, event: { type: "thread.upserted", thread: resumed } as unknown as ThreadEvent });
    expect(s.thread?.queuePaused).toBeUndefined();
    // A partial upsert (an older shape, no provider) still merges.
    s = reduceThread(s, { kind: "event", seq: 3, event: { type: "thread.upserted", thread: { threadId: "th1", title: "Renamed" } } as unknown as ThreadEvent });
    expect(s.thread?.provider).toBe("claude");
    expect(s.thread?.title).toBe("Renamed");
  });
});

describe("a snapshot over a kept copy", () => {
  const T = (n: number) => ({ turnId: `t${n}`, ordinal: n, status: "completed" as const });
  const I = (n: number, turn: number) => item(`i${n}`, `text ${n}`, { turnId: `t${turn}`, status: "completed" });
  const kept = (): ThreadState =>
    reduceThread(emptyThreadState(), {
      kind: "restore",
      state: {
        ...emptyThreadState(),
        seq: 5,
        thread: { threadId: "th" } as never,
        turns: { t1: T(1), t2: T(2), t3: T(3) },
        items: { i1: I(1, 1), i2: I(2, 2), i3: I(3, 3) },
        historyCursor: "tt1",
      },
    });

  it("keeps the earlier messages when the snapshot joins up with them", () => {
    const s = reduceThread(kept(), {
      kind: "subscribe",
      result: snap({ seq: 20, turns: [T(3), T(4)], items: [I(30, 3), I(4, 4)], historyCursor: "tt3" }),
    });
    expect(orderedTurns(s).timeline.map((t) => t.turnId)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(s.items.i1 && s.items.i2 && s.items.i3 && s.items.i30 && s.items.i4).toBeTruthy();
    expect(s.historyCursor).toBe("tt1");
    expect(s.seq).toBe(20);
  });

  it("settles an older held turn (and its rows) still marked running: it missed its end, and can't run any more", () => {
    const stale = reduceThread(emptyThreadState(), {
      kind: "restore",
      state: {
        ...emptyThreadState(),
        seq: 5,
        thread: { threadId: "th" } as never,
        turns: { t1: T(1), t2: { ...T(2), status: "running" as never } },
        items: { i1: I(1, 1), i2: item("i2", "", { turnId: "t2", type: "subagent", status: "running" }) },
      },
    });
    const s = reduceThread(stale, { kind: "subscribe", result: snap({ seq: 20, turns: [T(3)], items: [I(3, 3)] }) });
    expect(s.turns.t2!.status).toBe("completed");
    expect(s.items.i2!.status).toBe("completed");
  });

  it("takes the snapshot alone when turns are missing between them", () => {
    const s = reduceThread(kept(), { kind: "subscribe", result: snap({ seq: 20, turns: [T(9)], items: [I(9, 9)], historyCursor: "tt9" }) });
    expect(orderedTurns(s).timeline.map((t) => t.turnId)).toEqual(["t9"]);
    expect(s.historyCursor).toBe("tt9");
  });
});
