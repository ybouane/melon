/**
 * SSH bootstrap + tunnel + shared connection supervisor, exercised through the REAL ssh code path with a fake `ssh`
 * binary (test/fixtures/fake-ssh.mjs): fresh install, reuse, remote execution (fs/git/search/pty/agents) with NO
 * per-command ssh, tunnel self-healing, remote restart, route failback + identity mismatch, port forwarding, and the
 * rule that Melon never stops a persistent service.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildManifest } from "../src/remote/manifest.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { classifySshError } from "../src/remote/ssh.js";
import type { AgentRun, Space } from "@melon/types";

const here = dirname(fileURLToPath(import.meta.url));
const coreDir = resolve(here, "..");
const os = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";

let homeA = "";
let work: string, remoteHome: string, runtimes: string, sshLog: string, sshPids: string, repo: string;

async function until(cond: () => boolean | Promise<boolean>, ms = 20_000, what = "condition"): Promise<void> {
  const t = Date.now();
  while (!(await cond())) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Build a LIGHT runtime artifact (launcher -> this checkout via tsx) with a real manifest + index.json. */
function buildArtifact(version = "0.0.0-dev"): void {
  const stage = join(work, "stage", `melon-service-${version}`);
  mkdirSync(join(stage, "bin"), { recursive: true });
  writeFileSync(
    join(stage, "bin", "melon-service"),
    `#!/bin/sh\ncd ${JSON.stringify(coreDir)}\nexport MELON_CORE_VERSION=${version}\nexec node --import tsx ${JSON.stringify(join(coreDir, "src", "cli.ts"))} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(join(stage, "bin", "melon-service"), 0o755);
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(stage, { version, os, arch })));
  mkdirSync(runtimes, { recursive: true });
  const file = `melon-service-${version}-${os}-${arch}.tar.gz`;
  execFileSync("tar", ["-czf", join(runtimes, file), "-C", join(work, "stage"), `melon-service-${version}`]);
  const sha = createHash("sha256")
    .update(readFileSync(join(runtimes, file)))
    .digest("hex");
  writeFileSync(join(runtimes, "index.json"), JSON.stringify([{ version, os, arch, path: file, sha256: sha }]));
}

async function localCore(label: string, timings = {}) {
  const home = await mkdtemp(join(tmpdir(), `melon-local-${label}-`));
  process.env.MELON_HOME = home;
  process.env.MELON_ENABLE_MOCK_AGENT = "1";
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const sup = new EnvironmentSupervisor(ctx, {
    artifactDirs: [runtimes],
    watchNetwork: false,
    bootstrapService: false,
    bootstrapTunnel: false,
    timings: { probeTimeoutMs: 1500, failbackMs: 400, backoffBaseMs: 200, backoffMaxMs: 1000, ...timings },
  });
  const router = new Router(buildModules(ctx, { runtime: null, client: sup }));
  router.interceptor = sup;
  await router.init();
  return {
    ctx,
    sup,
    router,
    home,
    async stop() {
      await sup.dispose();
      await router.dispose();
      ctx.getDb()?.close();
    },
  };
}

const sshCommands = (): string[] =>
  existsSync(sshLog)
    ? readFileSync(sshLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((e) => e.kind === "exec")
        .map((e) => e.cmd as string)
    : [];
const remoteData = (): string => join(remoteHome, ".melon-service", "data");
const remoteInstance = (): { pid: number; port: number; managedBy: string; environmentId: string } =>
  JSON.parse(readFileSync(join(remoteData(), "environment", "instance.json"), "utf8"));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

before(async () => {
  work = await mkdtemp(join(tmpdir(), "melon-sshtest-"));
  remoteHome = join(work, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  runtimes = join(work, "runtimes");
  sshLog = join(work, "ssh.log");
  sshPids = join(work, "ssh.pids");
  repo = join(remoteHome, "proj");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "README.md"), "# remote project\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync(
    "git",
    ["-c", "user.email=t@t.dev", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"],
    { cwd: repo },
  );
  buildArtifact();
  process.env.MELON_SSH_BIN = join(here, "fixtures", "fake-ssh.mjs");
  process.env.FAKE_REMOTE_HOME = remoteHome;
  process.env.FAKE_SSH_LOG = sshLog;
  process.env.FAKE_SSH_PIDS = sshPids;
});

after(() => {
  // never leave the temporary remote Core running
  try {
    const i = remoteInstance();
    if (alive(i.pid)) process.kill(i.pid, "SIGTERM");
  } catch {
    /* none */
  }
});

test("ssh errors are classified into typed, actionable errors", () => {
  assert.equal(classifySshError("Host key verification failed.", "h").details?.["kind"], "host-key-unknown");
  assert.equal(
    classifySshError("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@", "h").details?.["kind"],
    "host-key-changed",
  );
  assert.equal(classifySshError("h: Permission denied (publickey).", "h").code, "unauthenticated");
  assert.equal(classifySshError("ssh: Could not resolve hostname h", "h").code, "unavailable");
});

test("fresh install over ssh: versioned + verified + atomic, ephemeral Core started, tunnel up, device paired", async () => {
  const a = await localCore("a");
  homeA = a.home;
  // A dev build of Melon: the server it sets up follows dev releases too.
  process.env.MELON_UPDATE_CHANNEL = "dev";
  const summary = await a.sup.addSsh("fakehost").finally(() => delete process.env.MELON_UPDATE_CHANNEL);
  assert.equal(summary.state, "connected");
  assert.equal(summary.activeRoute, "ssh");
  assert.equal(summary.managedBy, "ephemeral");
  assert.equal(JSON.parse(readFileSync(join(remoteData(), "config.json"), "utf8"))["update-channel"], "dev", "first install on the dev channel");

  const root = join(remoteHome, ".melon-service");
  const cur = readlinkSync(join(root, "current"));
  assert.match(cur, /versions\/0\.0\.0-dev-[0-9a-f]{12}$/);
  assert.ok(existsSync(join(cur, "manifest.json")));
  assert.ok(!existsSync(join(root, ".install.lock")), "install lock released");
  assert.equal(remoteInstance().managedBy, "ephemeral");
  assert.equal(remoteInstance().environmentId, summary.environmentId);

  // The Core's HTTP port was reached ONLY through the tunnel; it is bound to loopback.
  assert.equal((await import("node:fs")).readFileSync(sshLog, "utf8").includes('"kind":"tunnel"'), true);
  const reg = JSON.parse(readFileSync(join(a.home, "environment", "environments.json"), "utf8"));
  assert.equal(reg[0].environmentId, summary.environmentId, "environment registry persisted");
  await a.stop();
});

test("a new Core instance reconnects to the SAME environment from the persisted registry (no re-install, no SSH credentials re-prompt)", async () => {
  // Re-open the first device's home: the registry + device key are on disk.
  const home = homeA;
  process.env.MELON_HOME = home;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const before = sshCommands().filter((c) => /cat > /.test(c)).length;
  const sup = new EnvironmentSupervisor(ctx, {
    artifactDirs: [runtimes],
    watchNetwork: false,
    bootstrapService: false,
    bootstrapTunnel: false,
    timings: { probeTimeoutMs: 1500, backoffBaseMs: 200 },
  });
  sup.autoconnect();
  const id = sup.list()[0]!.environmentId;
  await until(() => sup.list()[0]?.state === "connected", 30_000, "reconnect");
  assert.equal(sup.list()[0]!.environmentId, id);
  assert.equal(
    sshCommands().filter((c) => /cat > /.test(c)).length,
    before,
    "no second upload: existing runtime + running Core reused",
  );
  await sup.dispose();
  ctx.getDb()?.close();
});

test("remote execution goes through the remote Core RPC: fs/git/search/pty/agents — no per-command ssh", async () => {
  const a = await localCore("b");
  await a.sup.addSsh("fakehost");
  const space = (await a.router.dispatch("spaces.create", {
    name: "Remote",
    folder: { path: repo, ssh: "fakehost" },
  })) as Space;
  const cmdsBefore = sshCommands().length;

  const tree = (await a.router.dispatch("fs.tree", { spaceId: space.id, dir: "." })) as { name: string }[];
  assert.ok(tree.some((e) => e.name === "README.md"));
  await a.router.dispatch("fs.write", { spaceId: space.id, path: "notes.txt", content: "written via remote core\n" });
  assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "written via remote core\n");
  assert.equal(
    ((await a.router.dispatch("fs.read", { spaceId: space.id, path: "notes.txt" })) as { content: string }).content,
    "written via remote core\n",
  );
  const status = (await a.router.dispatch("git.status", { spaceId: space.id })) as { files: { path: string }[] };
  assert.ok(status.files.some((f) => f.path === "notes.txt"));
  const hits = (await a.router.dispatch("search.query", { spaceId: space.id, query: "remote project" })) as unknown[];
  assert.ok(hits.length >= 1);
  const files = (await a.router.dispatch("search.files", { spaceId: space.id, query: "READ" })) as string[];
  assert.ok(files.some((f) => f.includes("README")));
  // The owner's own Mac reaches files outside the Space's folder on the server too (a Space-scoped device can't:
  // space-grants.test.ts).
  const outside = (await a.router.dispatch("fs.read", { spaceId: space.id, path: "/etc/hosts" })) as { content: string };
  assert.ok(outside.content.length > 0);

  // Space mapping: the local Space now names its environment + the remote Space (no duplicate on re-use).
  const after = (await a.router.dispatch("spaces.get", { id: space.id })) as Space;
  assert.ok(after.folder?.environmentId && after.folder.remoteSpaceId);
  assert.equal(sshCommands().length, cmdsBefore, "no ssh commands were run for file/git/search operations");

  // Terminals: Core-owned remote PTY, bytes streamed back through the shared link, input forwarded.
  let out = "";
  a.ctx.streamOut = (f) => {
    if (f.t === "stream.data") out += f.data;
  };
  const t = (await a.router.dispatch("pty.create", {
    spaceId: space.id,
    cols: 80,
    rows: 24,
    sid: "r1",
    shell: "/bin/sh",
  })) as { id: string };
  a.router.routeStreamData(t.id, "echo remote-pty-$((6*7))\n");
  await until(() => out.includes("remote-pty-42"), 10_000, "remote pty output");

  // Agents run on the remote Core; events and Space ids are translated back.
  const events: { runId: string; event: { t: string; state?: string } }[] = [];
  a.ctx.bus.subscribe((e, p) => {
    if (e === "agent.event") events.push(p as never);
  });
  const run = (await a.router.dispatch("agents.start", {
    spaceId: space.id,
    model: "mock",
    request: { cwd: repo, prompt: "remote hello" },
  })) as AgentRun;
  assert.equal(run.spaceId, space.id, "run is reported against the LOCAL space id");
  await until(
    () => events.some((e) => e.runId === run.id && e.event.t === "status" && e.event.state === "done"),
    10_000,
    "remote agent done",
  );
  const hist = (await a.router.dispatch("agents.events", { runId: run.id })) as { events: unknown[] };
  assert.ok(hist.events.length > 5, "history fetched from the remote durable log");
  await a.stop();
});

test("SSH tunnel self-heals after the connection is killed, and the remote Core restart is re-discovered", async () => {
  const a = await localCore("c");
  await a.sup.addSsh("fakehost");
  const env = a.sup.list()[0]!;
  const space = (await a.router.dispatch("spaces.create", {
    name: "R2",
    folder: { path: repo, ssh: "fakehost" },
  })) as Space;
  await a.router.dispatch("fs.tree", { spaceId: space.id, dir: "." });

  // Kill every live ssh tunnel process (a network drop). The supervisor must reconnect on its own.
  for (const pid of readFileSync(sshPids, "utf8").split("\n").filter(Boolean).map(Number))
    if (alive(pid)) process.kill(pid, "SIGKILL");
  await until(() => a.sup.list()[0]!.state !== "connected", 10_000, "state to drop");
  await until(() => a.sup.list()[0]!.state === "connected", 30_000, "reconnect after tunnel loss");
  assert.ok(
    ((await a.router.dispatch("fs.tree", { spaceId: space.id, dir: "." })) as unknown[]).length > 0,
    "calls work again, same environment",
  );
  assert.equal(a.sup.list()[0]!.environmentId, env.environmentId);

  // Restart the remote Core (new loopback port, new pid): the tunnel is re-pointed and the link recovers.
  const inst = remoteInstance();
  process.kill(inst.pid, "SIGTERM");
  await until(() => !alive(inst.pid), 10_000, "remote core exit");
  await until(
    () => a.sup.list()[0]!.state === "connected" && remoteInstance().pid !== inst.pid,
    60_000,
    "remote core restarted + relinked",
  );
  assert.ok(((await a.router.dispatch("fs.tree", { spaceId: space.id, dir: "." })) as unknown[]).length > 0);
  await a.stop();
});

test("a second device pairs to the SAME environment and lands on the same server Space for the same synced Space; routes fail back and identity is enforced", async () => {
  const a = await localCore("d");
  const s1 = await a.sup.addSsh("fakehost");
  const b = await localCore("e");
  const s2 = await b.sup.addSsh("fakehost");
  assert.equal(s1.environmentId, s2.environmentId, "same environment id from both devices");
  assert.equal(sshCommands().filter((c) => /cat > .*\.dl-.*\.tgz/.test(c)).length, 1, "runtime was uploaded once in total");

  const sa = (await a.router.dispatch("spaces.create", {
    name: "Shared",
    folder: { path: repo, ssh: "fakehost" },
  })) as Space;
  // The same synced Space on the second device (a synced copy keeps its id).
  const sb = (await b.router.dispatch("spaces.create", {
    id: sa.id,
    name: "Shared",
    folder: { path: repo, ssh: "fakehost" },
  })) as Space;
  assert.equal(sb.id, sa.id);
  await a.router.dispatch("fs.tree", { spaceId: sa.id, dir: "." });
  await b.router.dispatch("fs.tree", { spaceId: sb.id, dir: "." });
  // Only ONE server Space for that synced Space (it carries the synced id), whichever device got there first.
  const dev = (await import("../src/remote/device.js")).loadOrCreateDevice(a.home);
  void dev;
  const remoteSpaces = readdirJson(join(remoteData(), "spaces"));
  assert.equal((remoteSpaces as { id?: string }[]).filter((s) => s.id === sa.id).length, 1, "no duplicate Space across devices");
  assert.equal((await a.ctx.store.getSpace(sa.id as never))?.folder?.remoteSpaceId, sa.id);
  assert.equal((await b.ctx.store.getSpace(sb.id as never))?.folder?.remoteSpaceId, sa.id);

  // Route failback: start with a dead LAN route (higher priority) + working ssh; fix the LAN route; expect to return to it.
  const inst = remoteInstance();
  const envId = s1.environmentId;
  await a.sup.setRoutes(envId, [
    { id: "lan1", kind: "direct", priority: 10, enabled: true, url: "ws://127.0.0.1:9" },
    { id: "ssh", kind: "ssh", priority: 30, enabled: true, sshHost: "fakehost" },
  ]);
  assert.equal(a.sup.list()[0]!.activeRoute, "ssh");
  await a.sup.setRoutes(envId, [
    { id: "lan1", kind: "direct", priority: 10, enabled: true, url: `ws://127.0.0.1:${inst.port}` },
    { id: "ssh", kind: "ssh", priority: 30, enabled: true, sshHost: "fakehost" },
  ]);
  // (any transport is fine: the session is end-to-end encrypted and authenticated)
  await until(
    () =>
      a.sup.list()[0]!.activeRoute === "direct" ||
      a.sup.list()[0]!.routes.find((r) => r.id === "lan1")?.state === "healthy",
    15_000,
    "fail back to preferred route",
  );

  // Switching the route in use OFF moves the open session to another enabled route (it used to stay on the disabled one).
  const activeId = () => (a.sup as unknown as { links: Map<string, { active?: { id: string } }> }).links.get(envId)?.active?.id;
  await until(() => activeId() === "lan1", 15_000, "lan1 to be the route in use");
  await a.sup.setRoutes(envId, [
    { id: "lan1", kind: "direct", priority: 10, enabled: false, url: `ws://127.0.0.1:${inst.port}` },
    { id: "lan2", kind: "direct", priority: 20, enabled: true, url: `ws://127.0.0.1:${inst.port}` },
    { id: "ssh", kind: "ssh", priority: 30, enabled: true, sshHost: "fakehost" },
  ]);
  await until(() => activeId() === "lan2", 15_000, "the open session to leave the disabled route");

  // A route that reaches a DIFFERENT environment is refused (cryptographic identity check), never used.
  const other = await mkdtemp(join(tmpdir(), "melon-otherenv-"));
  const oc = await startOtherCore(other);
  const otherPort = oc.port;
  await a.sup.setRoutes(envId, [
    { id: "evil", kind: "direct", priority: 5, enabled: true, url: `ws://127.0.0.1:${otherPort}` },
    { id: "ssh", kind: "ssh", priority: 30, enabled: true, sshHost: "fakehost" },
  ]);
  await until(
    () => a.sup.list()[0]!.routes.find((r) => r.id === "evil")?.state === "denied",
    15_000,
    "identity mismatch to be flagged",
  );
  await new Promise((r) => setTimeout(r, 1500)); // several failback probes later...
  assert.equal(
    a.sup.list()[0]!.routes.find((r) => r.id === "evil")?.state,
    "denied",
    "the impostor route stays refused",
  );
  assert.equal(a.sup.list()[0]!.environmentId, envId);
  assert.ok(
    Array.isArray(await a.router.dispatch("fs.tree", { spaceId: sa.id, dir: "." })),
    "still talking to the real environment",
  );
  await a.stop();
  await b.stop();
  await oc.stop();
});

