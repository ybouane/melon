/**
 * Commands a tool's own button starts in a new terminal (Run, Install in Terminal, Resume in terminal).
 *
 * The terminal is a page of its own, so the command has to get there somehow, and its address can't be trusted with it:
 * anyone can write a link. The button's tool leaves the command here instead and opens the terminal with a ticket: a
 * random name for it, good once, for a few minutes and in that Space only. A terminal runs what a ticket names; a
 * command written in its address is only typed, for the person to run or not.
 */
import { randomBytes } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";
import type { CoreModule, ModuleFactory } from "./module.js";

/** Long enough for a server's sign-in to finish before the terminal takes the command. */
const TICKET_TTL_MS = 10 * 60_000;
const MAX_TICKETS = 32;
const MAX_COMMAND = 8192;
/** One line of visible text: a line break would run a part of it early, and the others hide what it does. */
const HIDDEN = /[\p{Cc}\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u;

export const terminalLaunchModule: ModuleFactory = (): CoreModule => {
  const waiting = new Map<string, { command: string; spaceId?: string; until: number }>();
  const prune = () => {
    for (const [ticket, w] of waiting) if (w.until <= Date.now()) waiting.delete(ticket);
  };
  return {
    name: "terminalLaunch",
    handlers: {
      "terminal.stageCommand": ({ command, spaceId }) => {
        if (typeof command !== "string" || !command.trim() || command.length > MAX_COMMAND || HIDDEN.test(command))
          throw new RpcError("invalid_params", "a terminal command is one line of visible text");
        prune();
        while (waiting.size >= MAX_TICKETS) waiting.delete(waiting.keys().next().value!); // the oldest
        const ticket = randomBytes(24).toString("base64url");
        waiting.set(ticket, { command, spaceId, until: Date.now() + TICKET_TTL_MS });
        return { ticket };
      },
      "terminal.takeCommand": ({ ticket, spaceId }) => {
        prune();
        const w = waiting.get(ticket);
        if (!w || (w.spaceId && w.spaceId !== spaceId)) return { command: null };
        waiting.delete(ticket);
        return { command: w.command };
      },
    },
  };
};
