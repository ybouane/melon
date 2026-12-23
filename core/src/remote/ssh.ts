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
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createServer, connect as netConnect } from "node:net";
import { join } from "node:path";
import { REMOTE_MIN_PROTOCOL_VERSION, REMOTE_PROTOCOL_VERSION, RpcError } from "@melon/rpc-protocol";
import { compareVersions } from "./updater.js";
import { backoffDelay, classifyRuntimeOutput, cleanDetail, isPermanentFailure, permanent } from "./failures.js";
import { LIBC_PROBE_SH, baseArch, flavorOf, flavoredArch, runtimeArchFor, type Libc, type RuntimeFlavor } from "./target.js";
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
  /** Why the password is needed now, shown in the dialog ("The tunnel to X can't be reached; …"). */
  promptReason?: string;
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
    o.promptReason,
  );
}

/** The most one ssh command may print (what is kept of its errors is the end). */
export const MAX_SSH_OUTPUT = 96 * 1024 * 1024;
export const MAX_SSH_ERRORS = 64 * 1024;

function sshExecOnce(host: string, command: string, o: ExecOptions): Promise<SshExecResult> {
  return new Promise((resolve, reject) => {
    if (!isSafeSshHost(host)) return reject(new RpcError("invalid_params", "invalid ssh host"));
    const p = spawn(sshBin(), [...baseArgs(o, host), host, command], { stdio: ["pipe", "pipe", "pipe"], env: sshEnv(host) });
    let stdout = "";
    let stderr = "";
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    // A host that never stops printing must not grow this process until it dies.
    p.stdout.on("data", (d) => {
      if (stdout.length + d.length > MAX_SSH_OUTPUT) {
        p.kill("SIGKILL");
        return reject(new RpcError("internal", `ssh ${host}: the command printed too much`));
      }
      stdout += d;
    });
    p.stderr.on("data", (d) => (stderr = (stderr + d).slice(-MAX_SSH_ERRORS)));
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
      // Windows' OpenSSH ends its lines with CRLF.
      for (const l of out.split(/\r?\n/)) {
        const i = l.indexOf(" ");
        if (i > 0) cfg[l.slice(0, i)] = l.slice(i + 1);
      }
      resolve(cfg);
    });
  });
}

export interface RemotePlatform {
  os: "linux" | "darwin" | "windows";
  /** The CPU. The runtime build also depends on `libc` on Linux: see `platformRuntimeArch`. */
  arch: "x64" | "arm64";
  home: string;
  sep: "/" | "\\";
  /** Linux only: the host's C library (glibc version, or musl). Undefined when it couldn't be told (assumed glibc). */
  libc?: Libc;
}

/** The C library from LIBC_PROBE_SH's markers. */
export function libcFromMarkers(m: ReturnType<typeof parseMarkers>): Libc | undefined {
  if (m.has("GLIBC")) return { kind: "gnu", version: m.get("GLIBC") || undefined };
  if (m.has("MUSL")) {
    const v = m.get("MUSL");
    return { kind: "musl", version: v && v !== "unknown" ? v : undefined };
  }
  return undefined;
}

/** The runtime build (`arch` of a release file) of one flavor this host needs, or a permanent failure saying why
 *  there's none: the single Bun binary by default, `<arch>-node` for its Node build. */
export function platformRuntimeArch(plat: Pick<RemotePlatform, "os" | "arch" | "libc">, host: string, flavor: RuntimeFlavor = "bun"): string {
  const t = runtimeArchFor(plat.os, plat.arch, plat.libc, host, flavor);
  if (!t.ok) throw permanent(t.kind, t.message, plat.libc?.version ? { have: plat.libc.version } : {});
  return flavoredArch(t.arch, flavor);
}

