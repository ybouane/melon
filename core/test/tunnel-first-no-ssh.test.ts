/**
 * Tunnel first, with NO SSH while the tunnel works (docs/MELON-REMOTE.md): a password-only host (fake `ssh` that takes a
 * password and nothing else; every password ask is logged) is set up once, then:
 *
 *  1. Launch with a working tunnel: connects through it with zero SSH processes and zero password prompts.
 *  2. A server too old to update itself (no `service.update`): no prompt at launch; the update is offered in the
 *     connection details (`serverUpdate.needsSignIn`), and only the person's "Update…" asks for the password, saying why.
 *  3. A server older than the client that can update itself: updated over the tunnel (`remote.selfUpdate`: signed
 *     release from the feed, verified on the server, temporary server restarted onto it) without any SSH; the client
 *     follows the server's new address (a fake Melon Cloud lease) back onto the tunnel.
 *  4. The tunnel is unreachable: SSH fallback + tunnel repair; only now a password prompt, and it says why.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { EnvironmentClient } from "../src/remote/connection.js";
import { generateEd25519, signMessage } from "../src/remote/crypto.js";
import { buildManifest } from "../src/remote/manifest.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { releaseMessage } from "../src/remote/updater.js";
import { answerSshPassword, forgetSshSecret, setSshPrompter, type SshPasswordRequest } from "../src/remote/sshAuth.js";
import type { SignedServerEndpoint } from "../src/remote/endpoint.js";
import { SpaceStore } from "../src/store/spaceStore.js";

// These tests are about the tunnel: servers here publish it alone (direct addresses would rightly win).
process.env.MELON_DIRECT_FOLLOWS_TUNNEL = "0";

const here = dirname(fileURLToPath(import.meta.url));
const coreDir = resolve(here, "..");
const os = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const PW = "hunter2-pw";

let work = "", remoteHome = "", runtimes = "", sshLog = "", cfDir = "", home = "";
let feed: Server, feedUrl = "";
const releaseKey = generateEd25519();
const released = new Map<string, { file: string; sha256: string; size: number }>();
const index: { version: string; os: string; arch: string; path: string; sha256: string }[] = [];

async function until(cond: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const t = Date.now();
  while (!(await cond())) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A runtime of `version`: in this Mac's artifact dir (the SSH install path) and in the release feed (self-update). */
function buildArtifact(version: string): void {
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
  const sha256 = createHash("sha256").update(readFileSync(join(runtimes, file))).digest("hex");
  index.push({ version, os, arch, path: file, sha256 });
  writeFileSync(join(runtimes, "index.json"), JSON.stringify(index));
  released.set(version, { file, sha256, size: statSync(join(runtimes, file)).size });
}

/** The release feed (`/v1/updates/melon-service/<version>`), signed with a test release key the servers pin. */
async function startFeed(): Promise<void> {
  feed = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const m = /^\/v1\/updates\/melon-service\/([^/]+)$/.exec(u.pathname);
    if (m) {
      const v = decodeURIComponent(m[1]!);
      const r = released.get(v);
      if (!r || u.searchParams.get("os") !== os || u.searchParams.get("arch") !== arch) {
        res.writeHead(404).end();
        return;
      }
      const sig = signMessage(releaseKey.privateKeyPem, releaseMessage({ version: v, os, arch, sha256: r.sha256 }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: v, url: `${feedUrl}/files/${r.file}`, sha256: r.sha256, sig, size: r.size }));
      return;
    }
    const f = /^\/files\/(.+)$/.exec(u.pathname);
    if (f && existsSync(join(runtimes, f[1]!))) {
      res.writeHead(200, { "content-type": "application/gzip" }).end(readFileSync(join(runtimes, f[1]!)));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => feed.listen(0, "127.0.0.1", () => r()));
  feedUrl = `http://127.0.0.1:${(feed.address() as net.AddressInfo).port}`;
}

/** A cloudflared stand-in: a fresh quick-tunnel host per start, which dies with the process (its pid is recorded). */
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

const remoteInstance = (): { pid: number; port: number; version: string } =>
  JSON.parse(readFileSync(join(remoteHome, ".melon-service", "data", "environment", "instance.json"), "utf8"));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Cloudflare's edge: a tunnel host name answers only while the cloudflared that made it runs (and isn't killed here). */
