/**
 * SSH bootstrap + tunneling, using the system OpenSSH client only (so ~/.ssh/config, agents, keys, ProxyJump,
 * custom ports and known_hosts all behave exactly as they do in the user's terminal). SSH grants NETWORK access
 * to the host; it never grants Melon RPC access — after the tunnel is up, the client still authenticates to the
 * Core as a paired device.
 *
 * Flow: resolve host → detect OS/arch → find a compatible running Core (or installed service) → otherwise install a
 * versioned, integrity-verified runtime under a lock → start/reuse the Core on a loopback port → discover the port →
 * `ssh -N -L 127.0.0.1:LOCAL:127.0.0.1:REMOTE` → the caller connects to http://127.0.0.1:LOCAL.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, connect as netConnect } from "node:net";
import { join } from "node:path";
import { REMOTE_MIN_PROTOCOL_VERSION, REMOTE_PROTOCOL_VERSION, RpcError } from "@melon/rpc-protocol";
import { compareVersions } from "./updater.js";
import { sha256hex } from "./crypto.js";
import type { InstanceInfo } from "./instance.js";
import { sshAuthArgs, sshEnv, passwordWouldHelp, withSshPassword } from "./sshAuth.js";

export interface SshExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SshOptions {
  /** Explicit, user-confirmed consent to trust a host key seen for the first time (never overrides a CHANGED key). */
  acceptNewHostKey?: boolean;
  connectTimeoutSec?: number;
  /** When a password would get in, ask the person for it (in the app) and retry. Off for the setup checks, which
   *  show the refusal in place instead. */
  promptPassword?: boolean;
}

