/** A Core launched by a shell answers only requests that carry the shell's token (MCP has its own). */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { startSyncServer } from "../src/sync/server.js";
import { readShellToken } from "../src/sync/shellToken.js";

const TOKEN = "t".repeat(64);

function call(socketPath: string, extra: Record<string, unknown>): Promise<number> {
  const body = Buffer.from(JSON.stringify({ method: "core.ping", params: {} }));
  const head = Buffer.from(JSON.stringify({ method: "POST", url: "/__melon/rpc", headers: {}, bodyLen: body.length, ...extra }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length);
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const s = connect(socketPath, () => s.write(Buffer.concat([len, head, body])));
    s.on("data", (d) => (got = Buffer.concat([got, d])));
    s.on("end", () => resolve((JSON.parse(got.subarray(4, 4 + got.readUInt32BE(0)).toString()) as { status: number }).status));
    s.on("error", reject);
  });
}

test("the socket needs the shell's token", { skip: process.platform === "win32" }, async () => {
  process.env.MELON_HOME = await mkdtemp(join(tmpdir(), "melon-st-"));
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const router = new Router(buildModules(ctx));
  await router.init();
  const socketPath = join(await mkdtemp("/tmp/mst-"), "s.sock");
  const server = await startSyncServer(ctx, router, 0, socketPath, TOKEN);
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await call(socketPath, {}), 403);
    assert.equal(await call(socketPath, { token: "x".repeat(64) }), 403);
    assert.equal(await call(socketPath, { token: TOKEN }), 200);
  } finally {
    await server.close();
    await router.dispose();
  }
});

test("the token is read from stdin, and only when the shell says so", async () => {
  assert.equal(await readShellToken(new PassThrough(), {}), undefined);
  const input = new PassThrough();
  const env: NodeJS.ProcessEnv = { MELON_SOCK_TOKEN_STDIN: "1" };
  const read = readShellToken(input, env);
  input.end(`${TOKEN}\n`);
  assert.equal(await read, TOKEN);
  assert.equal(env.MELON_SOCK_TOKEN_STDIN, undefined);
  const empty = new PassThrough();
  const failed = assert.rejects(readShellToken(empty, { MELON_SOCK_TOKEN_STDIN: "1" }), /no socket token/);
  empty.end();
  await failed;
});
