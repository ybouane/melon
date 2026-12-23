/**
 * Cloudflare Quick Tunnel transport (docs/MELON-REMOTE.md, "Transports"): `cloudflared tunnel --url http://127.0.0.1:PORT`
 * in accountless mode gives this server a public `https://<random>.trycloudflare.com` address with no Cloudflare account,
 * domain, token or paid plan, for Melon or for the user. The tunnel only carries the WebSocket; it is never trusted
 * (sessions are Noise-encrypted end to end), and the origin stays bound to loopback.
 *
 * Quick Tunnels are a development/testing service with no uptime guarantee, a random host name per start, and limits
 * (no SSE; ~200 concurrent requests), so this manager treats them as replaceable: it supervises the child, re-creates the
 * tunnel after a failure with bounded exponential backoff and jitter, health-checks the public URL, and reports every new
 * host name (bumping the persisted endpoint generation) so discovery can publish it. LAN and SSH remain as fallbacks.
 *
 * `cloudflared` comes from (in order): `MELON_CLOUDFLARED`, the copy a desktop app ships beside its Core (`<core>/bin`,
 * tooling/fetch-cloudflared.mjs), a previously installed verified copy under `<home>/bin`, `cloudflared` on PATH, or a
 * pinned release downloaded from Cloudflare's GitHub releases and checked against the SHA-256 digests below (plus
 * Cloudflare's Developer ID signature on macOS) before it is ever executed. A computer that can't reach github.com
 * couldn't publish a tunnel at all without the shipped copy.
 */
import { EventEmitter } from "node:events";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { logDebug, logWarn } from "../log.js";
import { probeHello } from "./connection.js";

const reaped = new Set<string>();
/**
 * Quick tunnels a Core of this same home left running when it died without stopping them (killed, crashed): their
 * parent is gone (ppid 1), they serve a port nobody listens on any more, and they used to pile up for good. Stopped
 * once per process, before this Core starts its own. Only `cloudflared` processes started with this home's config.
 */
export function reapOrphanTunnels(cfg: string): number[] {
  if (reaped.has(cfg) || process.platform === "win32") return [];
  reaped.add(cfg);
  const r = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0 || !r.stdout) return [];
  const killed: number[] = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || m[2] !== "1" || !/cloudflared/.test(m[3]!) || !m[3]!.includes(`--config ${cfg} `)) continue;
    const pid = Number(m[1]);
    try {
      process.kill(pid, "SIGTERM");
      killed.push(pid);
    } catch {
      /* already gone, or not ours */
    }
  }
  if (killed.length) logWarn("tunnel", `stopped ${killed.length} quick tunnel${killed.length === 1 ? "" : "s"} an earlier run left behind`);
  return killed;
}

/** Pinned cloudflared release (published 2026-10-27). Digests are GitHub's per-asset SHA-256 (they match the files
 *  served; for macOS they cover the signed archive, so they differ from the pre-signing hashes in the release notes). */
export const CLOUDFLARED_VERSION = "2026.10.5";
const ASSETS: Record<string, { name: string; sha256: string; tgz?: boolean }> = {
  "linux-x64": { name: "cloudflared-linux-amd64", sha256: "e1bc0cf084fd9e590554fe769a86b1db46701c3f847a43d902f7b974a4e16298" },
  "linux-arm64": { name: "cloudflared-linux-arm64", sha256: "72e0d05a67e09da87cf495e409a28c3cc5994dd23fc66a982eebea6a55923b7d" },
  "darwin-x64": { name: "cloudflared-darwin-amd64.tgz", sha256: "6699392fed92367808c248c2d90bed66e49bbf66e1b4ee3e4141230f3f7391b3", tgz: true },
  "darwin-arm64": { name: "cloudflared-darwin-arm64.tgz", sha256: "184c7d4f5f977348243a6d7ca8f6cf6073b9b2746cfe8c1fe15aa59e9a522bf0", tgz: true },
  "win32-x64": { name: "cloudflared-windows-amd64.exe", sha256: "db4e4c413612a0916f3e1679d3caaf376f94911952d163028fb726fb2e0516a9" },
};
const CLOUDFLARE_TEAM_ID = "68WVV388M8";
const URL_RE = /https:\/\/([a-z0-9-]+)\.trycloudflare\.com/;

export class CloudflaredUnavailableError extends Error {}

const binName = () => (platform() === "win32" ? "cloudflared.exe" : "cloudflared");

