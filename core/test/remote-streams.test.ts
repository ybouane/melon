/**
 * Terminals and agent sessions on a remote Space keep working across everything the link goes through
 *: the tunnel breaking (failover to SSH), the return to the tunnel (failback), and the Melon
 * Server restarting (an update). Exercised end to end like test/tunnel-first.test.ts: the real ssh code path (fake
 * `ssh`), a real Melon Server on the "remote" side with a fake `cloudflared`, and a local stand-in for Cloudflare's edge.
 *
 * What a view sees is what this Core publishes: `ctx.streamOut` (terminal bytes) and the bus (events). The test types
 * through the router exactly like the terminal view does (`routeStreamData`) and reads what comes back.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import type { StreamFrame } from "@melon/rpc-protocol";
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

let work: string, remoteHome: string, runtimes: string, cfDir: string;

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

/** Cloudflare's edge, played locally: one TCP proxy per tunnel host name, in front of the server's CURRENT port. */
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
      let port: number;
      try {
        port = remoteInstance().port;
      } catch {
        return c.destroy();
      }
      const up = net.connect({ host: "127.0.0.1", port });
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
  work = await mkdtemp(join(tmpdir(), "melon-streams-"));
  remoteHome = join(work, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  runtimes = join(work, "runtimes");
  cfDir = join(work, "cf");
  mkdirSync(cfDir, { recursive: true });
  buildArtifact();
  process.env.MELON_SSH_BIN = join(here, "fixtures", "fake-ssh.mjs");
  process.env.FAKE_REMOTE_HOME = remoteHome;
  process.env.FAKE_SSH_LOG = join(work, "ssh.log");
  process.env.FAKE_SSH_PIDS = join(work, "ssh.pids");
  process.env.MELON_CLOUDFLARED = fakeCloudflared();
  process.env.MELON_TUNNEL_REPAIR_GRACE_MS = "0";
  process.env.MELON_TUNNEL_HEALTH_MS = "0";
  // The remote server runs the scripted mock agent (fake ssh passes the environment through).
  process.env.MELON_ENABLE_MOCK_AGENT = "1";
  // Plain shells on the remote side (no tmux), so a server restart really ends the shell.
  process.env.MELON_REMOTE_PERSIST = "0";
});

after(() => {
  try {
    process.kill(remoteInstance().pid, "SIGTERM");
  } catch {
    /* none */
  }
  for (const k of ["MELON_CLOUDFLARED", "MELON_TUNNEL_REPAIR_GRACE_MS", "MELON_TUNNEL_HEALTH_MS", "MELON_ENABLE_MOCK_AGENT", "MELON_REMOTE_PERSIST"])
    delete process.env[k];
});