test("port forwarding: a remote dev server is previewable on a loopback port", async () => {
  const a = await localCore("f");
  await a.sup.addSsh("fakehost");
  const dev = createServer((_q, r) => r.end("hello from remote dev server"));
  await new Promise<void>((r) => dev.listen(0, "127.0.0.1", r));
  const remotePort = (dev.address() as { port: number }).port;
  const space = (await a.router.dispatch("spaces.create", {
    name: "Fwd",
    folder: { path: repo, ssh: "fakehost" },
  })) as Space;
  const fwd = await a.router.dispatch("remote.forwardPort", { spaceId: space.id, remotePort });
  assert.match(fwd.url, /^http:\/\/localhost:\d+$/);
  const body = await (await fetch(`http://127.0.0.1:${fwd.localPort}/`)).text();
  assert.equal(body, "hello from remote dev server");
  await a.router.dispatch("remote.unforwardPort", { spaceId: space.id, localPort: fwd.localPort });
  await assert.rejects(() => fetch(`http://127.0.0.1:${fwd.localPort}/`));
  dev.close();
  await a.stop();
});

test("a newly SSH-set-up server is linked to the signed-in account right away (sealed), with no Space shared", async () => {
  const registered: string[] = [];
  const fakeCloud = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://x");
      const send = (st: number, j: unknown) => {
        res.writeHead(st, { "content-type": "application/json" });
        res.end(JSON.stringify(j));
      };
      if (u.pathname === "/v1/account") return send(200, { account: { id: "acc_ssh" } });
      if (req.method === "POST" && u.pathname === "/v1/servers") {
        const b = JSON.parse(raw);
        registered.push(b.serverId);
        return send(200, { serverToken: `mst_${String(b.serverId).slice(4)}.t` });
      }
      send(404, { error: { message: "no" } });
    });
  });
  await new Promise<void>((r) => fakeCloud.listen(0, "127.0.0.1", () => r()));
  const cloudUrl = `http://127.0.0.1:${(fakeCloud.address() as { port: number }).port}`;
  process.env.MELON_CLOUD_VERSION = "9.9.9-test";
  process.env.MELON_CLOUD_BUILD_KEY = "k".repeat(40);
  const a = await localCore("link");
  try {
    a.sup.setCloud({ base: cloudUrl, token: "user-token", discoveryKey: randomBytes(32) });
    const s = await a.sup.addSsh("fakehost");
    assert.equal(s.state, "connected");
    assert.equal((await a.ctx.store.listSpaces()).length, 0, "no Space on it");
    await until(() => registered.length > 0, 20_000, "the server registered to the account");
    const c = (a.sup as unknown as { links: Map<string, { client: { call<T>(m: string, p: unknown): Promise<T> } }> }).links.get(s.environmentId)!.client;
    await until(async () => (await c.call<{ cloud: { sealed: boolean; account?: string } | null }>("remote.discoveryStatus", {})).cloud?.account === "acc_ssh", 20_000, "the server holding its cloud credential");
    const st = await c.call<{ cloud: { sealed: boolean; url: string } }>("remote.discoveryStatus", {});
    assert.equal(st.cloud.sealed, true, "addresses sealed with the server's lease key");
    assert.equal(st.cloud.url, cloudUrl);
    await c.call("remote.discovery", { cloud: null }); // leave the shared remote as it was for the next tests
  } finally {
    delete process.env.MELON_CLOUD_VERSION;
    delete process.env.MELON_CLOUD_BUILD_KEY;
    await a.stop();
    fakeCloud.close();
  }
});

