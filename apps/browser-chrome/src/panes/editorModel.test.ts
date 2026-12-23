import { describe, expect, it } from "vitest";
import {
  changedBeneath,
  splitBom,
  editorCrumbs,
  filterLanguages,
  indentLabel,
  isNotFound,
  isPermission,
  languageLabel,
  parseCssColor,
  selectionSummary,
  toMonacoHex,
} from "./editorModel.js";

describe("saving", () => {
  it("keeps a byte order mark aside", () => {
    expect(splitBom("\uFEFFa")).toEqual({ text: "a", bom: "\uFEFF" });
    expect(splitBom("a")).toEqual({ text: "a", bom: "" });
  });
  it("asks only about a change the save would lose", () => {
    expect(changedBeneath("theirs", "opened", "mine", null)).toBe(true);
    expect(changedBeneath("opened", "opened", "mine", null)).toBe(false);
    expect(changedBeneath("mine", "opened", "mine", null)).toBe(false);
    expect(changedBeneath("theirs", "opened", "mine", "theirs")).toBe(false);
  });
});

describe("colours", () => {
  it("reads every computed form a token can take", () => {
    expect(parseCssColor("rgb(26, 27, 30)")).toEqual({ r: 26, g: 27, b: 30, a: 1 });
    expect(parseCssColor("rgba(26, 27, 30, 0.5)")).toEqual({ r: 26, g: 27, b: 30, a: 0.5 });
    expect(parseCssColor("rgb(26 27 30 / 0.5)")).toEqual({ r: 26, g: 27, b: 30, a: 0.5 });
    expect(parseCssColor("color(srgb 1 0 0.5 / 0.34)")).toEqual({ r: 255, g: 0, b: 127.5, a: 0.34 });
    expect(parseCssColor("#abc")).toEqual({ r: 170, g: 187, b: 204, a: 1 });
    expect(parseCssColor("transparent")?.a).toBe(0);
    expect(parseCssColor("oklch(50% 0.1 20)")).toBeNull();
  });
  it("writes what Monaco accepts", () => {
    expect(toMonacoHex({ r: 26, g: 27, b: 30, a: 1 })).toBe("#1a1b1e");
    expect(toMonacoHex({ r: 255, g: 0, b: 127.5, a: 0.5 })).toBe("#ff008080");
    expect(toMonacoHex({ r: 0, g: 0, b: 0, a: 0 })).toBe("#00000000");
    expect(toMonacoHex({ r: 300, g: -4, b: 0, a: 1 })).toBe("#ff0000");
  });
});

describe("editorCrumbs", () => {
  it("names the root and lists each parent", () => {
    expect(editorCrumbs("src/a/b.ts", "Melon")).toEqual([
      { path: ".", label: "Melon" },
      { path: "src", label: "src" },
      { path: "src/a", label: "a" },
      { path: "src/a/b.ts", label: "b.ts" },
    ]);
  });
  it("keeps an absolute path absolute", () => {
    expect(editorCrumbs("/etc/hosts", "Melon").at(-1)).toEqual({ path: "/etc/hosts", label: "hosts" });
  });
  it("shows a full path inside the Space from the Space's folder, not under it", () => {
    expect(editorCrumbs("/var/projects/imageflow/a.mp4", "projects", "/var/projects")).toEqual([
      { path: ".", label: "projects" },
      { path: "imageflow", label: "imageflow" },
      { path: "imageflow/a.mp4", label: "a.mp4" },
    ]);
  });
  it("shows a path outside the Space from the top of the disk", () => {
    expect(editorCrumbs("/etc/hosts", "Melon", "/Users/me/melon")).toEqual([
      { path: "/", label: "/" },
      { path: "/etc", label: "etc" },
      { path: "/etc/hosts", label: "hosts" },
    ]);
  });
});

describe("status footer", () => {
  it("says nothing for a bare cursor", () => {
    expect(selectionSummary([{ chars: 0, lines: 1 }])).toBe("");
    expect(selectionSummary([])).toBe("");
  });
  it("counts selections", () => {
    expect(selectionSummary([{ chars: 12, lines: 1 }])).toBe("12 selected");
    expect(selectionSummary([{ chars: 40, lines: 3 }])).toBe("3 lines, 40 selected");
    expect(
      selectionSummary([
        { chars: 4, lines: 1 },
        { chars: 5, lines: 1 },
      ]),
    ).toBe("2 cursors, 9 selected");
    expect(
      selectionSummary([
        { chars: 0, lines: 1 },
        { chars: 0, lines: 1 },
      ]),
    ).toBe("2 cursors");
  });
  it("labels indent and languages", () => {
    expect(indentLabel(true, 2)).toBe("Spaces: 2");
    expect(indentLabel(false, 4)).toBe("Tabs: 4");
    expect(languageLabel("typescript")).toBe("TypeScript");
    expect(languageLabel("zig")).toBe("Zig");
  });
  it("filters languages by id or label and keeps an unlisted current one", () => {
    expect(filterLanguages(["c", "cpp"], "zig", "")).toEqual(["zig", "c", "cpp"]);
    expect(filterLanguages(["cpp", "python"], "cpp", "c++")).toEqual(["cpp"]);
    expect(filterLanguages(["cpp", "python"], "cpp", "PYTH")).toEqual(["python"]);
  });
});

describe("errors", () => {
  it("recognizes not-found, local and remote", () => {
    expect(isNotFound("ENOENT: no such file or directory, open 'x'")).toBe(true);
    expect(isNotFound("cat: x: No such file or directory")).toBe(true);
    expect(isNotFound("connection refused")).toBe(false);
  });
  it("recognizes permission failures", () => {
    expect(isPermission("EACCES: permission denied")).toBe(true);
    expect(isPermission("bash: x: Read-only file system")).toBe(true);
    expect(isPermission("timeout")).toBe(false);
  });
});
