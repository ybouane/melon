/** A command one of Melon's own buttons starts in a new terminal: one ticket, one run, in its own Space. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowed } from "../src/capabilities.js";
import type { CoreContext } from "../src/ctx.js";
import { terminalLaunchModule } from "../src/modules/terminalLaunch.js";
import { LOCAL_ONLY_METHODS } from "../src/remote/authz.js";

const S1 = "s1" as never;
const S2 = "s2" as never;
const make = () => {
  const { handlers } = terminalLaunchModule({} as CoreContext);
  return {
    stage: async (command: string, spaceId?: never) =>
      (await handlers["terminal.stageCommand"]!({ command, spaceId })).ticket,
    take: async (ticket: string, spaceId?: never) =>
      (await handlers["terminal.takeCommand"]!({ ticket, spaceId })).command,
  };
};

test("a ticket gives its command once, and only in its Space", async () => {
  const { stage, take } = make();
  const ticket = await stage("npm test", S1);
  assert.equal(await take(ticket, S2), null);
  assert.equal(await take(ticket), null);
  assert.equal(await take(ticket, S1), "npm test");
  assert.equal(await take(ticket, S1), null, "a reloaded or restored tab doesn't run it again");
});

test("a made-up ticket gives nothing", async () => {
  const { stage, take } = make();
  await stage("npm test", S1);
  for (const t of ["", "x", "npm test", "__proto__", undefined as never]) assert.equal(await take(t, S1), null);
});

test("tickets can't be guessed, and unused ones don't pile up or last", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { stage, take } = make();
  const tickets = [];
  for (let i = 0; i < 40; i++) tickets.push(await stage(`echo ${i}`, S1));
  assert.equal(new Set(tickets).size, 40);
  assert.match(tickets[0]!, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(await take(tickets[0]!, S1), null, "the oldest made room");
  assert.equal(await take(tickets[39]!, S1), "echo 39");
  t.mock.timers.tick(10 * 60_000);
  assert.equal(await take(tickets[38]!, S1), null, "expired");
});

test("only one line of visible text is taken", async () => {
  const { stage } = make();
  for (const c of [
    "",
    "  ",
    "a\nb",
    "a\rb",
    "a\u0003b",
    "a\u001b[201~b",
    "a\u202eb",
    "a\u200bb",
    "x".repeat(9000),
    1 as never,
  ])
    await assert.rejects(stage(c, S1), /one line of visible text/, JSON.stringify(c).slice(0, 20));
  assert.ok(await stage("cd '/a b/é' && claude --resume 1", S1));
});

test("only tools with such a button leave a command, only a terminal takes one, and never another device", () => {
  for (const [tool, stage, take] of [
    ["agents", true, false],
    ["files", true, false],
    ["terminal", false, true],
    ["editor", false, false],
    ["docs", false, false],
    ["unknown", false, false],
  ] as const) {
    assert.equal(isAllowed(tool, "terminal.stageCommand"), stage, tool);
    assert.equal(isAllowed(tool, "terminal.takeCommand"), take, tool);
  }
  assert.ok(LOCAL_ONLY_METHODS.has("terminal.stageCommand") && LOCAL_ONLY_METHODS.has("terminal.takeCommand"));
});
