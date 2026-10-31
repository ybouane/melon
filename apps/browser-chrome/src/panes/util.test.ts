import { describe, expect, it } from "vitest";
import { languageForContent, languageForPath, paneParams, sanitizePaneParams } from "./util.js";

describe("sanitizePaneParams", () => {
  it("passes well-formed params through", () => {
    expect(
      sanitizePaneParams({ spaceId: "s1", path: "a/b.ts", line: 12, sid: "abc_123-X", url: "https://x.y" }),
    ).toEqual({
      spaceId: "s1",
      path: "a/b.ts",
      line: 12,
      sid: "abc_123-X",
      url: "https://x.y",
    });
  });

  it("falls back to {} for non-object input", () => {
    for (const bad of [undefined, null, 5, "str", true, [], [1, 2]]) expect(sanitizePaneParams(bad)).toEqual({});
  });

  it("drops wrong-typed, empty and oversized fields", () => {
    const out = sanitizePaneParams({
      spaceId: 7,
      path: { x: 1 },
      dir: "",
      command: "x".repeat(9000),
      resourceId: ["a"],
      line: "3",
    });
    expect(out).toEqual({});
  });

  it("validates line as a positive integer", () => {
    expect(sanitizePaneParams({ line: 0 }).line).toBeUndefined();
    expect(sanitizePaneParams({ line: -4 }).line).toBeUndefined();
    expect(sanitizePaneParams({ line: 1.5 }).line).toBeUndefined();
    expect(sanitizePaneParams({ line: NaN }).line).toBeUndefined();
    expect(sanitizePaneParams({ line: Infinity }).line).toBeUndefined();
    expect(sanitizePaneParams({ line: 1 }).line).toBe(1);
  });

  it("rejects unsafe terminal session ids (they name a file on disk)", () => {
    expect(sanitizePaneParams({ sid: "../../etc/passwd" }).sid).toBeUndefined();
    expect(sanitizePaneParams({ sid: "a b" }).sid).toBeUndefined();
  });

  it("ignores unknown keys", () => {
    expect(sanitizePaneParams({ evil: "x", __proto__: { path: "p" } })).toEqual({});
  });

  it("paneParams tolerates missing props/params", () => {
    expect(paneParams({ params: undefined } as never)).toEqual({});
    expect(paneParams(undefined as never)).toEqual({});
  });
});

describe("language detection", () => {
  it("maps extensions and special filenames", () => {
    expect(languageForPath("src/a.tsx")).toBe("typescript");
    expect(languageForPath("/x/Dockerfile")).toBe("dockerfile");
    expect(languageForPath(".env.local")).toBe("ini");
    expect(languageForPath("noext")).toBe("plaintext");
  });
  it("detects by content", () => {
    expect(languageForContent("#!/usr/bin/env python3\nprint(1)")).toBe("python");
    expect(languageForContent('{"a":1}')).toBe("json");
    expect(languageForContent("just text")).toBeNull();
  });
});