class FakeEdge {
  private proxies = new Map<string, { port: number; server: net.Server; sockets: Set<net.Socket> }>();
  readonly dead = new Set<string>();
  private live(host: string): boolean {
    if (this.dead.has(host)) return false;
    try {
      return alive(Number(readFileSync(join(cfDir, `${host}.pid`), "utf8").trim()));
    } catch {
      return false;
    }
  }
  async ensure(host: string): Promise<number> {
    const have = this.proxies.get(host);
    if (have) return have.port;
    const sockets = new Set<net.Socket>();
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
  kill(host: string): void {
    this.dead.add(host);
    const p = this.proxies.get(host);
    if (p) for (const s of p.sockets) s.destroy();
  }
  close(): void {
    for (const p of this.proxies.values()) {
      for (const s of p.sockets) s.destroy();
      p.server.close();
    }
  }
}

type LogLine = { kind: string; host?: string; cmd?: string; auth?: string };
const sshLines = (): LogLine[] =>
  existsSync(sshLog) ? readFileSync(sshLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogLine) : [];

const edge = new FakeEdge();
const ports = new Map<string, number>();
const hostOf = (url: string): string | null => /^wss:\/\/(fake-tunnel-\d+)\.trycloudflare\.com/.exec(url)?.[1] ?? null;
const prompts: SshPasswordRequest[] = [];
let answer: string | null = null;

async function supervisor(coreVersion: string) {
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
    coreVersion,
    releaseFeed: () => feedUrl,
    dialUrl: (url) => {
      const h = hostOf(url);
      if (!h) return url;
      const p = ports.get(h);
      if (!p) void edge.ensure(h).then((port) => ports.set(h, port));
      return `ws://127.0.0.1:${p ?? 9}`;
    },
    timings: { probeTimeoutMs: 1500, failbackMs: 300, failbackMaxMs: 2000, backoffBaseMs: 200, backoffMaxMs: 1000, tunnelRepairMs: 0 },
  });
  // Melon Cloud, played locally: the server's newest signed lease (read straight from the server, as the cloud holds it).
  sup.setResolvers([
    {
      name: "fake-cloud",
      async resolve(serverId: string): Promise<SignedServerEndpoint | null> {
        const rec = sup.list().find((x) => x.serverId === serverId);
        if (!rec?.edPub) return null;
        try {
          const c = new EnvironmentClient({
            target: { baseUrl: `ws://127.0.0.1:${remoteInstance().port}` },
            pin: { serverId, edPub: rec.edPub },
            device: sup.deviceIdentity,
            connectTimeoutMs: 3000,
            clientName: "fake-cloud",
          });
          await c.connect();
          try {
            return await c.call<SignedServerEndpoint>("remote.endpoint", {}, { deadlineMs: 5000 });
          } finally {
            c.close();
          }
        } catch {
          return null;
        }
      },
    },
  ]);
  return { ctx, sup, async stop() { await sup.dispose(); ctx.getDb()?.close(); } };
}