test("a remote terminal and agent session keep working across failover, failback and a server restart", { timeout: 240_000 }, async () => {
  const edge = new FakeEdge();
  const hostOf = (url: string): string | null => /^wss:\/\/(fake-tunnel-\d+)\.trycloudflare\.com/.exec(url)?.[1] ?? null;
  const ports = new Map<string, number>();
  const home = await mkdtemp(join(tmpdir(), "melon-local-streams-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const ctx = createContext(config, bus, new SpaceStore(config));
  await ctx.store.init();

  // What the views see.
  const out = new Map<string, string>();
  const closed = new Set<string>();
  ctx.streamOut = (f: StreamFrame) => {
    if (f.t === "stream.data") out.set(f.streamId, (out.get(f.streamId) ?? "") + f.data);
    if (f.t === "stream.close") closed.add(f.streamId);
  };
  const events: { event: string; payload: any }[] = [];
  bus.subscribe((event, payload) => events.push({ event, payload }));

  const sup = new EnvironmentSupervisor(ctx, {
    artifactDirs: [runtimes],
    watchNetwork: false,
    bootstrapService: false,
    bootstrapTunnel: true,
    dialUrl: (url) => {
      const h = hostOf(url);
      if (!h) return url;
      const p = ports.get(h);
      if (!p) void edge.ensure(h).then((port) => ports.set(h, port));
      return `ws://127.0.0.1:${p ?? 9}`;
    },
    timings: { probeTimeoutMs: 1500, failbackMs: 300, failbackMaxMs: 2000, backoffBaseMs: 200, backoffMaxMs: 1000, tunnelRepairMs: 0 },
  });
  const router = new Router(buildModules(ctx, { runtime: null, client: sup }));
  router.interceptor = sup;
  await router.init();

  const s = await sup.addSsh("fakehost");
  const env = s.environmentId;
  const summary = () => sup.list().find((x) => x.environmentId === env)!;
  const tunnelHost = () => hostOf(summary().routes.find((r) => r.kind === "tunnel")?.url ?? "");

  /** Type a command into terminal `id` and wait for its marker in the output. */
  let n = 0;
  const roundTrip = async (id: string, what: string): Promise<void> => {
    const tag = `mark${++n}`;
    // The marker is computed by the shell, so finding it proves the shell ran the line (not just echoed it).
    router.routeStreamData(id, `echo ${tag}-$((40+2))\n`);
    await until(() => (out.get(id) ?? "").includes(`${tag}-42`), 15_000, `terminal output ${what}`);
  };
  /** Start a mock agent session and wait for its last event to reach this Core's bus. */
  const agentTurn = async (spaceId: string, what: string): Promise<string> => {
    const run = (await router.dispatch("agents.start", { spaceId, model: "mock", request: { cwd: ".", prompt: what } } as never)) as { id: string };
    await until(
      () => events.some((e) => e.event === "agent.event" && e.payload.runId === run.id && e.payload.event?.t === "status" && e.payload.event.state === "done"),
      15_000,
      `agent events ${what}`,
    );
    return run.id;
  };

  try {
    await until(() => summary().activeRoute === "tunnel", 30_000, "the link to move to the tunnel after setup");
    mkdirSync(join(remoteHome, "proj"), { recursive: true });
    const sp = (await router.dispatch("spaces.create", { name: "Remote", folder: { path: join(remoteHome, "proj"), ssh: "fakehost" } })) as { id: string };

    const term = (await router.dispatch("pty.create", { spaceId: sp.id, cols: 80, rows: 24, sid: "term-a" } as never)) as { id: string };
    await roundTrip(term.id, "on the tunnel");
    const firstRun = await agentTurn(sp.id, "on the tunnel");

    // 0. A view of the conversation (agents.subscribe with its subscriber id) gets the next turn's thread events live.
    await router.dispatch("agents.subscribe", { threadId: firstRun, subscriberId: "view-1" } as never);
    // Like the real view: told to resync (a new session to the server), it subscribes again.
    let resyncs = 0;
    bus.subscribe((event, payload: any) => {
      if (event === "agent.resync" && payload?.threadId === firstRun) {
        resyncs++;
        void router.dispatch("agents.subscribe", { threadId: firstRun, subscriberId: "view-1" } as never).catch(() => undefined);
      }
    });
    const followUp = async (what: string): Promise<void> => {
      const mark = events.length;
      await router.dispatch("agents.dispatch", { threadId: firstRun, text: what, mode: "auto", subscriberId: "view-1", commandId: `cmd-${what.replace(/\W+/g, "-")}` } as never);
      await until(
        () => events.slice(mark).some((e) => e.event === "agent.thread" && e.payload.threadId === firstRun && /turn\.(completed|finished|settled)|turn\.upserted/.test(e.payload.event?.type ?? "") && ["completed", "interrupted", "failed"].includes(e.payload.event?.turn?.status)),
        15_000,
        `live thread events ${what} (resyncs so far: ${resyncs})`,
      );
    };
    await followUp("a follow-up on the tunnel");

    // 1. The tunnel breaks: failover to SSH. The same server keeps the same shell.
    const first = tunnelHost()!;
    edge.kill(first);
    await until(() => summary().activeRoute === "ssh" && summary().state === "connected", 30_000, "SSH fallback");
    await roundTrip(term.id, "over the SSH fallback");
    await agentTurn(sp.id, "over the SSH fallback");
    await followUp("a follow-up over the SSH fallback");

    // 2. Back to the (repaired) tunnel: failback swaps the session under the open terminal.
    await until(() => summary().activeRoute === "tunnel" && tunnelHost() !== first, 45_000, "back on the new tunnel");
    await roundTrip(term.id, "after the failback");
    await agentTurn(sp.id, "after the failback");
    await followUp("a follow-up after the failback");

    // 3. The server restarts (an update): its shells end with it. The terminal must not be left silently dead: it is
    //    revived in place (same id for the view, a fresh shell on the server), and typing works again.
    const before = remoteInstance().pid;
    process.kill(before, "SIGTERM");
    await until(() => {
      try {
        return remoteInstance().pid !== before && summary().state === "connected";
      } catch {
        return false;
      }
    }, 60_000, "the server to come back");
    await roundTrip(term.id, "after the server restarted");
    assert.ok(!closed.has(term.id), "the view's terminal stream stays open across the restart");
    assert.ok(
      events.some((e) => e.event === "pty.status" && e.payload.id === term.id && e.payload.state === "reconnecting"),
      "the view was told the terminal is reconnecting",
    );
    const lastRun = await agentTurn(sp.id, "after the server restarted");
    await followUp("a follow-up after the server restarted");

    // 4. A view asks for a remote run's log before this Core has heard of the run (it just started and its server is
    //    still connecting): the log comes from the server, not from this Core's empty one.
    (sup as unknown as { runOwner: Map<string, string> }).runOwner.clear();
    const log = (await router.dispatch("agents.events", { runId: lastRun, afterSeq: 0 } as never)) as { headSeq: number; events: unknown[] };
    assert.ok(log.headSeq > 0 && log.events.length > 0, "the run's log came from its server");
  } finally {
    edge.close();
    await sup.dispose();
    await router.dispose();
    ctx.getDb()?.close();
  }
});
