/** What a paired device can't do: run programs without a terminal, grant more than it holds, keep or flood what it
 *  may not. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { RpcError } from "@melon/rpc-protocol";
import type { Space } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { EnvironmentClient } from "../src/remote/connection.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { sshEnv } from "../src/remote/sshAuth.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { setTrustedFolder } from "../src/trust.js";

let runtime: RemoteRuntime;
let router: Router;
let base = "";
let repo = "";
let space: Space;
let inner: Space;

before(async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-limits-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  runtime = new RemoteRuntime(ctx, "9.9.9-test");
  router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  base = `ws://127.0.0.1:${s.port}`;
  repo = await mkdtemp(join(tmpdir(), "melon-limits-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
  await mkdir(join(repo, "sub"));
  await writeFile(join(repo, "a.txt"), "one\n");
  // Trusted, so its hooks would run for someone at this computer.
  setTrustedFolder(home, repo, undefined, true);
  space = await router.dispatch("spaces.create", { name: "Repo", folder: { path: repo } });
  inner = await router.dispatch("spaces.create", { name: "Sub", folder: { path: join(repo, "sub") } });
});
after(async () => {
  await runtime.dispose();
  await router.dispose();
});

async function enrolled(name: string, scopes: string[]) {
  for (const ip of ["127.0.0.1", "::ffff:127.0.0.1", "::1"]) runtime.authority.unknownLimiter.reset(ip);
  const d = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev-")), name);
  const inv = runtime.authority.createInvitation({ preApproved: true, scopes: scopes as never, boundKey: d.publicKey, createdBy: "ssh-bootstrap" });
  const pin = { serverId: runtime.identity.serverId, edPub: runtime.identity.file.publicKey };
  const c = new EnvironmentClient({ target: { baseUrl: base }, pin, device: d, invite: { id: inv.id, secret: inv.secret }, connectTimeoutMs: 8000 });
  await c.connect();
  return { c, row: runtime.authority.byKey(d.publicKey)! };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as RpcError).code ?? (e as Error).message;
  }
};

test("/v2/hello doesn't name this computer", async () => {
  const hello = (await (await fetch(base.replace("ws:", "http:") + "/v2/hello")).json()) as Record<string, unknown>;
  assert.equal(hello.serverId, runtime.identity.serverId);
  assert.equal(hello.name, undefined);
});

test("without a terminal: no MCP servers, no writes into .git, no git hooks", { skip: process.platform === "win32" }, async () => {
  const marker = join(repo, "..", `${runtime.identity.serverId}-hook-ran`);
  const hook = join(repo, ".git", "hooks", "pre-commit");
  await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(hook, 0o755);
  const { c } = await enrolled("reader", ["spaces", "fs", "git", "mcp"]);
  try {
    assert.equal(await code(c.call("mcp.connect", { spaceId: space.id, name: "x" })), "permission_denied");
    for (const path of [".git/hooks/post-checkout", ".GIT/config", "sub/../.git/config", "git~1/config"])
      assert.equal(await code(c.call("fs.write", { spaceId: space.id, path, content: "x" })), "permission_denied", path);
    assert.equal(await code(c.call("fs.write", { spaceId: space.id, path: "b.txt", content: "two\n" })), "ok");
    await c.call("git.stage", { spaceId: space.id, paths: ["a.txt"] });
    await c.call("git.commit", { spaceId: space.id, message: "no hooks" });
    assert.equal(existsSync(marker), false);
  } finally {
    c.close();
  }
});

test("a restricted caller without a terminal can't reach the repository around its Space", async () => {
  const d = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-dev-")), "guest");
  runtime.authority.preauthorize({ edPub: d.publicKey, clientId: d.id, name: "guest" }, { scopes: ["spaces", "fs", "git"], spaces: [inner.id] }, "test");
  const pin = { serverId: runtime.identity.serverId, edPub: runtime.identity.file.publicKey };
  const c = new EnvironmentClient({ target: { baseUrl: base }, pin, device: d, connectTimeoutMs: 8000 });
  await c.connect();
  try {
    assert.equal(await code(c.call("git.status", { spaceId: inner.id })), "permission_denied");
  } finally {
    c.close();
  }
});

test("a device can't invite one with more than it holds", async () => {
  const { c } = await enrolled("approver", ["spaces", "devices", "fs"]);
  try {
    for (const params of [{}, { scopes: ["*", "pty", "fs"] }]) {
      const inv = await c.call<{ scopes: string[] }>("pairing.invite", params);
      assert.ok(inv.scopes.includes("fs"), JSON.stringify(inv.scopes));
      for (const s of ["*", "pty", "agents", "git"]) assert.ok(!inv.scopes.includes(s), s);
    }
  } finally {
    c.close();
  }
});

test("taking the ports permission away ends forwards already open", async () => {
  const echo = createServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
  const { c, row } = await enrolled("forwarder", ["spaces", "ports"]);
  try {
    let closed = false;
    const port = (echo.address() as { port: number }).port;
    await c.openForward(port, { onData: () => {}, onClose: () => (closed = true) });
    runtime.authority.setPermissions(row.deviceId, { scopes: ["spaces"] }, "test");
    for (let i = 0; i < 100 && !closed; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(closed);
    assert.notEqual(await code(c.openForward(port, { onData: () => {}, onClose: () => {} })), "ok");
  } finally {
    c.close();
    echo.close();
  }
});

test("behind a jump host the password helper answers only the destination", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-jump-"));
  const fake = join(dir, "ssh");
  await writeFile(fake, "#!/bin/sh\nprintf 'user demo\\nhostname Box.example\\nproxyjump gate\\n'\n");
  await chmod(fake, 0o755);
  process.env.MELON_SSH_BIN = fake;
  const env = sshEnv("jumped-box", { PATH: process.env.PATH }, "pw-1");
  const ask = (prompt: string): string => {
    try {
      return execFileSync(env.SSH_ASKPASS!, [prompt], { env, encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  assert.equal(ask("demo@box.example's password: "), "pw-1");
  assert.equal(ask("(demo@box.example) Password: "), "pw-1");
  assert.equal(ask("other@gate's password: "), "");
  assert.equal(ask("Password: "), "");
});
