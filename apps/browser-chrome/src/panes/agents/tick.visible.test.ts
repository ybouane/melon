import { afterEach, describe, expect, it, vi } from "vitest";
import { whileVisible } from "./tick.js";

describe("whileVisible", () => {
  afterEach(() => vi.useRealTimers());

  it("stops while the page is hidden and catches up when it is shown", () => {
    vi.useFakeTimers();
    let shown: DocumentVisibilityState = "visible";
    const listeners = new Set<() => void>();
    const doc = {
      get visibilityState() {
        return shown;
      },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    } as unknown as Document;
    const show = (v: DocumentVisibilityState) => {
      shown = v;
      listeners.forEach((l) => l());
    };
    const fn = vi.fn();
    const stop = whileVisible(fn, 1000, doc);
    vi.advanceTimersByTime(2000);
    expect(fn).toHaveBeenCalledTimes(2);
    show("hidden");
    vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(2);
    show("visible");
    expect(fn).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(4);
    stop();
    expect(listeners.size).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(fn).toHaveBeenCalledTimes(4);
  });
});