function onPath(): string | null {
  const r = spawnSync(platform() === "win32" ? "where" : "which", ["cloudflared"], { encoding: "utf8" });
  const p = r.status === 0 ? r.stdout.split(/\r?\n/)[0]?.trim() : "";
  return p || null;
}

/** The copy shipped with a desktop app: `bin/` beside the packaged Core's `app/` (this file is app/dist/remote/). */
function shipped(): string | null {
  try {
    const p = fileURLToPath(new URL(`../../../bin/${binName()}`, import.meta.url));
    return existsSync(p) ? p : null;
  } catch {
    return null; // a single-binary build has no files beside it
  }
}

/** Find (or install) a cloudflared binary. `allowDownload` false = never touch the network. */
export async function ensureCloudflared(home: string, allowDownload = true): Promise<string> {
  if (process.env.MELON_CLOUDFLARED) return process.env.MELON_CLOUDFLARED;
  const bundled = shipped();
  if (bundled) return bundled;
  const dir = join(home, "bin");
  const local = join(dir, binName());
  const marker = join(dir, "cloudflared.verified");
  if (existsSync(local) && existsSync(marker) && readFileSync(marker, "utf8").trim() === CLOUDFLARED_VERSION) return local;
  const sys = onPath();
  if (sys) return sys;
  if (!allowDownload) throw new CloudflaredUnavailableError("cloudflared is not installed");
  await downloadCloudflared(`${platform()}-${arch()}`, dir);
  writeFileSync(marker, CLOUDFLARED_VERSION);
  return local;
}