test("never terminate a persistent service: only a temporary Core Melon launched may be stopped, and only on request", async () => {
  // Stop the Core Melon started earlier, then run one as an installed-service-like process.
  const old = remoteInstance();
  process.kill(old.pid, "SIGTERM");
  await until(() => !alive(old.pid), 10_000);
  const launcher = join(remoteHome, ".melon-service", "current", "bin", "melon-service");
  const svc = spawn(launcher, ["serve", "--home", remoteData(), "--port", "0", "--managed", "service"], {
    stdio: "ignore",
    detached: true,
  });
  svc.unref();
  await until(
    () => {
      try {
        return remoteInstance().managedBy === "service" && remoteInstance().pid !== old.pid;
      } catch {
        return false;
      }
    },
    30_000,
    "service-managed core",
  );
  const svcPid = remoteInstance().pid;

  const a = await localCore("g");
  const s = await a.sup.addSsh("fakehost");
  assert.equal(s.managedBy, "service", "existing service reused");
  await a.sup.dispose(); // disconnect
  assert.ok(alive(svcPid), "disconnecting never stops a persistent service");
  // Even an explicit ephemeral-stop request is refused for a service (the CLI's safety rail).
  assert.throws(
    () =>
      execFileSync(launcher, ["stop", "--only-ephemeral", "--launched-by", "anyone", "--home", remoteData()], {
        stdio: "pipe",
      }),
    /refused|Command failed/,
  );
  assert.ok(alive(svcPid));
  process.kill(svcPid, "SIGTERM");
  await a.router.dispose();
  a.ctx.getDb()?.close();
});

