// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MelonClient } from "@melon/client";
import { whileVisible } from "./tick.js";

let state = "visible";
const show = (s: string) => {
  state = s;
  document.dispatchEvent(new Event("visibilitychange"));
};
beforeEach(() => {
  state = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state as DocumentVisibilityState);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("a timer stops while the page is hidden and ticks at once when it's back", () => {
  vi.useFakeTimers();
  const fn = vi.fn();
  const stop = whileVisible.set(fn, 1000);
  vi.advanceTimersByTime(3000);
  expect(fn).toHaveBeenCalledTimes(3);
  show("hidden");
  vi.advanceTimersByTime(60_000);
  expect(fn).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
  show("visible");
  expect(fn).toHaveBeenCalledTimes(4);
  vi.advanceTimersByTime(1000);
  expect(fn).toHaveBeenCalledTimes(5);
  stop();
  show("hidden");
  show("visible");
  vi.advanceTimersByTime(5000);
  expect(fn).toHaveBeenCalledTimes(5);
});

test("keys typed while one is being sent go together, in order, each to its terminal", async () => {
  const sent: { streamId: string; data: string }[] = [];
  let release: (() => void)[] = [];
  vi.stubGlobal("fetch", (url: string, init: { body: string }) => {
    if (!String(url).includes("/__melon/stream")) return new Promise(() => {});
    sent.push(JSON.parse(init.body) as { streamId: string; data: string });
    return new Promise((r) => release.push(() => r(new Response("{}"))));
  });
  const c = new MelonClient({ url: "http://core.test" });
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  c.sendStream("a", "1");
  await settle();
  for (const k of "2345") c.sendStream("a", k);
  c.sendStream("b", "x");
  c.sendStream("a", "6");
  c.sendStream("a", "y".repeat(70_000));
  for (let i = 0; i < 8; i++) {
    release.forEach((r) => r());
    release = [];
    await settle();
  }
  expect(sent.map((s) => `${s.streamId}:${s.data.length > 9 ? s.data.length : s.data}`)).toEqual([
    "a:1",
    "a:2345",
    "b:x",
    "a:6",
    "a:70000",
  ]);
});