/** Detect the remote OS/arch/home (and C library) with POSIX `uname`, falling back to cmd.exe for Windows OpenSSH. */
export async function detectPlatform(host: string, o: SshOptions = {}): Promise<RemotePlatform> {
  // The libc probe runs in sh from stdin: the login shell may be fish or csh.
  const u = await sshExec(host, 'uname -sm && printf "%s\\n" "$HOME" && sh -s', { ...o, input: LIBC_PROBE_SH + "\n", timeoutMs: 30_000 });
  if (u.code === 0) {
    const [sm = "", home = ""] = u.stdout.trim().split("\n");
    const [sys = "", m = ""] = sm.split(/\s+/);
    const os = sys === "Linux" ? "linux" : sys === "Darwin" ? "darwin" : null;
    const arch = /^(x86_64|amd64)$/.test(m) ? "x64" : /^(arm64|aarch64)$/.test(m) ? "arm64" : null;
    if (!os || !arch) throw permanent("unsupported-platform", `Melon Server doesn't support ${host}'s platform (${sm.trim() || "unknown"}).`);
    const libc = os === "linux" ? libcFromMarkers(parseMarkers(u.stdout)) : undefined;
    return { os, arch, home, sep: "/", ...(libc ? { libc } : {}) };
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

/** The newest local artifact for a runtime build (`arch` as in `platformRuntimeArch`), or exactly `version`. */
export function findArtifact(
  p: { os: string; arch: string },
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
  // A Windows host has no POSIX shell to ask: setup there stops with installRuntime's explanation.
  if (plat.os === "windows") return JSON.parse('{"installed":false}') as RemoteStatus;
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

export { LINUX_MIN_GLIBC } from "./target.js";
/** Space an install needs on the host (an unpacked runtime is ~200 MB, plus the archive while it unpacks). */
const MIN_FREE_KB = 400 * 1024;

/** Lines the install scripts print on stdout, `MELON-<KEY> value`. Everything else (banners, motd) is ignored. */
export function parseMarkers(stdout: string): { has(k: string): boolean; get(k: string): string | undefined; all(k: string): string[] } {
  const m = new Map<string, string[]>();
  for (const line of stdout.split("\n")) {
    const r = /^MELON-([A-Z-]+)(?: (.*))?$/.exec(line.trimEnd());
    if (!r) continue;
    const list = m.get(r[1]!) ?? [];
    list.push(r[2] ?? "");
    m.set(r[1]!, list);
  }
  return { has: (k) => m.has(k), get: (k) => m.get(k)?.[0], all: (k) => m.get(k) ?? [] };
}

/** Tar flags that extract a macOS-built archive quietly with GNU tar (its xattr pax keywords are unknown there). */
export const TAR_QUIET_SH = `TF=""; if tar --version 2>/dev/null | grep -q "GNU tar"; then TF="--warning=no-unknown-keyword"; fi`;
const DETAIL_SH = (log: string): string =>
  `[ -f "${log}" ] && grep -v "Ignoring unknown extended header" "${log}" | tail -n 6 | sed 's/^/MELON-DETAIL /'`;

/** One round trip: take the install lock and report what the host has (fetcher, glibc, free space, the install). */
export function prepareScript(p: ReturnType<typeof remotePaths>, dir: string): string {
  return [
    `ROOT=${q(p.root)}; LOCK=${q(p.lock)}; DIR=${q(dir)}`,
    `mkdir -p "$ROOT" 2>/dev/null || { echo "MELON-FAIL mkdir"; exit 0; }`,
    // `mkdir` is atomic: exactly one installer wins. A lock older than 20 minutes belongs to an installer that died.
    `if mkdir "$LOCK" 2>/dev/null; then :; elif [ -n "$(find "$LOCK" -maxdepth 0 -mmin +20 2>/dev/null)" ] && rm -rf "$LOCK" && mkdir "$LOCK" 2>/dev/null; then :; else echo MELON-BUSY; exit 0; fi`,
    `echo MELON-LOCKED`,
    // Unpacked leftovers of installers that were cut off.
    `find "$ROOT/versions" -maxdepth 1 -name "*.partial*" -mmin +20 -exec rm -rf {} + 2>/dev/null; rm -f "$ROOT"/.dl-*.tgz "$ROOT"/.upload-*.tgz 2>/dev/null`,
    `if command -v curl >/dev/null 2>&1; then echo "MELON-FETCH curl"; elif command -v wget >/dev/null 2>&1; then echo "MELON-FETCH wget"; else echo "MELON-FETCH none"; fi`,
    // Minimal images (UBI minimal, container bases) may lack tar or gzip, which unpacking the runtime needs.
    `for T in tar gzip; do command -v $T >/dev/null 2>&1 || echo "MELON-MISSING-TOOL $T"; done`,
    LIBC_PROBE_SH,
    `A=$(df -Pk "$ROOT" 2>/dev/null | awk 'NR==2{print $4}'); [ -n "$A" ] && echo "MELON-FREEKB $A"`,
    // This exact version is already unpacked and intact (an earlier install that wasn't activated, or another Mac's).
    `if [ -x "$DIR/bin/melon-service" ] && "$DIR/bin/melon-service" verify >/dev/null 2>&1; then echo MELON-HAVE; fi`,
  ].join("\n");
}

/** Download `url` on the host and report the result (exit code, first bytes, sha256). */
export function downloadScript(tmp: string, url: string, fetcher: string): string {
  const get =
    fetcher === "wget"
      ? `wget -q --timeout=30 --tries=2 -O "$TMP" ${q(url)} 2>"$TMP.err"`
      : `curl -fsSL --retry 2 --connect-timeout 20 --max-time 900 -o "$TMP" ${q(url)} 2>"$TMP.err"`;
  return [`TMP=${q(tmp)}`, `rm -f "$TMP"`, get, `echo "MELON-RC $?"`, digestSh(), DETAIL_SH("$TMP.err"), `rm -f "$TMP.err"`].join("\n");
}

/** Report the first two bytes (gzip = 1f8b) and the sha256 of $TMP. */
const digestSh = (): string =>
  [
    `if [ -f "$TMP" ]; then`,
    `  echo "MELON-MAGIC $(head -c 2 "$TMP" | od -An -tx1 | tr -d ' \\n')"`,
    `  echo "MELON-SHA $( (sha256sum "$TMP" 2>/dev/null || shasum -a 256 "$TMP" 2>/dev/null) | cut -d' ' -f1)"`,
    `fi`,
  ].join("\n");

/** Unpack $TMP into a private partial dir, check it really runs here, then move it into place and flip `current`. */
export function installScript(p: ReturnType<typeof remotePaths>, dir: string, tmp: string | null): string {
  return [
    `ROOT=${q(p.root)}; DIR=${q(dir)}; CUR=${q(p.current)}; DATA=${q(p.data)}`,
    `PART="$DIR.partial.$$"; LOG="$ROOT/.install-$$.log"`,
    `fail() { echo "MELON-FAIL $1"; ${DETAIL_SH("$LOG")}; rm -rf "$PART"; rm -f "$LOG"${tmp ? ` ${q(tmp)}` : ""}; exit 0; }`,
    `mkdir -p "$ROOT/versions" "$DATA" || fail mkdir`,
    ...(tmp
      ? [
          `rm -rf "$PART"; mkdir -p "$PART" || fail mkdir`,
          TAR_QUIET_SH,
          `tar -xzf ${q(tmp)} -C "$PART" --strip-components=1 $TF >"$LOG" 2>&1 || fail extract`,
          `rm -f ${q(tmp)}`,
          `if [ ! -f "$PART/bin/melon-service" ]; then { echo "top level: $(ls -A "$PART" | head -5 | tr '\\n' ' ')"; } >"$LOG"; fail missing-bin; fi`,
          `[ -x "$PART/bin/melon-service" ] || chmod 755 "$PART/bin/melon-service" 2>/dev/null`,
          `[ -x "$PART/bin/melon-service" ] || fail noexec`,
          // Runs the runtime itself: a missing system library, a too-old glibc, an unsupported CPU or kernel shows up here.
          `"$PART/bin/melon-service" verify >"$LOG" 2>&1 || { echo "MELON-VERIFY-RC $?"; fail verify; }`,
          `rm -rf "$DIR" && mv "$PART" "$DIR" || fail activate`,
        ]
      : [`[ -x "$DIR/bin/melon-service" ] || fail missing-bin`]),
    `PREV=$(readlink "$CUR" 2>/dev/null || true)`,
    `ln -sfn "$DIR" "$CUR.new" || fail activate`,
    `mv -fT "$CUR.new" "$CUR" 2>/dev/null || { rm -f "$CUR"; mv "$CUR.new" "$CUR"; } || fail activate`,
    `if [ -n "$PREV" ] && [ "$PREV" != "$DIR" ]; then ln -sfn "$PREV" "$ROOT/previous.new" && { mv -fT "$ROOT/previous.new" "$ROOT/previous" 2>/dev/null || { rm -f "$ROOT/previous"; mv "$ROOT/previous.new" "$ROOT/previous"; }; }; fi`,
    `rm -f "$LOG"`,
    `echo MELON-OK`,
  ].join("\n");
}

/** Run a script with the host's POSIX sh (the login shell may be fish/csh), reading it from stdin. */
const runScript = (host: string, script: string, o: SshOptions, timeoutMs: number): Promise<SshExecResult> =>
  sshExec(host, "sh -s", { ...o, input: script + "\n", timeoutMs });

/** Why an install step failed, as one short, actionable error. A runtime that arrived intact but can't run on the host
 *  is marked `runtimeFailed` (the installer can fall back to the other flavor of the same version). */
export function installFailure(step: string, details: string, host: string, glibc?: string): RpcError {
  const e = installFailureOf(step, details, host, glibc);
  if (step !== "verify" || /integrity check FAILED/.test(details)) return e;
  return new RpcError(e.code, e.message, { ...e.details, runtimeFailed: true });
}

function installFailureOf(step: string, details: string, host: string, glibc?: string): RpcError {
  const known = classifyRuntimeOutput(details, host, glibc);
  if (known) return known;
  const d = cleanDetail(details);
  switch (step) {
    case "mkdir":
      return permanent("install-failed", `Melon Server couldn't be set up on ${host}: the home directory isn't writable.`);
    case "extract":
      return new RpcError("internal", `Melon Server couldn't be unpacked on ${host}${d ? ` (${d})` : ""}.`, { kind: "install-failed", permanent: false });
    case "missing-bin":
      return permanent("install-failed", `The Melon Server package for ${host} is incomplete (no bin/melon-service${d ? `; ${d}` : ""}).`);
    case "noexec":
      return permanent("noexec", `${host} doesn't allow running programs from the home directory (mounted noexec), so Melon Server can't start there.`);
    case "verify":
      return /integrity check FAILED/.test(details)
        ? permanent("install-failed", `Melon Server failed its integrity check on ${host}${d ? ` (${d})` : ""}.`)
        : permanent("install-failed", `Melon Server doesn't run on ${host}${d ? ` (${d})` : ""}.`);
    default:
      return permanent("install-failed", `Melon Server couldn't be activated on ${host}${d ? ` (${d})` : ""}.`);
  }
}

export interface InstallOptions extends SshOptions {
  onProgress?: (m: string) => void;
  /** Where to get the runtime file on THIS machine when the host can't download it itself (upload fallback). */
  uploadFallback?: () => Promise<string>;
}

/**
 * Install a versioned runtime under a lock, verify it on the host, and flip `current` atomically (data untouched).
 * The host downloads a released runtime itself from its install link; the runtime is uploaded from this machine only
 * when the host can't (no curl/wget, no internet, a proxy page instead of the file, a checksum mismatch), or for a
 * local development build.
 */
export async function installRuntime(host: string, plat: RemotePlatform, art: RuntimeArtifact, o: InstallOptions = {}): Promise<void> {
  if (plat.os === "windows")
    throw permanent(
      "unsupported-platform",
      "Automatic setup over SSH works on Linux and macOS servers. On Windows, install Melon Server from the release installer, then add the server again.",
    );
  const p = remotePaths(plat.home);
  const dir = `${p.versions}/${art.version}-${art.sha256.slice(0, 12)}`;
  const log = o.onProgress ?? (() => {});
  const so: SshOptions = { acceptNewHostKey: o.acceptNewHostKey, connectTimeoutSec: o.connectTimeoutSec, promptPassword: o.promptPassword, promptReason: o.promptReason };
  log("preparing");
  const prep = await runScript(host, prepareScript(p, dir), so, 5 * 60_000);
  const pm = parseMarkers(prep.stdout);
  if (prep.code === 255 && !pm.has("LOCKED") && !pm.has("BUSY")) throw classifySshError(prep.stderr, host);
  if (pm.has("FAIL")) throw installFailure(pm.get("FAIL")!, "", host);
  if (pm.has("BUSY") || !pm.has("LOCKED"))
    throw new RpcError("conflict", `Melon Server is already being set up on ${host}; trying again shortly.`, { kind: "install-busy" });
  const glibc = pm.get("GLIBC");
  try {
    const tools = pm.all("MISSING-TOOL");
    if (tools.length && !pm.has("HAVE"))
      throw permanent(
        "missing-tool",
        `Melon Server can't be unpacked on ${host}: ${tools.join(" and ")} ${tools.length > 1 ? "are" : "is"} missing. Install ${tools.length > 1 ? "them" : "it"} (sudo dnf install ${tools.join(" ")}, sudo apt install ${tools.join(" ")} or sudo apk add ${tools.join(" ")}), then connect again.`,
        { tools },
      );
    // The build was picked from the platform detected on connect; the host's C library is checked again here.
    if (plat.os === "linux") {
      const fits = platformRuntimeArch({ ...plat, libc: libcFromMarkers(pm) ?? plat.libc }, host, flavorOf(art.arch));
      if (baseArch(art.arch) !== baseArch(fits))
        throw permanent("unsupported-platform", `This Melon Server build (linux/${art.arch}) doesn't fit ${host}, which needs linux/${fits}.`);
    }
    const free = Number(pm.get("FREEKB"));
    if (pm.has("FREEKB") && Number.isFinite(free) && free < MIN_FREE_KB && !pm.has("HAVE"))
      throw permanent("disk-full", `${host} is almost out of disk space. Free a few hundred MB in the home directory, then connect again.`);
    if (pm.has("HAVE")) {
      log("activating the installed version");
      return await finish(installScript(p, dir, null));
    }
    const tmp = `${p.root}/.dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tgz`;
    let why = "";
    const fetcher = pm.get("FETCH") ?? "none";
    if (art.url && fetcher !== "none") {
      // The host downloads the release itself: no upload through this machine's uplink.
      log("host downloading the release");
      const dl = await runScript(host, downloadScript(tmp, art.url, fetcher), so, 16 * 60_000);
      const dm = parseMarkers(dl.stdout);
      if (dm.get("RC") === "0" && dm.get("SHA") === art.sha256) return await finish(installScript(p, dir, tmp));
      why =
        dm.get("RC") === "0" && dm.get("MAGIC") && dm.get("MAGIC") !== "1f8b"
          ? "the server got a web page instead of the file (a proxy or firewall on its network?)"
          : dm.get("RC") === "0"
            ? "the download on the server didn't match the release checksum"
            : `the server couldn't download it${cleanDetail(dm.all("DETAIL").join("\n")) ? ` (${cleanDetail(dm.all("DETAIL").join("\n"), 100)})` : ""}`;
      await sshExec(host, `rm -f ${q(tmp)}`, { ...so, timeoutMs: 20_000 }).catch(() => {});
    } else if (art.url) why = "the server has neither curl nor wget";
    let local = art.url ? "" : art.path;
    if (art.url) {
      if (!o.uploadFallback)
        throw permanent(fetcher === "none" ? "no-fetcher" : "install-failed", `Melon Server couldn't be set up on ${host}: ${why}.`);
      log(`falling back to sending it from this Mac: ${why}`);
      local = await o.uploadFallback();
    }
    if (sha256hex(readFileSync(local)) !== art.sha256)
      throw permanent("install-failed", "The Melon Server package on this Mac is damaged; rebuild or re-download it.");
    log("sending the runtime from this Mac");
    const up = await sshExec(host, `cat > ${q(tmp)}`, { ...so, promptPassword: false, stdin: createReadStream(local), timeoutMs: 15 * 60_000 });
    if (up.code !== 0) {
      await sshExec(host, `rm -f ${q(tmp)}`, { ...so, timeoutMs: 20_000 }).catch(() => {});
      throw up.code === 255 ? classifySshError(up.stderr, host) : installFailure("upload", up.stderr, host, glibc);
    }
    const chk = parseMarkers((await runScript(host, `TMP=${q(tmp)}\n${digestSh()}`, so, 120_000)).stdout);
    if (chk.get("SHA") !== art.sha256) {
      await sshExec(host, `rm -f ${q(tmp)}`, { ...so, timeoutMs: 20_000 }).catch(() => {});
      throw new RpcError("unavailable", `Melon Server didn't arrive intact on ${host}; trying again.`, { kind: "upload-failed" });
    }
    return await finish(installScript(p, dir, tmp));
  } finally {
    await sshExec(host, `rm -rf ${q(p.lock)}`, { ...so, timeoutMs: 15_000 }).catch(() => {});
  }

  async function finish(script: string): Promise<void> {
    log("unpacking and checking");
    const r = await runScript(host, script, so, 15 * 60_000);
    const m = parseMarkers(r.stdout);
    if (m.has("OK")) return;
    if (r.code === 255 && !m.has("FAIL")) throw classifySshError(r.stderr, host);
    const rc = m.get("VERIFY-RC");
    throw installFailure(m.get("FAIL") ?? "activate", [...m.all("DETAIL"), ...(rc ? [`exit status ${rc}`] : [])].join("\n") || r.stderr, host, glibc);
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
  // A marker line first, so a startup error read back from core.log belongs to THIS start, not an earlier one.
  const cmd = `mkdir -p ${q(p.data)}; echo "--- ${p.bin} serve $(date)" >> ${q(p.root + "/core.log")}; nohup ${q(p.bin)} serve --home ${q(p.data)} --port 0 --ephemeral --launched-by ${q(launchedBy)} --idle-exit-min 60 >> ${q(p.root + "/core.log")} 2>&1 < /dev/null & echo started`;
  const r = await sshExec(host, cmd, { ...o, timeoutMs: 30_000 });
  if (r.code !== 0) throw classifySshError(r.stderr, host);
  // A runtime that can't start at all (a missing system library, a too-old glibc) says why in core.log: report that
  // instead of waiting out the timeout, and instead of retrying something that will never start.
  const startupProblem = async (): Promise<RpcError | null> => {
    const t = await sshExec(host, `tail -c 4000 ${q(p.root + "/core.log")} 2>/dev/null`, { ...o, timeoutMs: 20_000 }).catch(() => null);
    return t ? classifyRuntimeOutput(t.stdout.split(`${p.bin} serve`).pop() ?? t.stdout, host) : null;
  };
  for (let i = 0; i < 60; i++) {
    await new Promise((res) => setTimeout(res, 500));
    const st = await remoteStatus(host, plat, o);
    if (st.running && st.instance) return st.instance;
    if (i === 5 || i === 25) {
      const why = await startupProblem();
      if (why) throw why;
    }
  }
  throw (await startupProblem()) ?? new RpcError("deadline_exceeded", `Melon Server didn't start on ${host} within 30 seconds (see ~/.melon-service/core.log there).`);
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
  /** The tunnel gave up: a permanent failure (host key, credentials, a server that can't start) or too many in a row. */
  failed: [error: Error];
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
  /** Set once the tunnel stopped retrying by itself. */
  failure: Error | null = null;

  constructor(
    private host: string,
    private resolveRemotePort: () => Promise<number>,
    private o: SshOptions = {},
    /** Consecutive failed (re)starts before giving up (the link above decides what happens next). */
    private maxFailures = 8,
  ) {
    super();
  }

  async start(): Promise<number> {
    this.stopped = false;
    this.failure = null;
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
        // ssh's own refusals (a changed host key, rejected credentials) never heal by retrying.
        const refusal = code === 255 ? classifySshError(err, this.host) : null;
        if (refusal && isPermanentFailure(refusal)) return this.giveUp(refusal);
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
      if (isPermanentFailure(e)) this.giveUp(e as Error);
      else this.scheduleRestart();
    } finally {
      this.starting = false;
    }
  }

  private giveUp(e: Error): void {
    this.failure = e;
    this.stop();
    this.emit("failed", e);
  }

  private scheduleRestart(): void {
    if (this.stopped || this.timer) return;
    if (this.failures >= this.maxFailures) return this.giveUp(new RpcError("unavailable", `the SSH tunnel to ${this.host} keeps failing`, { kind: "ssh-network" }));
    const delay = backoffDelay(this.failures++, 1000, 30_000);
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