test("several Spaces on one server — the same folder or not — stay distinct: own server Spaces, own terminals, each in account access on its own", async () => {
  const a = await localCore("multi");
  const env = (await a.sup.addSsh("fakehost")).environmentId;
  const other = join(remoteHome, "proj-other");
  mkdirSync(other, { recursive: true });
  const mk = async (name: string, path: string) => (await a.router.dispatch("spaces.create", { name, folder: { path, ssh: "fakehost" } })) as Space;
  const s1 = await mk("One", repo);
  const s2 = await mk("Two", repo); // the same folder as One
  const s3 = await mk("Three", other);
  for (const s of [s1, s2, s3]) await a.router.dispatch("fs.tree", { spaceId: s.id, dir: "." });
  const rid = async (s: Space) => (await a.ctx.store.getSpace(s.id as never))!.folder!.remoteSpaceId!;
  const ids = [await rid(s1), await rid(s2), await rid(s3)];
  assert.equal(new Set(ids).size, 3, "three server Spaces");
  assert.deepEqual(ids, [s1.id, s2.id, s3.id], "each server Space takes its synced id");
  const onServer = readdirJson(join(remoteData(), "spaces")) as { id?: string; folder?: { path: string } }[];
  for (const s of [s1, s2]) assert.equal(onServer.find((x) => x.id === s.id)?.folder?.path, repo);

  // Terminals belong to their own Space.
  const t1 = (await a.router.dispatch("pty.create", { spaceId: s1.id, cols: 80, rows: 24 })) as { id: string };
  const t2 = (await a.router.dispatch("pty.create", { spaceId: s2.id, cols: 80, rows: 24 })) as { id: string };
  assert.notEqual(t1.id, t2.id);
  const listed = async (s: Space) => ((await a.router.dispatch("pty.list", { spaceId: s.id })) as { id: string }[]).map((t) => t.id);
  assert.ok((await listed(s1)).includes(t1.id) && !(await listed(s1)).includes(t2.id));
  assert.ok((await listed(s2)).includes(t2.id) && !(await listed(s2)).includes(t1.id));

  // Account access (this device holds credentials and the account's key for the server) lists each of them.
  const serverId = a.sup.list().find((x) => x.environmentId === env)!.serverId!;
  a.sup.setAccountAccess({ epoch: 1, keys: { [serverId]: randomBytes(32).toString("base64url") } });
  const client = () => (a.sup as unknown as { links: Map<string, { client: { call<T>(m: string, p: object): Promise<T> } }> }).links.get(env)!.client;
  const accessSpaces = async () => ((await client().call<{ access: { spaces: string[] } | null }>("account.access.get", {})).access?.spaces ?? []).slice().sort();
  await until(async () => (await accessSpaces()).length === 3, 15_000, "account access to list the three Spaces");
  assert.deepEqual(await accessSpaces(), [...ids].sort());

  // Switching one off takes only that one out; the other Space in the same folder keeps working.
  await a.ctx.store.updateSpace(s2.id as never, { sync: { enabled: true, accountAccess: false } } as never);
  a.ctx.bus.emit("space.updated", { space: (await a.ctx.store.getSpace(s2.id as never))! });
  await until(async () => !(await accessSpaces()).includes(s2.id), 15_000, "Two out of account access");
  assert.deepEqual(await accessSpaces(), [s1.id, s3.id].sort());
  assert.ok((await listed(s1)).includes(t1.id), "One's terminal is untouched");
  assert.ok(Array.isArray(await a.router.dispatch("fs.tree", { spaceId: s1.id, dir: "." })));
  // Killing a remote terminal tells this device's views it ended (the event used to be dropped with the forgotten id).
  const exited = new Promise<{ id: string; spaceId: string }>((res) => {
    a.ctx.bus.subscribe((event, payload) => {
      if (event === "pty.exited" && (payload as { id: string }).id === t1.id) res(payload as { id: string; spaceId: string });
    });
  });
  await a.router.dispatch("pty.kill", { id: t1.id });
  await a.router.dispatch("pty.kill", { id: t2.id });
  assert.equal((await Promise.race([exited, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no pty.exited reached the client Core")), 10_000))])).spaceId, s1.id);
  await a.stop();
});

function readdirJson(dir: string): { folder?: { path: string } }[] {
  const fs = require_fs();
  return fs.readdirSync(dir).map((d: string) => {
    try {
      return JSON.parse(fs.readFileSync(join(dir, d, "space.json"), "utf8"));
    } catch {
      return {};
    }
  });
}
function require_fs() {
  return { readdirSync: (p: string) => (existsSync(p) ? readdirSyncImpl(p) : []), readFileSync };
}
import { readdirSync as readdirSyncImpl } from "node:fs";

/** A second, unrelated environment (different id/key) reachable on loopback — used to prove identity pinning. */
async function startOtherCore(home: string): Promise<{ port: number; stop(): Promise<void> }> {
  const { RemoteRuntime } = await import("../src/remote/runtime.js");
  const prev = process.env.MELON_HOME;
  process.env.MELON_HOME = home;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const rt = new RemoteRuntime(ctx, "other");
  const router = new Router(buildModules(ctx, { runtime: rt, client: null }));
  rt.attachRouter(router);
  const s = await rt.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  process.env.MELON_HOME = prev;
  return {
    port: s.port,
    async stop() {
      await rt.dispose();
      await router.dispose();
      ctx.getDb()?.close();
    },
  };
}