/** Reject ssh destinations that could be parsed as options (`-oProxyCommand=…`) or smuggle shell/metacharacters. */
const SSH_HOST_RE = /^(?:ssh:\/\/)?[A-Za-z0-9_[][A-Za-z0-9_.@:%+[\]-]{0,254}$/;   // `ssh://user@host:port` carries a port
export const isSafeSshHost = (host: unknown): host is string => typeof host === "string" && SSH_HOST_RE.test(host);
export function assertSshHost(host: unknown): asserts host is string {
  if (!isSafeSshHost(host)) throw new RpcError("invalid_params", "invalid ssh host");
}

export const sshBin = (): string => process.env.MELON_SSH_BIN || "ssh";
const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** The options every non-interactive ssh call uses. Without a password for `host`, BatchMode=yes: a hung prompt would
 *  freeze the connection supervisor. With one, prompts go to the askpass helper (sshAuth.ts), never to a TTY. */
export function baseArgs(o: SshOptions = {}, host?: string): string[] {
  const a = [
    ...(host ? sshAuthArgs(host) : ["-o", "BatchMode=yes"]),
    "-o",
    `ConnectTimeout=${o.connectTimeoutSec ?? 12}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ControlMaster=no", // our own multiplexing is the Core RPC link, not an ssh control socket
  ];
  if (o.acceptNewHostKey) a.push("-o", "StrictHostKeyChecking=accept-new");
  return a;
}

/** Translate ssh's stderr into a typed, actionable error. */
export function classifySshError(stderr: string, host: string): RpcError {
  const e = stderr.trim().split("\n").filter(Boolean).slice(-3).join(" ");
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr))
    return new RpcError(
      "permission_denied",
      `The host key for ${host} has CHANGED. Refusing to connect (possible man-in-the-middle). Fix ~/.ssh/known_hosts if the change is expected.`,
      { kind: "host-key-changed" },
    );
  if (/Host key verification failed|No .* host key is known/i.test(stderr))
    return new RpcError(
      "permission_denied",
      `${host} is not in known_hosts. Verify its fingerprint, then trust it explicitly.`,
      { kind: "host-key-unknown" },
    );
  if (/Permission denied/i.test(stderr))
    return new RpcError("unauthenticated", `SSH authentication to ${host} failed (check your key / ssh-agent): ${e}`, {
      kind: "ssh-auth",
      passwordAllowed: passwordWouldHelp(stderr),
      stderr: e,
    });
  if (/timed out|No route to host|Connection refused|Could not resolve/i.test(stderr))
    return new RpcError("unavailable", `Cannot reach ${host}: ${e}`, { kind: "ssh-network" });
  return new RpcError("unavailable", e || "ssh failed", { kind: "ssh" });
}

type ExecOptions = SshOptions & { input?: string | Buffer; timeoutMs?: number; stdin?: NodeJS.ReadableStream };

export function sshExec(host: string, command: string, o: ExecOptions = {}): Promise<SshExecResult> {
  // A streamed stdin can't be replayed, so an upload never retries after a password prompt.
  if (!o.promptPassword || o.stdin) return sshExecOnce(host, command, o);
  return withSshPassword(
    host,
    () => sshExecOnce(host, command, o),
    (r) => (r.code === 255 ? r.stderr : null),
  );
}

function sshExecOnce(host: string, command: string, o: ExecOptions): Promise<SshExecResult> {
  return new Promise((resolve, reject) => {
    if (!isSafeSshHost(host)) return reject(new RpcError("invalid_params", "invalid ssh host"));
    const p = spawn(sshBin(), [...baseArgs(o, host), host, command], { stdio: ["pipe", "pipe", "pipe"], env: sshEnv(host) });
    let stdout = "";
    let stderr = "";
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new RpcError("deadline_exceeded", `ssh ${host}: command timed out`));
    }, o.timeoutMs ?? 60_000);
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(new RpcError("unavailable", `cannot run ssh: ${e.message}`));
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (o.stdin) o.stdin.pipe(p.stdin);
    else p.stdin.end(o.input);
  });
}

/** `ssh -G`: the fully-resolved config (HostName, Port, User, ProxyJump, IdentityFile…). */
export async function sshResolve(host: string): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    if (!isSafeSshHost(host)) return resolve({});
    const p = spawn(sshBin(), ["-G", host], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => resolve({}));
    p.on("close", () => {
      const cfg: Record<string, string> = {};
      for (const l of out.split("\n")) {
        const i = l.indexOf(" ");
        if (i > 0) cfg[l.slice(0, i)] = l.slice(i + 1);
      }
      resolve(cfg);
    });
  });
}

export interface RemotePlatform {
  os: "linux" | "darwin" | "windows";
  arch: "x64" | "arm64";
  home: string;
  sep: "/" | "\\";
}

/** Detect the remote OS/arch/home with POSIX `uname`, falling back to cmd.exe for Windows OpenSSH. */
export async function detectPlatform(host: string, o: SshOptions = {}): Promise<RemotePlatform> {
  const u = await sshExec(host, 'uname -sm && printf "%s\\n" "$HOME"', { ...o, timeoutMs: 30_000 });
  if (u.code === 0) {
    const [sm = "", home = ""] = u.stdout.trim().split("\n");
    const [sys = "", m = ""] = sm.split(/\s+/);
    const os = sys === "Linux" ? "linux" : sys === "Darwin" ? "darwin" : null;
    const arch = /^(x86_64|amd64)$/.test(m) ? "x64" : /^(arm64|aarch64)$/.test(m) ? "arm64" : null;
    if (!os || !arch) throw new RpcError("unavailable", `unsupported remote platform: ${sm}`);
    return { os, arch, home, sep: "/" };
  }
  if (/Permission denied|REMOTE HOST|Host key|timed out|refused|resolve/i.test(u.stderr))
    throw classifySshError(u.stderr, host);
  const w = await sshExec(host, "cmd /c echo %OS% %PROCESSOR_ARCHITECTURE% %USERPROFILE%", { ...o, timeoutMs: 30_000 });
  const m = /^Windows_NT\s+(\S+)\s+(.+)$/.exec(w.stdout.trim());
  if (w.code === 0 && m)
    return { os: "windows", arch: /ARM64/i.test(m[1]!) ? "arm64" : "x64", home: m[2]!.trim(), sep: "\\" };
  throw classifySshError(u.stderr || w.stderr, host);
}

// ── runtime artifacts (built by tooling/package-core.mjs on a matching platform) ─────────────────────────
export interface RuntimeArtifact {
  /** A local file to upload. Empty when the host downloads `url` itself. */
  path: string;
  sha256: string;
  version: string;
  os: string;
  arch: string;
  /** A released artifact's download URL (updates.melon.surf): the host fetches it directly. */
  url?: string;
}

/** The newest local artifact for a platform, or (with `version`) exactly that version. */
export function findArtifact(
  p: Pick<RemotePlatform, "os" | "arch">,
  dirs: string[],
  version?: string,
): RuntimeArtifact | null {
  for (const d of dirs) {
    if (!d || !existsSync(d)) continue;
    const idx = join(d, "index.json");
    if (!existsSync(idx)) continue;
    try {
      const list = JSON.parse(readFileSync(idx, "utf8")) as RuntimeArtifact[];
      const hit = list
        .filter((a) => a.os === p.os && a.arch === p.arch && (!version || a.version === version))
        .sort((a, b) => compareVersions(b.version, a.version))[0];
      if (hit && existsSync(join(d, hit.path))) return { ...hit, path: join(d, hit.path) };
    } catch {
      /* ignore a corrupt index */
    }
  }
  return null;
}

export interface RemoteStatus {
  installed: boolean;
  version?: string;
  running: boolean;
  instance?: InstanceInfo & { protocol?: { version: number; min: number } };
  service?: { manager: string; installed: boolean; running: boolean };
  /** Agent turns in flight in the running Core (an update waits for zero before restarting it). */
  busy?: number;
}

/** Where things live on the remote (unix). Data is OUTSIDE versioned installs so upgrades never touch it. */
export const remotePaths = (
  home: string,
): { root: string; versions: string; current: string; data: string; lock: string; bin: string } => ({
  root: `${home}/.melon-service`,
  versions: `${home}/.melon-service/versions`,
  current: `${home}/.melon-service/current`,
  data: `${home}/.melon-service/data`,
  lock: `${home}/.melon-service/.install.lock`,
  bin: `${home}/.melon-service/current/bin/melon-service`,
});

export async function remoteStatus(host: string, plat: RemotePlatform, o: SshOptions = {}): Promise<RemoteStatus> {
  const p = remotePaths(plat.home);
  const r = await sshExec(
    host,
    `[ -x ${q(p.bin)} ] && ${q(p.bin)} status --json --home ${q(p.data)} 2>/dev/null || echo '{"installed":false}'`,
    { ...o, timeoutMs: 30_000 },
  );
  if (r.code !== 0) throw classifySshError(r.stderr, host);
  try {
    const line =
      r.stdout
        .trim()
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .pop() ?? '{"installed":false}';
    return JSON.parse(line) as RemoteStatus;
  } catch {
    return { installed: false, running: false };
  }
}

export const isCompatible = (s: RemoteStatus): boolean => {
  const pr = s.instance?.protocol;
  return !!s.installed && (!pr || (pr.min <= REMOTE_PROTOCOL_VERSION && pr.version >= REMOTE_MIN_PROTOCOL_VERSION));
};

/** Install a versioned runtime under a lock, verify its integrity, and flip `current` atomically. Data untouched. */
export async function installRuntime(
  host: string,
  plat: RemotePlatform,
  art: RuntimeArtifact,
  o: SshOptions & { onProgress?: (m: string) => void } = {},
): Promise<void> {
  if (plat.os === "windows")
    throw new RpcError(
      "unavailable",
      "automatic install over SSH is supported on Linux/macOS hosts; on Windows install melon-service from the release installer, then add the host again",
    );
  const p = remotePaths(plat.home);
  const dir = `${p.versions}/${art.version}-${art.sha256.slice(0, 12)}`;
  const log = o.onProgress ?? (() => {});
  if (!art.url) {
    const got = sha256hex(readFileSync(art.path));
    if (got !== art.sha256)
      throw new RpcError("internal", "local runtime artifact failed its integrity check; rebuild it");
  }
  log("acquiring install lock");
  // `mkdir` is atomic: exactly one installer wins. A lock older than 15 minutes belongs to a dead installer.
  const lock = await sshExec(
    host,
    `mkdir -p ${q(p.root)} && { mkdir ${q(p.lock)} 2>/dev/null || { [ -n "$(find ${q(p.lock)} -maxdepth 0 -mmin +15 2>/dev/null)" ] && rm -rf ${q(p.lock)} && mkdir ${q(p.lock)}; }; } && echo LOCKED || echo BUSY`,
    { ...o, timeoutMs: 30_000 },
  );
  if (!lock.stdout.includes("LOCKED"))
    throw new RpcError("conflict", "another Melon install is in progress on that host; retry shortly");
  try {
    const tmp = `${p.root}/.upload-${Date.now()}.tgz`;
    if (art.url) {
      // The host downloads the release itself (as T3 Code's runner does): no upload through this machine's uplink.
      log(`host downloading ${art.url}`);
      const dl = await sshExec(
        host,
        `if command -v curl >/dev/null 2>&1; then curl -fsSL --connect-timeout 30 --max-time 900 -o ${q(tmp)} ${q(art.url)}; elif command -v wget >/dev/null 2>&1; then wget -q --timeout=30 --tries=2 -O ${q(tmp)} ${q(art.url)}; else echo NO-FETCHER >&2; exit 3; fi`,
        { ...o, timeoutMs: 16 * 60_000 },
      );
      if (dl.code !== 0) {
        await sshExec(host, `rm -f ${q(tmp)}`, o).catch(() => {});
        throw new RpcError(
          "unavailable",
          /NO-FETCHER/.test(dl.stderr) ? "the host has neither curl nor wget" : `the host couldn't download the runtime: ${dl.stderr.trim().slice(-200)}`,
          { kind: "host-download-failed" },
        );
      }
    } else {
      log(`uploading ${(statSync(art.path).size / 1e6).toFixed(1)} MB`);
      const up = await sshExec(host, `cat > ${q(tmp)}`, {
        ...o,
        stdin: createReadStream(art.path),
        timeoutMs: 10 * 60_000,
      });
      if (up.code !== 0) throw classifySshError(up.stderr, host);
    }
    log("verifying checksum on host");
    const ver = await sshExec(host, `(sha256sum ${q(tmp)} 2>/dev/null || shasum -a 256 ${q(tmp)}) | cut -d' ' -f1`, {
      ...o,
      timeoutMs: 60_000,
    });
    if (ver.stdout.trim() !== art.sha256) {
      await sshExec(host, `rm -f ${q(tmp)}`, o);
      throw new RpcError("internal", "the runtime failed its checksum on the host; aborted before install", {
        kind: art.url ? "host-download-failed" : "upload-failed",
      });
    }
    log("extracting");
    const ex = await sshExec(
      host,
      `set -e; rm -rf ${q(dir)}.partial; mkdir -p ${q(dir)}.partial ${q(p.data)}; tar -xzf ${q(tmp)} -C ${q(dir)}.partial --strip-components=1; rm -f ${q(tmp)}; [ -x ${q(dir)}.partial/bin/melon-service ] || { echo MISSING-BIN >&2; exit 2; }; rm -rf ${q(dir)}; mv ${q(dir)}.partial ${q(dir)}`,
      { ...o, timeoutMs: 120_000 },
    );
    if (ex.code !== 0) throw new RpcError("internal", `install failed on host: ${ex.stderr.trim().slice(-200)}`);
    log("verifying install manifest");
    const mv = await sshExec(host, `${q(dir)}/bin/melon-service verify`, { ...o, timeoutMs: 120_000 });
    if (mv.code !== 0) {
      await sshExec(host, `rm -rf ${q(dir)}`, o);
      throw new RpcError(
        "internal",
        `installed runtime failed integrity verification: ${mv.stderr.trim().slice(-200)}`,
      );
    }
    log("activating (atomic)");
    // ln -sfn to a temp name then rename: `current` always points at a complete version; the previous one is kept.
    const sw = await sshExec(
      host,
      `set -e; prev=$(readlink ${q(p.current)} 2>/dev/null || true); ln -sfn ${q(dir)} ${q(p.current)}.new; mv -fT ${q(p.current)}.new ${q(p.current)} 2>/dev/null || { rm -f ${q(p.current)}; mv ${q(p.current)}.new ${q(p.current)}; }; [ -n "$prev" ] && ln -sfn "$prev" ${q(p.root)}/previous || true`,
      { ...o, timeoutMs: 30_000 },
    );
    if (sw.code !== 0) throw new RpcError("internal", `could not activate runtime: ${sw.stderr.trim().slice(-200)}`);
  } finally {
    await sshExec(host, `rm -rf ${q(p.lock)}`, { ...o, timeoutMs: 15_000 }).catch(() => {});
  }
}

