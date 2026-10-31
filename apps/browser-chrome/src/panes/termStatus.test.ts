import { describe, expect, it } from "vitest";
import { statusLabel, statusMatches } from "./termStatus.js";

describe("statusLabel", () => {
  it("shows reconnecting with progress", () => {
    expect(statusLabel({ state: "reconnecting", attempt: 2, maxAttempts: 6 })).toEqual({
      text: "Reconnecting… (2/6)",
      tone: "info",
    });
  });
  it("shows an error tone when failed", () => {
    expect(statusLabel({ state: "failed", attempt: 6, maxAttempts: 6 })?.tone).toBe("error");
  });
  it("hides for connecting/connected/null", () => {
    expect(statusLabel({ state: "connected", attempt: 0, maxAttempts: 6 })).toBeNull();
    expect(statusLabel({ state: "connecting", attempt: 0, maxAttempts: 6 })).toBeNull();
    expect(statusLabel(null)).toBeNull();
  });
});

describe("statusMatches", () => {
  it("matches by terminal id or stable sid", () => {
    expect(statusMatches({ id: "a" }, "a", undefined)).toBe(true);
    expect(statusMatches({ id: "b", sid: "s" }, null, "s")).toBe(true);
    expect(statusMatches({ id: "b", sid: "x" }, "a", "s")).toBe(false);
  });
});
