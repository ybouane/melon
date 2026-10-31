import { describe, expect, it } from "vitest";
import { TOOL_KINDS, currentTool, isSinglePane, toolURL } from "./toolUrl.js";

describe("toolUrl (no window: node environment)", () => {
  it("builds a dev-host URL carrying the tool + non-empty params", () => {
    const u = new URL(toolURL("terminal", { spaceId: "s1", sid: "", x: undefined, n: 3 }));
    expect(u.searchParams.get("tool")).toBe("terminal");
    expect(u.searchParams.get("spaceId")).toBe("s1");
    expect(u.searchParams.get("n")).toBe("3");
    expect(u.searchParams.has("sid")).toBe(false);
    expect(u.searchParams.has("x")).toBe(false);
  });
  it("is not a single pane without a window", () => {
    expect(currentTool()).toBeNull();
    expect(isSinglePane()).toBe(false);
  });
  it("lists unique tool kinds", () => {
    expect(new Set(TOOL_KINDS).size).toBe(TOOL_KINDS.length);
  });
});
