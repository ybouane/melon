/** The Core's own socket: a request arrives in whatever pieces, and a large one doesn't hold everything else up. */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { startSyncServer } from "../src/sync/server.js";

let sock: string;
let server: Awaited<ReturnType<typeof startSyncServer>>;
let router: Router;
before(async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-up-"));
  process.env.MELON_HOME = home;
  sock = join(home, "s.sock");
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  router = new Router(buildModules(ctx));
  await router.init();
  server = await startSyncServer(ctx, router, 0, sock);
});
after(async () => {
  await server.close();
  await router.dispose();
});

const frame = (body: Buffer): Buffer => {
  const head = Buffer.from(
    JSON.stringify({
      method: "POST",
      url: "/__melon/rpc",
      headers: { "content-type": "application/json" },
      bodyLen: body.length,
    }),
  );
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length, 0);
  return Buffer.concat([len, head, body]);
};
async function send(pieces: Buffer[], gap = false): Promise<string> {
  const s = connect(sock);
  let got = "";
  s.on("data", (d) => (got += d.toString("latin1")));
  const closed = new Promise<void>((r) => s.on("close", () => r()));
  for (const p of pieces) {
    if (!s.write(p)) await new Promise<void>((r) => s.once("drain", r));
    if (gap) await new Promise((r) => setTimeout(r, 1));
  }
  await closed;
  return got;
}

test("a request is read whole however it is cut", async () => {
  const all = frame(Buffer.from(JSON.stringify({ method: "spaces.list", params: {} })));
  const cuts = [
    [...all].map((b) => Buffer.from([b])),
    [all],
    [all.subarray(0, 3), all.subarray(3, 5), all.subarray(5)],
    [all.subarray(0, all.length - 1), all.subarray(all.length - 1)],
  ];
  for (const [i, pieces] of cuts.entries()) assert.match(await send(pieces, true), /"ok":true/, `cut ${i}`);
});

test("a 24 MB request doesn't stall the process", async () => {
  const all = frame(Buffer.from(JSON.stringify({ method: "no.such", params: { x: "a".repeat(24 * 1024 * 1024) } })));
  const pieces = [];
  for (let i = 0; i < all.length; i += 65536) pieces.push(all.subarray(i, i + 65536));
  let worst = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 5);
  const t = performance.now();
  await send(pieces);
  clearInterval(beat);
  console.log(`24 MB in ${Math.round(performance.now() - t)} ms, longest stall ${Math.round(worst)} ms`);
  assert.ok(performance.now() - t < 1500, "it took quadratic time");
});