/** Start a TEMPORARY (ephemeral) Core on a loopback port chosen by the OS, record who launched it, wait for it. */
export async function startEphemeral(
  host: string,
  plat: RemotePlatform,
  launchedBy: string,
  o: SshOptions = {},
): Promise<InstanceInfo> {
  const p = remotePaths(plat.home);
  const cmd = `mkdir -p ${q(p.data)}; nohup ${q(p.bin)} serve --home ${q(p.data)} --port 0 --ephemeral --launched-by ${q(launchedBy)} --idle-exit-min 60 >> ${q(p.root + "/core.log")} 2>&1 < /dev/null & echo started`;
  const r = await sshExec(host, cmd, { ...o, timeoutMs: 30_000 });
  if (r.code !== 0) throw classifySshError(r.stderr, host);
  for (let i = 0; i < 60; i++) {
    await new Promise((res) => setTimeout(res, 500));
    const st = await remoteStatus(host, plat, o);
    if (st.running && st.instance) return st.instance;
  }
  throw new RpcError(
    "deadline_exceeded",
    "the remote Core did not start within 30s (see ~/.melon-service/core.log on the host)",
  );
}

/** Stop a process ONLY if Melon launched it as ephemeral. Installed services and foreground runs are never touched. */
export async function stopEphemeral(
  host: string,
  plat: RemotePlatform,
  launchedBy: string,
  o: SshOptions = {},
): Promise<boolean> {
  const p = remotePaths(plat.home);
  const r = await sshExec(
    host,
    `${q(p.bin)} stop --only-ephemeral --launched-by ${q(launchedBy)} --home ${q(p.data)}`,
    { ...o, timeoutMs: 20_000 },
  );
  return r.code === 0 && /stopped/.test(r.stdout);
}