/** Download the pinned release for `target` (`<platform>-<arch>`) into `dir`, verified; returns the binary's path. */
export async function downloadCloudflared(target: string, dir: string, keep?: string): Promise<string> {
  const os = target.split("-")[0]!;
  // Cloudflare ships no Windows ARM64 build; the x64 one runs under Windows' own emulation there.
  const asset = ASSETS[target] ?? (os === "win32" ? ASSETS["win32-x64"] : undefined);
  if (!asset) throw new CloudflaredUnavailableError(`no cloudflared build for ${target}; install it from https://github.com/cloudflare/cloudflared/releases`);
  const url = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${asset.name}`;
  const hashOf = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
  // A build keeps the release file between runs and checks it against the pinned digest every time it is used.
  const cached = keep && existsSync(keep) ? readFileSync(keep) : null;
  let body = cached && hashOf(cached) === asset.sha256 ? cached : null;
  if (!body) {
    logDebug("tunnel", `downloading cloudflared ${CLOUDFLARED_VERSION}`);
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180_000) }).catch((e: Error) => {
      const cause = (e.cause as { code?: string } | undefined)?.code ?? e.message;
      throw new CloudflaredUnavailableError(`couldn't download cloudflared from github.com (${cause}); check the internet connection or install cloudflared`);
    });
    if (!res.ok) throw new CloudflaredUnavailableError(`couldn't download cloudflared (HTTP ${res.status})`);
    body = Buffer.from(await res.arrayBuffer());
    const digest = hashOf(body);
    if (digest !== asset.sha256) throw new CloudflaredUnavailableError(`cloudflared download failed verification (sha256 ${digest})`);
    if (keep) {
      mkdirSync(dirname(keep), { recursive: true });
      writeFileSync(keep, body);
    }
  }
  const name = os === "win32" ? "cloudflared.exe" : "cloudflared";
  const local = join(dir, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stage = join(dir, `.cloudflared-${process.pid}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  const staged = join(stage, name);
  if (asset.tgz) {
    writeFileSync(join(stage, "a.tgz"), body);
    const t = spawnSync("tar", ["-xzf", join(stage, "a.tgz"), "-C", stage]);
    if (t.status !== 0) throw new CloudflaredUnavailableError("couldn't unpack cloudflared");
    if (platform() === "darwin") {
      const cs = spawnSync("codesign", ["-dv", "--verbose=2", staged], { encoding: "utf8" });
      if (!`${cs.stderr}`.includes(`TeamIdentifier=${CLOUDFLARE_TEAM_ID}`)) throw new CloudflaredUnavailableError("cloudflared isn't signed by Cloudflare");
    }
  } else writeFileSync(staged, body);
  chmodSync(staged, 0o755);
  renameSync(staged, local);
  rmSync(stage, { recursive: true, force: true });
  return local;
}

export type TunnelState = "stopped" | "starting" | "running" | "restarting" | "error";

export interface TunnelStatus {
  state: TunnelState;
  url?: string;
  since?: number;
  restarts: number;
  error?: string;
}

/** Does a TCP connection to Cloudflare's tunnel edge open at this address? */
const edgeAnswers = (host: string): Promise<boolean> =>
  new Promise((res) => {
    const s = connect({ host, port: 7844 });
    const done = (ok: boolean) => {
      s.destroy();
      res(ok);
    };
    s.setTimeout(4000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });

/**
 * cloudflared dials its edge over IPv4 unless told otherwise, so on a network where only IPv6 reaches the internet it
 * asks for a tunnel, gets a name and then never connects. Say IPv6 when IPv4 doesn't get through and IPv6 does.
 */
export async function edgeIpArgs(
  addresses: () => Promise<{ address: string; family: number }[]> = () => lookup("region1.v2.argotunnel.com", { all: true }),
  answers: (host: string) => Promise<boolean> = edgeAnswers,
): Promise<string[]> {
  const found = await addresses().catch(() => []);
  const reaches = (family: number) => {
    const a = found.find((x) => x.family === family);
    return a ? answers(a.address) : Promise.resolve(false);
  };
  const [v4, v6] = await Promise.all([reaches(4), reaches(6)]);
  return !v4 && v6 ? ["--edge-ip-version", "6"] : [];
}

/**
 * Events: `url` (string — a new public base URL, `https://…`), `status` (TunnelStatus).
 */
export class QuickTunnel extends EventEmitter {
  private child: ChildProcess | null = null;
  private stopped = true;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  private health: NodeJS.Timeout | null = null;
  private healthFailures = 0;
  status: TunnelStatus = { state: "stopped", restarts: 0 };

  constructor(
    private readonly o: {
      home: string;
      port: () => number;
      /** This server's id: the health check confirms the public URL still reaches THIS server. */
      serverId?: string;
      /** Max backoff (default 5 min). */
      maxBackoffMs?: number;
      /** Health-check interval (default 60 s; 0 = off). */
      healthMs?: number;
      binary?: () => Promise<string>;
      /** Extra arguments that get cloudflared to its edge from this network. */
      edge?: () => Promise<string[]>;
    },
  ) {
    super();
  }

  get url(): string | undefined {
    return this.status.state === "running" ? this.status.url : undefined;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.spawnOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.health) clearInterval(this.health);
    this.timer = this.health = null;
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) {
      c.kill("SIGTERM");
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          c.kill("SIGKILL");
          r();
        }, 3000);
        c.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    this.set({ state: "stopped", restarts: this.status.restarts });
  }

  /** Throw the current tunnel away and make a new one (e.g. the public URL stopped answering). */
  restart(reason: string): void {
    if (this.stopped) return;
    logWarn("tunnel", `restarting quick tunnel: ${reason}`);
    this.child?.kill("SIGTERM");
  }

  /** Waiting out a backoff after a failure: try again now (a client asked for the tunnel, so it's needed). */
  retryNow(): boolean {
    if (this.stopped || !this.timer || this.child) return false;
    clearTimeout(this.timer);
    this.timer = null;
    void this.spawnOnce();
    return true;
  }

  /** Does the public URL reach this server right now? (One probe, the same one the health check makes.) */
  async reachable(timeoutMs = 10_000): Promise<boolean> {
    const url = this.url;
    if (!url) return false;
    try {
      await probeHello(wsBase(url), this.o.serverId ?? "", timeoutMs).catch((e) => {
        if (this.o.serverId || (e as { code?: string }).code !== "environment_mismatch") throw e;
      });
      return true;
    } catch {
      return false;
    }
  }

  private set(s: TunnelStatus): void {
    this.status = s;
    this.emit("status", s);
  }

  private async spawnOnce(): Promise<void> {
    if (this.stopped) return;
    let bin: string;
    try {
      bin = await (this.o.binary ?? (() => ensureCloudflared(this.o.home)))();
    } catch (e) {
      // Without it there is no address outside this network: never a silent failure.
      if (this.status.error !== (e as Error).message) logWarn("tunnel", (e as Error).message);
      this.set({ ...this.status, state: "error", error: (e as Error).message });
      return this.retry(true);
    }
    if (this.stopped) return;
    // An empty config: a user's ~/.cloudflared/config.yml (named tunnels) must not change what a quick tunnel does.
    const cfgDir = join(this.o.home, "environment");
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const cfg = join(cfgDir, "cloudflared-quick.yml");
    if (!existsSync(cfg)) writeFileSync(cfg, "{}\n", { mode: 0o600 });
    reapOrphanTunnels(cfg);
    const edge = await (this.o.edge ?? edgeIpArgs)();
    // Stopped, or another start got here first, while the edge was being tried.
    if (this.stopped || this.child) return;
    const port = this.o.port();
    this.set({ state: this.attempt ? "restarting" : "starting", restarts: this.status.restarts });
    const child = spawn(bin, ["tunnel", "--no-autoupdate", "--config", cfg, ...edge, "--url", `http://127.0.0.1:${port}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    let url: string | undefined;
    let rateLimited = false;
    let tail = "";
    const onData = (b: Buffer) => {
      const s = b.toString();
      tail = (tail + s).slice(-2000);
      if (/429 Too Many Requests|rate.?limit/i.test(s)) rateLimited = true;
      const m = URL_RE.exec(s);
      if (m && !url) url = m[0];
      if (url && /Registered tunnel connection/i.test(s) && this.status.state !== "running") {
        this.attempt = 0;
        this.healthFailures = 0;
        this.set({ state: "running", url, since: Date.now(), restarts: this.status.restarts });
        this.emit("url", url);
        this.watchHealth(url);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    // Still not registered after a while (cloudflared keeps retrying forever when its edge port is blocked): say why.
    const slow = setTimeout(() => {
      if (this.child !== child || this.status.state === "running" || this.status.error) return;
      const lines = tail.split("\n").filter((l) => /ERR|error|fail|timeout/i.test(l));
      const last = lines[lines.length - 1] ?? "";
      const why = /7844|dial|i\/o timeout|no such host|network is unreachable|connection refused|TLS/i.test(last) || !last
        ? "can't reach Cloudflare (its port 7844 may be blocked by a firewall or the network is offline)"
        : last.replace(/^\S+\s+(ERR|INF)\s+/, "").slice(0, 140);
      this.set({ ...this.status, error: why });
    }, 25_000);
    slow.unref?.();
    child.once("exit", () => clearTimeout(slow));
    let gone = false;
    child.on("error", (e) => {
      this.set({ ...this.status, state: "error", error: `can't run cloudflared: ${e.message}` });
      // It never started (ENOENT, EACCES…): Node may not send `exit`, so retry from here.
      if (child.pid === undefined) onGone(null);
    });
    const onGone = (code: number | null) => {
      if (gone) return;
      gone = true;
      if (this.child !== child) return; // a stale child after stop()/restart
      this.child = null;
      if (this.health) clearInterval(this.health);
      this.health = null;
      if (this.stopped) return;
      const why = rateLimited ? "Cloudflare is rate-limiting new quick tunnels" : `cloudflared exited (${code ?? "signal"})`;
      this.set({ state: "error", restarts: this.status.restarts + 1, error: why });
      if (!url) logWarn("tunnel", `quick tunnel failed before it was ready: ${tail.split("\n").filter((l) => /ERR|error/i.test(l)).slice(-2).join(" | ") || why}`);
      this.retry(rateLimited);
    };
    child.on("exit", (code) => onGone(code));
  }

  private retry(slow: boolean): void {
    if (this.stopped) return;
    this.attempt++;
    const base = Math.min(this.o.maxBackoffMs ?? 300_000, 1000 * 2 ** Math.min(this.attempt, 9) * (slow ? 4 : 1));
    const delay = Math.round(base / 2 + randomInt(Math.max(1, Math.round(base / 2))));
    this.timer = setTimeout(() => void this.spawnOnce(), delay);
    this.timer.unref?.();
  }

  /** The public URL must keep answering as Melon; three misses in a row → a new tunnel. */
  private watchHealth(url: string): void {
    const every = this.o.healthMs ?? 60_000;
    if (!every) return;
    if (this.health) clearInterval(this.health);
    this.health = setInterval(async () => {
      try {
        // Same DNS handling as clients (a fresh tunnel name can be negatively cached by the system resolver).
        await probeHello(wsBase(url), this.o.serverId ?? "", 15_000).catch((e) => {
          if (this.o.serverId || (e as { code?: string }).code !== "environment_mismatch") throw e;
        });
        this.healthFailures = 0;
      } catch {
        if (++this.healthFailures >= 3) this.restart("public URL stopped answering");
      }
    }, every);
    this.health.unref?.();
  }
}

/** `https://x.trycloudflare.com` → `wss://x.trycloudflare.com` (what clients put in the endpoint list). */
export const wsBase = (httpsUrl: string): string => httpsUrl.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
