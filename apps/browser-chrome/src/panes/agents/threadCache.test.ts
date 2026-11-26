import { describe, expect, it } from "vitest";
import { cacheable, restore, trimToFit } from "./threadCache.js";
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

describe("a view too big to keep whole", () => {
  it("keeps its newest turns that fit, with a cursor to page the rest", () => {
    const turns: ThreadState["turns"] = {};
    const items: ThreadState["items"] = {};
    for (let n = 1; n <= 10; n++) {
      turns[`t${n}`] = { turnId: `t${n}`, ordinal: n, status: "completed" } as never;
      items[`i${n}`] = { itemId: `i${n}`, turnId: `t${n}`, ordinal: n, type: "assistant_message", status: "completed", payload: { text: "x".repeat(1000) } } as never;
    }
    const kept = cacheable({ ...emptyThreadState(), seq: 3, thread: { threadId: "th" } as never, turns, items })!;
    const t = trimToFit(kept, 4500)!;
    const ids = Object.keys(t.turns).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(10);
    expect(ids.at(-1)).toBe("t10");
    expect(t.historyCursor).toBe(`t${ids[0]}`);
    expect(Object.values(t.items).every((i) => i.turnId in t.turns)).toBe(true);
  });
});
