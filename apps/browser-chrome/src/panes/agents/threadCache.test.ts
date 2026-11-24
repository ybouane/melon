import { describe, expect, it } from "vitest";
import { cacheable, restore } from "./threadCache.js";
import { emptyThreadState, reduceThread, type ThreadState } from "./threadClient.js";

const view = (): ThreadState => ({
  ...emptyThreadState(),
  seq: 7,
  thread: { threadId: "th" } as never,
  turns: { t1: { turnId: "t1", ordinal: 1, status: "completed" } as never },
  items: { a: { itemId: "a", turnId: "t1", ordinal: 1, type: "assistant_message", status: "completed", payload: { text: "hi" } } as never },
  appends: { a: { text: " there", kind: "text" } },
  progress: { x: 3 },
  stale: ["x"],
  live: { phase: "thinking" } as never,
  historyCursor: "c1",
});

describe("kept thread views", () => {
  it("keep the committed state and drop what only lives while streaming", () => {
    const back = restore(JSON.stringify(cacheable(view())))!;
    expect(back.seq).toBe(7);
    expect(back.items.a!.payload.text).toBe("hi");
    expect(back.historyCursor).toBe("c1");
    expect(back.appends).toEqual({});
    expect(back.progress).toEqual({});
    expect(back.stale).toEqual([]);
    expect(back.live).toBeNull();
  });

  it("aren't kept before the first snapshot or once the thread is deleted", () => {
    expect(cacheable(emptyThreadState())).toBeNull();
    expect(cacheable({ ...view(), deleted: true })).toBeNull();
  });

  it("restore only over an empty view, and a replay carries on from the kept seq", () => {
    const kept = restore(JSON.stringify(cacheable(view())))!;
    let s = reduceThread(emptyThreadState(), { kind: "restore", state: kept });
    expect(s.seq).toBe(7);
    expect(reduceThread({ ...s, seq: 9 }, { kind: "restore", state: kept }).seq).toBe(9);
    s = reduceThread(s, {
      kind: "subscribe",
      result: {
        kind: "replay",
        seq: 8,
        events: [
          { seq: 7, type: "item.upserted", item: { itemId: "a", turnId: "t1", ordinal: 1, type: "assistant_message", status: "completed", payload: { text: "old" } } },
          { seq: 8, type: "item.upserted", item: { itemId: "a", turnId: "t1", ordinal: 1, type: "assistant_message", status: "completed", payload: { text: "new" } } },
        ] as never,
      },
    });
    expect(s.seq).toBe(8);
    expect(s.items.a!.payload.text).toBe("new");
  });

  it("a malformed copy is ignored", () => {
    expect(restore("{")).toBeNull();
    expect(restore(JSON.stringify({ seq: 1 }))).toBeNull();
  });
});
