import { describe, expect, it } from "vitest";
import { createTicker, tickTextContent } from "./tick.js";
import { formatElapsed } from "./presentation.js";

function fakeSchedule() {
  const timers = new Map<number, () => void>();
  let id = 0;
  return {
    set: (fn: () => void) => {
      timers.set(++id, fn);
      return id;
    },
    clear: (h: unknown) => void timers.delete(h as number),
    fire: () => [...timers.values()].forEach((f) => f()),
    count: () => timers.size,
  };
}

describe("timers through the DOM", () => {
  it("one shared tick, running only while someone listens", () => {
    const sch = fakeSchedule();
    const t = createTicker(1000, sch);
    const off1 = t.subscribe(() => {});
    const off2 = t.subscribe(() => {});
    expect(sch.count()).toBe(1);
    off1();
    expect(sch.count()).toBe(1);
    off2();
    expect(sch.count()).toBe(0);
  });

  it("writes the elapsed time into the node on each tick, without React", () => {
    const sch = fakeSchedule();
    const ticker = createTicker(1000, sch);
    let now = 1_000_000;
    const node = { textContent: "", isConnected: true } as unknown as HTMLElement;
    tickTextContent(
      (n) => formatElapsed(n - (1_000_000 - 64_000)),
      true,
      ticker,
      () => now,
    )(node);
    expect(node.textContent).toBe("1m 04s");
    now += 1000;
    sch.fire();
    expect(node.textContent).toBe("1m 05s");
    // Once the node leaves the document, the next tick unsubscribes it.
    (node as unknown as { isConnected: boolean }).isConnected = false;
    sch.fire();
    expect(ticker.size()).toBe(0);
  });

  it("a settled timer writes once and doesn't subscribe", () => {
    const sch = fakeSchedule();
    const ticker = createTicker(1000, sch);
    const node = { textContent: "", isConnected: true } as unknown as HTMLElement;
    tickTextContent(() => "48s", false, ticker)(node);
    expect(node.textContent).toBe("48s");
    expect(ticker.size()).toBe(0);
  });

  it("formats elapsed time like T3", () => {
    expect(formatElapsed(48_000)).toBe("48s");
    expect(formatElapsed(65_000)).toBe("1m 05s");
    expect(formatElapsed(2 * 3_600_000 + 3 * 60_000)).toBe("2h 03m");
    expect(formatElapsed(-5)).toBe("0s");
  });
});