/** Run `melon-service <args>` on the host from the active runtime. */
export const remoteCli = (
  host: string,
  plat: RemotePlatform,
  args: string[],
  o: SshOptions & { timeoutMs?: number } = {},
): Promise<SshExecResult> =>
  sshExec(
    host,
    `${q(remotePaths(plat.home).bin)} ${args.map(q).join(" ")} --home ${q(remotePaths(plat.home).data)}`,
    o,
  );

// ── tunnel ──────────────────────────────────────────────────────────────────────────────────────────────
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

const canConnect = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = netConnect({ host: "127.0.0.1", port }, () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
    s.setTimeout(800, () => {
      s.destroy();
      resolve(false);
    });
  });

export interface TunnelEvents {
  up: [localPort: number];
  down: [reason: string];
  log: [line: string];
}

/**
 * A self-healing `ssh -N -L` tunnel. The LOCAL port is stable across restarts (so the connection supervisor and
 * workspace tools keep one URL); the REMOTE port is re-resolved before every (re)start because a restarted Core
 * may have picked a new one. Restarts use exponential backoff with jitter; ssh's own keepalives
 * (ServerAliveInterval) turn a silently dead network into a process exit that we detect and heal.
 */
export class Tunnel extends EventEmitter<TunnelEvents> {
  private proc: ChildProcess | null = null;
  private stopped = false;
  private failures = 0;
  private timer: NodeJS.Timeout | null = null;
  private starting = false;
  localPort = 0;
  isUp = false;

