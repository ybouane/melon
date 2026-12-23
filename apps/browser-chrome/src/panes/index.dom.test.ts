// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { pane } from "./index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const show = async (load: Parameters<typeof pane>[0]): Promise<string> => {
  const el = document.createElement("div");
  await act(async () => createRoot(el).render(createElement(pane(load, 1), {} as never)));
  for (let i = 0; i < 100 && !el.textContent; i++) await act(() => new Promise<void>((r) => setTimeout(r, 10)));
  return el.textContent ?? "";
};

it("a pane loads when shown, a failed read is tried again, and one that stays failed says so", async () => {
  const Ok = () => createElement("p", null, "here");
  expect(await show(async () => Ok)).toBe("here");
  const once = vi.fn(async () => Ok).mockRejectedValueOnce(new Error("gone"));
  expect(await show(once)).toBe("here");
  expect(once).toHaveBeenCalledTimes(2);
  expect(await show(() => Promise.reject(new Error("gone")))).toContain("couldn't be loaded");
});
