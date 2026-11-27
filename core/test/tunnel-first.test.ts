/**
 * Tunnel first (docs/MELON-REMOTE.md): once a server is set up over SSH, the device that set it up uses the server's
 * tunnel like every other device; SSH is only the setup / repair / fallback path. Exercised through the REAL ssh code
 * path (fake `ssh`, test/fixtures/fake-ssh.mjs), a real Melon Server on the "remote" side whose Quick Tunnel is a fake
 * `cloudflared`, and a stand-in for Cloudflare's edge: each fake tunnel host name is dialed at a local TCP proxy in front
 * of the server (`dialUrl`), which the test can take down.
 *
 *  1. Setup over SSH, then the tunnel's address arrives (pushed by the server over the SSH session): the link moves to
 *     the tunnel and closes its SSH forward.
 *  2. The tunnel breaks: the link falls back to SSH after a bounded probe, asks the server to repair its tunnel (the
 *     server can't reach it either, so it makes a new one and re-publishes its lease), and returns to the new tunnel.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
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

// These tests are about the tunnel: servers here publish it alone (direct addresses would rightly win).
process.env.MELON_DIRECT_FOLLOWS_TUNNEL = "0";

const here = dirname(fileURLToPath(import.meta.url));
const coreDir = resolve(here, "..");
const os = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";

let work: string, remoteHome: string, runtimes: string, sshLog: string, cfDir: string;

async function until(cond: () => boolean | Promise<boolean>, ms = 20_000, what = "condition"): Promise<void> {
  const t = Date.now();
  while (!(await cond())) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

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
  const sha = createHash("sha256").update(readFileSync(join(runtimes, file))).digest("hex");
  writeFileSync(join(runtimes, "index.json"), JSON.stringify([{ version, os, arch, path: file, sha256: sha }]));
}

/** A cloudflared stand-in: a fresh quick-tunnel host name per start (`fake-tunnel-<n>`), registered, alive until killed. */
function fakeCloudflared(): string {
  const bin = join(cfDir, "cloudflared");
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(cat "${cfDir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${cfDir}/n"
echo $$ > "${cfDir}/fake-tunnel-$n.pid"
echo "INF |  https://fake-tunnel-$n.trycloudflare.com  |" >&2
echo "INF Registered tunnel connection connIndex=0 location=test protocol=quic" >&2
trap 'exit 0' TERM
while :; do sleep 1; done
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

const remoteInstance = (): { pid: number; port: number } =>
  JSON.parse(readFileSync(join(remoteHome, ".melon-service", "data", "environment", "instance.json"), "utf8"));

/** Cloudflare's edge, played locally: one TCP proxy per tunnel host name, in front of the server's loopback port. */
class FakeEdge {
  private proxies = new Map<string, { port: number; server: net.Server; sockets: Set<net.Socket> }>();
  readonly dead = new Set<string>();
  private watch: NodeJS.Timeout | null = null;

  /** A tunnel host name answers only while the cloudflared that made it runs (the server restarts its tunnel on a repair
   *  or a restart: the old name dies with it, as at Cloudflare), and until the test kills it. */
  private live(host: string): boolean {
    if (this.dead.has(host)) return false;
    try {
      const pid = Number(readFileSync(join(cfDir, `${host}.pid`), "utf8").trim());
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  dialed: string[] = [];

  async ensure(host: string): Promise<number> {
    const have = this.proxies.get(host);
    if (have) return have.port;
    const sockets = new Set<net.Socket>();
    // Connections through a tunnel whose cloudflared went away drop, as they would at Cloudflare.
    this.watch ??= setInterval(() => {
      for (const [h, p] of this.proxies) if (!this.live(h)) for (const x of p.sockets) x.destroy();
    }, 200);
    this.watch.unref?.();
    const server = net.createServer((c) => {
      if (!this.live(host)) return c.destroy();
      const up = net.connect({ host: "127.0.0.1", port: remoteInstance().port });
      sockets.add(c);
      c.pipe(up);
      up.pipe(c);
      const end = (): void => {
        sockets.delete(c);
        c.destroy();
        up.destroy();
      };
      c.on("error", end);
      up.on("error", end);
      c.on("close", end);
      up.on("close", end);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as net.AddressInfo).port;
    this.proxies.set(host, { port, server, sockets });
    return port;
  }

  /** The tunnel stops answering: connections through it drop and new ones are refused. */
  kill(host: string): void {
    this.dead.add(host);
    const p = this.proxies.get(host);
    if (!p) return;
    for (const s of p.sockets) s.destroy();
    p.server.close();
  }

  close(): void {
    if (this.watch) clearInterval(this.watch);
    for (const p of this.proxies.values()) {
      for (const s of p.sockets) s.destroy();
      p.server.close();
    }
  }
}

before(async () => {
  work = await mkdtemp(join(tmpdir(), "melon-tunnelfirst-"));
  remoteHome = join(work, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  runtimes = join(work, "runtimes");
  sshLog = join(work, "ssh.log");
  cfDir = join(work, "cf");
  mkdirSync(cfDir, { recursive: true });
  buildArtifact();
  process.env.MELON_SSH_BIN = join(here, "fixtures", "fake-ssh.mjs");
  process.env.FAKE_REMOTE_HOME = remoteHome;
  process.env.FAKE_SSH_LOG = sshLog;
  process.env.FAKE_SSH_PIDS = join(work, "ssh.pids");
  // Read by the remote Melon Server (fake ssh passes the environment through).
  process.env.MELON_CLOUDFLARED = fakeCloudflared();
  process.env.MELON_TUNNEL_REPAIR_GRACE_MS = "0";
  process.env.MELON_TUNNEL_HEALTH_MS = "0"; // the remote server's own health check (fake host names)
});

after(() => {
  try {
    process.kill(remoteInstance().pid, "SIGTERM");
  } catch {
    /* none */
  }
  delete process.env.MELON_CLOUDFLARED;
  delete process.env.MELON_TUNNEL_REPAIR_GRACE_MS;
  delete process.env.MELON_TUNNEL_HEALTH_MS;
});

const sshForwards = (): number[] =>
  existsSync(sshLog)
    ? readFileSync(sshLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((e) => e.kind === "tunnel")
        .map((e) => e.pid as number)
    : [];
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("the device that set a server up over SSH uses its tunnel, and falls back to SSH + repairs the tunnel when it breaks", { timeout: 180_000 }, async () => {
  const edge = new FakeEdge();
  const hostOf = (url: string): string | null => /^wss:\/\/(fake-tunnel-\d+)\.trycloudflare\.com/.exec(url)?.[1] ?? null;
  const ports = new Map<string, number>();
  const home = await mkdtemp(join(tmpdir(), "melon-local-tf-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const sup = new EnvironmentSupervisor(ctx, {
    artifactDirs: [runtimes],
    watchNetwork: false,
    bootstrapService: false,
    bootstrapTunnel: true,
    dialUrl: (url) => {
      const h = hostOf(url);
      if (!h) return url;
      edge.dialed.push(h);
      const p = ports.get(h);
      // Not listening yet: a closed port (the proxy is made right below, the next attempt reaches it).
      if (!p) void edge.ensure(h).then((port) => ports.set(h, port));
      return `ws://127.0.0.1:${p ?? 9}`;
    },
    timings: { probeTimeoutMs: 1500, failbackMs: 300, failbackMaxMs: 2000, backoffBaseMs: 200, backoffMaxMs: 1000, tunnelRepairMs: 0 },
  });
  const router = new Router(buildModules(ctx, { runtime: null, client: sup }));
  router.interceptor = sup;
  await router.init();
  try {
    // 1. First setup goes over SSH (install, pair with an invitation bound to this device, tunnel on).
    const s = await sup.addSsh("fakehost");
    assert.equal(s.state, "connected");
    const env = s.environmentId;
    const summary = () => sup.list().find((x) => x.environmentId === env)!;
    const tunnelRoute = () => summary().routes.find((r) => r.kind === "tunnel");
    // The tunnel comes up on the server after the session is made: its address reaches us over the SSH session and
    // the link moves to it.
    await until(() => summary().activeRoute === "tunnel", 30_000, "the link to move to the tunnel after setup");
    assert.equal(summary().state, "connected");
    const first = hostOf(tunnelRoute()!.url!)!;
    assert.ok(first, "a tunnel route from the server's lease");
    assert.equal(tunnelRoute()!.source, "lease");
    // Off SSH, its forward isn't kept open.
    await until(() => sshForwards().every((p) => !alive(p)), 10_000, "the SSH forward to close");
    // Work goes through the tunnel.
    mkdirSync(join(remoteHome, "proj"), { recursive: true });
    const sp = (await router.dispatch("spaces.create", { name: "Remote", folder: { path: join(remoteHome, "proj"), ssh: "fakehost" } })) as { id: string };
    assert.ok(Array.isArray(await router.dispatch("fs.tree", { spaceId: sp.id, dir: "." })));

    const forwardsBefore = sshForwards().length;

    // 2. The tunnel breaks. The link falls back to SSH (bounded probe), asks the server to repair its tunnel, and the
    //    server — which can't reach its own tunnel either — replaces it and publishes the new address.
    edge.kill(first);
    await until(() => summary().activeRoute === "ssh" && summary().state === "connected", 30_000, "SSH fallback");
    assert.ok(sshForwards().length > forwardsBefore, "an SSH forward was opened for the fallback");
    await until(
      async () => ((await router.dispatch("remote.diagnostics", { environmentId: env })) as { message: string }[]).some((d) => /repair its tunnel: restarted/.test(d.message)),
      30_000,
      "the server to restart its tunnel",
    );
    await until(() => summary().activeRoute === "tunnel" && hostOf(tunnelRoute()?.url ?? "") !== first, 45_000, "back on the new tunnel");
    const second = hostOf(tunnelRoute()!.url!)!;
    assert.notEqual(second, first);
    assert.ok(edge.dialed.includes(second));
    await until(() => sshForwards().every((p) => !alive(p)), 10_000, "the SSH forward to close again");
    assert.ok(Array.isArray(await router.dispatch("fs.tree", { spaceId: sp.id, dir: "." })), "work resumes over the new tunnel");

    // 3. This device's Core starts again (persisted registry + lease cache): straight to the tunnel, no SSH forward.
    await sup.dispose();
    const forwards = sshForwards().length;
    const sup2 = new EnvironmentSupervisor(ctx, {
      artifactDirs: [runtimes],
      watchNetwork: false,
      bootstrapService: false,
      bootstrapTunnel: true,
      dialUrl: (url) => {
        const h = hostOf(url);
        return h && ports.get(h) ? `ws://127.0.0.1:${ports.get(h)}` : url;
      },
      timings: { probeTimeoutMs: 1500, failbackMs: 300, backoffBaseMs: 200, backoffMaxMs: 1000, tunnelRepairMs: 0 },
    });
    try {
      sup2.autoconnect();
      await until(() => sup2.list()[0]?.state === "connected", 30_000, "reconnect after a restart");
      assert.equal(sup2.list()[0]!.activeRoute, "tunnel");
      assert.equal(sshForwards().length, forwards, "no SSH forward on a normal start");
    } finally {
      await sup2.dispose();
    }
  } finally {
    edge.close();
    await sup.dispose();
    await router.dispose();
    ctx.getDb()?.close();
  }
});