  constructor(
    private host: string,
    private resolveRemotePort: () => Promise<number>,
    private o: SshOptions = {},
  ) {
    super();
  }

  async start(): Promise<number> {
    this.stopped = false;
    if (!this.localPort) this.localPort = await freePort();
    await this.launch();
    return this.localPort;
  }

  private async launch(): Promise<void> {
    if (this.stopped || this.starting) return;
    this.starting = true;
    try {
      assertSshHost(this.host);
      const remote = await this.resolveRemotePort();
      const args = [
        ...baseArgs(this.o, this.host),
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-L",
        `127.0.0.1:${this.localPort}:127.0.0.1:${remote}`,
        this.host,
      ];
      const p = spawn(sshBin(), args, { stdio: ["ignore", "ignore", "pipe"], env: sshEnv(this.host) });
      this.proc = p;
      let err = "";
      p.stderr?.on("data", (d: Buffer) => {
        err += d.toString();
        this.emit("log", d.toString().trim());
      });
      p.on("error", (e) => (err += String(e)));
      p.on("close", (code) => {
        const was = this.isUp;
        this.isUp = false;
        if (this.proc === p) this.proc = null;
        if (this.stopped) return;
        this.emit("down", err.trim().split("\n").pop() || `ssh exited (${code})`);
        if (was) this.failures = 0;
        this.scheduleRestart();
      });
      // The tunnel is "up" when the local listener accepts connections.
      for (let i = 0; i < 80 && this.proc === p; i++) {
        if (await canConnect(this.localPort)) {
          this.isUp = true;
          this.failures = 0;
          this.emit("up", this.localPort);
          return;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (this.proc === p && !this.isUp) {
        p.kill();
      }
    } catch (e) {
      this.emit("down", (e as Error).message);
      this.scheduleRestart();
    } finally {
      this.starting = false;
    }
  }

  private scheduleRestart(): void {
    if (this.stopped || this.timer) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5)) * (0.75 + Math.random() * 0.5);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.launch();
    }, delay);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.isUp = false;
    try {
      this.proc?.kill();
    } catch {
      /* gone */
    }
    this.proc = null;
  }
}
