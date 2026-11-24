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
});
