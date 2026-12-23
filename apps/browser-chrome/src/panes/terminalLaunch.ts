/** Opening a terminal that runs a command: what Melon's own buttons do (Run, Install in Terminal, Resume in terminal). */
import type { MelonClient } from "@melon/client";
import type { SpaceId } from "@melon/types";
import { toolURL } from "../toolUrl.js";

/**
 * Opens a new terminal and runs `command` in it. The address carries only a ticket the Core gave for the command (see
 * core/src/modules/terminalLaunch.ts), as a link could carry any command. Without a ticket the command is typed there
 * instead, for the person to run.
 */
export async function openTerminalWith(
  client: Pick<MelonClient, "call">,
  command: string,
  spaceId?: string,
): Promise<void> {
  const space = spaceId ? { spaceId: spaceId as SpaceId } : {};
  const launch = await client
    .call("terminal.stageCommand", { command, ...space })
    .then((r) => ({ run: r.ticket }))
    .catch(() => ({ command }));
  window.open(toolURL("terminal", { ...space, ...launch }), "_blank");
}