before(async () => {
  delete process.env.MELON_UPDATE_URL;
  delete process.env.MELON_CLOUD_URL;
  work = await mkdtemp(join(tmpdir(), "melon-nossh-"));
  remoteHome = join(work, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  runtimes = join(work, "runtimes");
  sshLog = join(work, "ssh.log");
  cfDir = join(work, "cf");
  mkdirSync(cfDir, { recursive: true });
  home = await mkdtemp(join(tmpdir(), "melon-nossh-local-"));
  await startFeed();
  process.env.MELON_SSH_BIN = join(here, "fixtures", "fake-ssh.mjs");
  process.env.FAKE_REMOTE_HOME = remoteHome;
  process.env.FAKE_SSH_LOG = sshLog;
  process.env.FAKE_SSH_PIDS = join(work, "ssh.pids");
  // Read by the remote Melon Server (fake ssh passes the environment through).
  process.env.MELON_CLOUDFLARED = fakeCloudflared();
  process.env.MELON_TUNNEL_REPAIR_GRACE_MS = "0";
  process.env.MELON_TUNNEL_HEALTH_MS = "0";
  process.env.MELON_RELEASE_PUBKEY = releaseKey.publicKey; // the servers trust only releases signed with this key
  setSshPrompter((req) => {
    prompts.push(req);
    const a = answer;
    setImmediate(() => answerSshPassword(req.requestId, a));
  });
});

after(() => {
  setSshPrompter(null);
  forgetSshSecret("fakehost");
  try {
    process.kill(remoteInstance().pid, "SIGTERM");
  } catch {
    /* none */
  }
  edge.close();
  feed?.close();
  for (const k of ["MELON_CLOUDFLARED", "MELON_TUNNEL_REPAIR_GRACE_MS", "MELON_TUNNEL_HEALTH_MS", "MELON_RELEASE_PUBKEY", "FAKE_SSH_PASSWORD", "MELON_SELF_UPDATE"]) delete process.env[k];
});

test("a password-only host: tunnel at launch with no SSH; updates over the tunnel; SSH (and its prompt) only to repair", { timeout: 300_000 }, async () => {
  buildArtifact("1.0.0.1");
  buildArtifact("1.0.0.2");
  buildArtifact("1.0.0.3");

  // Setup, over SSH with the password (the first setup is where a prompt belongs). The server is one that can't update
  // itself (MELON_SELF_UPDATE=0, like a server from before `service.update`).
  process.env.FAKE_SSH_PASSWORD = PW;
  process.env.MELON_SELF_UPDATE = "0";
  answer = PW;
  {
    const a = await supervisor("1.0.0.1");
    try {
      const s = await a.sup.addSsh("fakehost");
      assert.equal(s.state, "connected");
      assert.ok(prompts.length >= 1, "the first setup asks for the password");
      assert.match(prompts[0]!.reason ?? "", /set up Melon Server/);
      await until(() => a.sup.list()[0]?.activeRoute === "tunnel", 30_000, "the tunnel after setup");
    } finally {
      await a.stop();
    }
  }
  forgetSshSecret("fakehost"); // Melon quits: the password is gone (it was never saved)
  answer = null;

  // 1. Launch with a working tunnel: no SSH at all, no prompt.
  {
    prompts.length = 0;
    const mark = sshLines().length;
    const b = await supervisor("1.0.0.1");
    try {
      b.sup.autoconnect();
      await until(() => b.sup.list()[0]?.state === "connected", 30_000, "connected at launch");
      assert.equal(b.sup.list()[0]!.activeRoute, "tunnel");
      await new Promise((r) => setTimeout(r, 3000)); // background work (auth refresh used to run here)
      assert.deepEqual(sshLines().slice(mark), [], "no ssh process at launch");
      assert.equal(prompts.length, 0);
    } finally {
      await b.stop();
    }
  }

  // 2. This Mac updated to 1.0.0.2; the server (1.0.0.1) can't update itself: no prompt, the update is offered.
  let envId = "";
  {
    prompts.length = 0;
    const mark = sshLines().length;
    const c = await supervisor("1.0.0.2");
    try {
      c.sup.autoconnect();
      envId = c.sup.list()[0]!.environmentId;
      await until(() => !!c.sup.summarize(envId).serverUpdate, 30_000, "the update to be offered");
      const sum = c.sup.summarize(envId);
      assert.equal(sum.state, "connected");
      assert.equal(sum.activeRoute, "tunnel");
      assert.equal(sum.coreVersion, "1.0.0.1");
      assert.deepEqual(sum.serverUpdate, { from: "1.0.0.1", to: "1.0.0.2", needsSignIn: true });
      assert.equal(prompts.length, 0, "no prompt at launch");
      assert.ok(!sshLines().slice(mark).some((l) => l.auth === "password"), "no ssh asked for a password");

      // The person clicks "Update…": now the password is asked for, saying why, and the server is updated over SSH.
      delete process.env.MELON_SELF_UPDATE; // the new server (started over SSH) can update itself
      answer = PW;
      const handlers = c.sup.handlers as Record<string, (p: unknown) => Promise<unknown>>;
      await handlers["remote.updateEnvironment"]!({ environmentId: envId });
      assert.equal(prompts.length, 1);
      assert.match(prompts[0]!.reason ?? "", /update Melon Server/);
      await until(() => c.sup.summarize(envId).coreVersion === "1.0.0.2" && c.sup.summarize(envId).state === "connected", 60_000, "updated over SSH");
      assert.equal(remoteInstance().version, "1.0.0.2");
      assert.equal(c.sup.summarize(envId).serverUpdate, undefined);
      await until(() => c.sup.summarize(envId).activeRoute === "tunnel", 45_000, "back on the tunnel");
    } finally {
      await c.stop();
    }
  }
  forgetSshSecret("fakehost");
  answer = null;

  // 3. This Mac updated to 1.0.0.3; the server (1.0.0.2) updates itself over the tunnel: no SSH, no prompt.
  {
    prompts.length = 0;
    const before = remoteInstance().pid;
    const mark = sshLines().length;
    const d = await supervisor("1.0.0.3");
    try {
      d.sup.autoconnect();
      await until(() => d.sup.summarize(envId).coreVersion === "1.0.0.3" && d.sup.summarize(envId).state === "connected", 90_000, "updated over the tunnel");
      assert.equal(d.sup.summarize(envId).activeRoute, "tunnel");
      assert.notEqual(remoteInstance().pid, before, "the temporary server restarted onto the new version");
      assert.equal(remoteInstance().version, "1.0.0.3");
      assert.deepEqual(sshLines().slice(mark), [], "no ssh process for the update");
      assert.equal(prompts.length, 0);
      const diag = d.sup.handlers["remote.diagnostics"] as (p: unknown) => { message: string }[];
      assert.ok(diag({ environmentId: envId }).some((x) => /over the session/.test(x.message)));

      // 4. The tunnel can't be reached: SSH fallback, and now (only now) the password prompt, saying why.
      answer = PW;
      const cur = hostOf(d.sup.summarize(envId).routes.find((r) => r.kind === "tunnel")!.url!)!;
      edge.kill(cur);
      await until(() => d.sup.summarize(envId).activeRoute === "ssh" && d.sup.summarize(envId).state === "connected", 60_000, "SSH fallback");
      assert.ok(prompts.length >= 1);
      assert.match(prompts[0]!.reason ?? "", /tunnel to .* can't be reached/);
      await until(() => d.sup.summarize(envId).activeRoute === "tunnel" && hostOf(d.sup.summarize(envId).routes.find((r) => r.kind === "tunnel")?.url ?? "") !== cur, 60_000, "repaired tunnel");
    } finally {
      await d.stop();
    }
  }
});
