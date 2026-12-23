import { afterEach, describe, expect, it, vi } from "vitest";
import { openTerminalWith } from "./terminalLaunch.js";

const open = vi.fn();
vi.stubGlobal("window", { open, location: { protocol: "melon:", origin: "melon://agents" } });
afterEach(() => open.mockClear());

describe("openTerminalWith", () => {
  it("opens the terminal with a ticket, never the command", async () => {
    const call = vi.fn().mockResolvedValue({ ticket: "t1" });
    await openTerminalWith({ call } as never, "npm test", "s1");
    expect(call).toHaveBeenCalledWith("terminal.stageCommand", { command: "npm test", spaceId: "s1" });
    expect(open).toHaveBeenCalledWith("melon://terminal/?run=t1", "_blank");
  });
  it("without a ticket the command is typed there instead", async () => {
    await openTerminalWith({ call: vi.fn().mockRejectedValue(new Error("no")) } as never, "npm test");
    expect(open).toHaveBeenCalledWith("melon://terminal/?command=npm+test", "_blank");
  });
});
