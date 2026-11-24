import { describe, expect, it } from "vitest";
import { terminalText } from "./terminalText.js";

describe("terminal output as context", () => {
  it("drops colors and titles, applies carriage returns and backspaces", () => {
    const raw = "\x1b]0;zsh\x07\x1b[32m$\x1b[0m npm test\r\nProgress 10%\rProgress 100%\r\nab\bc\r\n\r\n";
    expect(terminalText(raw).text).toBe("$ npm test\nProgress 100%\nac");
  });
  it("keeps the last lines", () => {
    const raw = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
    const r = terminalText(raw, 3);
    expect(r.text).toBe("line 7\nline 8\nline 9");
    expect(r.cut).toBe(true);
  });
});
