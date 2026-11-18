/**
 * A remote run mid-turn whose link stays down ends on this Mac with a "connection lost" failure instead of showing
 * "Thinking" forever; a link that comes back in time leaves it alone.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";

const ENV = "11111111-2222-3333-4444-555555555555";

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "melon-turn-lost-"));
  process.env.MELON_HOME = home;
  process.env.MELON_REMOTE_TURN_LOST_MS = "60";
  delete process.env.MELON_SOCK;
  mkdirSync(join(home, "environment"), { recursive: true });
  writeFileSync(
    join(home, "environment", "environments.json"),
    JSON.stringify([{ environmentId: ENV, name: "box", fingerprint: "x", deviceId: "d", routes: [], createdAt: 0 }]),
  );
  const bus = new EventBus();
  const config = loadConfig();
  const ctx = createContext(config, bus, new SpaceStore(config));
  await ctx.store.init();
  const sup = new EnvironmentSupervisor(ctx, { watchNetwork: false });
  const events: Array<{ runId: string; event: { t: string; state?: string; failure?: { kind: string } } }> = [];
  bus.subscribe((ev, p) => ev === "agent.event" && events.push(p as never));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = sup as any;
  const link = s.link(ENV);
  const setState = (st: string) => link.setState(st);
  return { s, events, setState };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a turn whose link stays down ends with a reconnect failure", async () => {
  const { s, events, setState } = await setup();
  setState("connected");
  s.onRemoteEvent(ENV, "agent.event", { runId: "r1", event: { t: "status", state: "running" } });
  setState("reconnecting");
  await wait(150);
  const mine = events.filter((e) => e.runId === "r1");
  const msg = mine.find((e) => e.event.t === "message");
  assert.equal(msg?.event.failure?.kind, "disconnected");
  assert.ok(mine.some((e) => e.event.t === "status" && e.event.state === "error"));
});

test("a link back in time, or a finished turn, is left alone", async () => {
  const { s, events, setState } = await setup();
  setState("connected");
  s.onRemoteEvent(ENV, "agent.event", { runId: "r2", event: { t: "status", state: "running" } });
  setState("reconnecting");
  await wait(20);
  setState("connected");
  await wait(120);
  s.onRemoteEvent(ENV, "agent.event", { runId: "r2", event: { t: "status", state: "done" } });
  setState("reconnecting");
  await wait(120);
  assert.equal(events.filter((e) => e.event.t === "message").length, 0);
});
