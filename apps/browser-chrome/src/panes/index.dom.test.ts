// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { pane } from "./index.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const show = async (load: Parameters<typeof pane>[0]): Promise<string> => {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(pane(load), {} as never)));
  await act(async () => new Promise((r) => setTimeout(r, 10)));
  const text = host.textContent ?? "";
  act(() => root.unmount());
  return text;
};

describe("lazy panes", () => {
  it("shows the pane once its code is loaded", async () => {
    expect(await show(async () => () => "the pane")).toBe("the pane");
  });
  it("says so when the code can't be loaded, instead of staying blank", async () => {
    expect(await show(() => Promise.reject(new Error("gone")))).toContain("couldn't be loaded");
  });
  it("says so when the pane throws while drawing, instead of staying blank", async () => {
    const broken = (): never => {
      throw new Error("boom");
    };
    expect(await show(async () => broken)).toContain("stopped working");
  });
});
