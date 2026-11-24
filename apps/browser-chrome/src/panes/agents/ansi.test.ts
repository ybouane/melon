import { describe, expect, it } from "vitest";
import { ansiClass, parseAnsi, stripAnsi } from "./ansi.js";

describe("ANSI output", () => {
  it("splits colours into segments, line by line", () => {
    const lines = parseAnsi("\x1b[32m✓\x1b[39m ok\n\x1b[1;31mfail\x1b[0m done");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual([
      { text: "✓", style: { fg: 2 } },
      { text: " ok", style: {} },
    ]);
    expect(lines[1]![0]).toEqual({ text: "fail", style: { bold: true, fg: 1 } });
    expect(ansiClass(lines[1]![0]!.style)).toBe("ag-ansi-fg1 ag-ansi-b");
  });
  it("a carriage return rewrites the line (progress bars)", () => {
    expect(parseAnsi("10%\r50%\r100%\nnext").map((l) => l.map((s) => s.text).join(""))).toEqual(["100%", "next"]);
  });
  it("drops cursor moves and OSC titles", () => {
    expect(stripAnsi("\x1b]0;title\x07\x1b[2Ka\x1b[1Gb")).toBe("ab");
    expect(parseAnsi("\x1b[2Kx")[0]).toEqual([{ text: "x", style: {} }]);
  });
  it("bright and 256 colours map to the 16 base ones", () => {
    expect(parseAnsi("\x1b[91mx")[0]![0]!.style.fg).toBe(9);
    expect(parseAnsi("\x1b[38;5;3mx")[0]![0]!.style.fg).toBe(3);
    expect(parseAnsi("\x1b[38;5;200mx")[0]![0]!.style.fg).toBeUndefined();
    expect(parseAnsi("\x1b[38;2;1;2;3mx")[0]![0]!.style).toEqual({});
  });
});
