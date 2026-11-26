import { describe, expect, it } from "vitest";
import { openTarget } from "./toolUrl.js";

describe("openTarget (Arc's link modifiers)", () => {
  it("maps modifiers", () => {
    expect(openTarget()).toBe("here");
    expect(openTarget({})).toBe("here");
    expect(openTarget({ metaKey: true })).toBe("bg");
    expect(openTarget({ metaKey: true, shiftKey: true })).toBe("tab");
    expect(openTarget({ altKey: true })).toBe("split");
    expect(openTarget({ shiftKey: true })).toBe("peek");
    expect(openTarget({ metaKey: true, altKey: true })).toBe("peek");
    expect(openTarget({ button: 1 })).toBe("bg");
  });
});
