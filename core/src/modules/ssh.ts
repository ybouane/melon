/**
 * SSH module — how a Space finds and reaches a remote host. Melon relies on
 * the user's own OpenSSH setup and never stores SSH credentials:
 *
 * - hosts: the concrete aliases in ~/.ssh/config (following Include), plus machines from ~/.ssh/known_hosts that no
 *   alias covers. Only aliases are listed here; what a host really resolves to (Match, ProxyJump, User, Port) is
 *   asked of OpenSSH itself with `ssh -G` when one is picked.
 * - check: a BatchMode connection that reports the host's OS and, on failure, what to do next: trust a new host key
 *   (after showing its fingerprint; a CHANGED key is never overridden), set up key access, or retry.
 * - password sign-in (T3 Code's model): a host that takes a password gets it from the app, either from the editor's
 *   field or from a dialog the Core requests when a connection is refused. It is kept in memory for the session and
 *   given to every ssh process for that host through SSH_ASKPASS (remote/sshAuth.ts).
 * - key setup (optional, so the password isn't asked again after a restart): copies this Mac's public key to the host
 *   with `ssh-copy-id`, answering its password prompt the same way. That password lives only for that call.
 * - listDir: folders on the host, for choosing a Space's remote project folder.
 */
import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { SshCheckResult, SshHost, SshResolved } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { logUnlessMissing } from "../log.js";
import { classifySshError, isSafeSshHost, sshBin, sshExec, sshResolve } from "../remote/ssh.js";
import {
  allowSshPrompt,
  answerSshPassword,
  forgetSshSecret,
  hasSshSecret,
  pendingSshPasswords,
  setSshPrompter,
  setSshSecret,
  sshEnv,
} from "../remote/sshAuth.js";

/** Connect once without prompting and report the host's OS, or why it failed. */
async function checkHost(host: string, acceptNewHostKey = false): Promise<SshCheckResult> {
  if (!isSafeSshHost(host)) return { ok: false, error: "That isn't a valid SSH host.", kind: "ssh" };
  try {
    const r = await sshExec(host, "uname -sm", { connectTimeoutSec: 10, timeoutMs: 15_000, acceptNewHostKey });
    const signedIn = hasSshSecret(host);
    if (r.code === 0) return { ok: true, platform: r.stdout.trim().split("\n").pop() || undefined, signedIn };
    // Signed in (255 is ssh's own failure), but no POSIX shell there: a Windows server answers through cmd.
    if (r.code !== 255) {
      const w = await sshExec(host, "cmd /c echo %OS% %PROCESSOR_ARCHITECTURE%", { connectTimeoutSec: 10, timeoutMs: 15_000 });
      const m = /^"?Windows_NT\s+([^\s"]+)/.exec(w.stdout.trim());
      if (w.code === 0 && m) return { ok: true, platform: `Windows ${m[1]}`, signedIn };
    }
    const e = classifySshError(r.stderr, host);
    const d = (e.details ?? {}) as { kind?: SshCheckResult["kind"]; passwordAllowed?: boolean };
    return { ok: false, error: e.message, kind: d.kind ?? "ssh", passwordAllowed: d.passwordAllowed, signedIn };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), kind: "ssh-network" };
  }
}

async function resolveHost(host: string): Promise<SshResolved | null> {
  const cfg = await sshResolve(host);
  if (!cfg.hostname) return null;
  const jump = cfg.proxyjump && cfg.proxyjump !== "none" ? cfg.proxyjump : undefined;
  const ids = Object.entries(cfg).filter(([k]) => k === "identityfile").map(([, v]) => v);
  return { hostName: cfg.hostname, user: cfg.user ?? "", port: Number(cfg.port) || 22, proxyJump: jump, identityFiles: ids };
}

function run(cmd: string, args: string[], o: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: o.env ?? process.env });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => p.kill("SIGKILL"), o.timeoutMs ?? 20_000);
    p.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: 127, stdout, stderr: String(e) });
    });
    p.on("close", (code) => {
      clearTimeout(t);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    p.stdin.end(o.input ?? "");
  });
}

/** The keys (known_hosts lines) whose fingerprints the person was shown, by host: these are what trusting it means. */
const shownKeys = new Map<string, string>();

/**
 * Trust exactly the keys that were shown. Letting the next connection accept "whatever key comes" would trust a key
 * nobody looked at, had someone stepped in between. They go into the known_hosts file ssh itself uses for this host, so
 * a different key is then refused as any changed key is.
 */
async function trustShown(host: string): Promise<boolean> {
  const cfg = await sshResolve(host);
  const alias = cfg.hostkeyalias && cfg.hostkeyalias !== "none" ? cfg.hostkeyalias : null;
  const lines = (shownKeys.get(host) ?? "")
    .split(/\r?\n/)
    .filter((l) => /^[^#\s]\S*\s+(ssh-|ecdsa-|sk-)\S+\s+\S+/.test(l))
    .map((l) => (alias ? l.replace(/^\S+/, alias) : l));
  shownKeys.delete(host);
  if (!lines.length) return false;
  const file = expandHome((cfg.userknownhostsfile ?? "").split(" ")[0] || "~/.ssh/known_hosts");
  if (file === "none" || file === "/dev/null") return false;
  let text = `${lines.join("\n")}\n`;
  if (cfg.hashknownhosts === "yes") {
    const dir = await mkdtemp(join(tmpdir(), "melon-hostkey-"));
    try {
      const tmp = join(dir, "known_hosts");
      await writeFile(tmp, text, { mode: 0o600 });
      if ((await run("ssh-keygen", ["-H", "-f", tmp])).code === 0) text = await readFile(tmp, "utf8");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const was = await readFile(file, "utf8").catch(() => "");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, (was && !was.endsWith("\n") ? "\n" : "") + text, { mode: 0o600 });
  return true;
}

/** The host's key fingerprints, as `ssh` would show them on first connection, so the person can compare before trusting. */
async function hostKeys(host: string): Promise<{ type: string; fingerprint: string }[]> {
  shownKeys.delete(host);
  const r = await resolveHost(host);
  if (!r || !/^[A-Za-z0-9_.:[\]-]+$/.test(r.hostName)) return [];
  const parse = (out: string) =>
    out
      .split("\n")
      // "256 SHA256:abc… host (ED25519)"
      .map((l) => /^\d+\s+(\S+)\s+.*\((\w+)\)\s*$/.exec(l.trim()))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ type: m[2]!, fingerprint: m[1]! }));
  const scan = await run("ssh-keyscan", ["-T", "6", "-p", String(r.port), "--", r.hostName], { timeoutMs: 10_000 });
  if (scan.stdout.trim()) {
    const fp = await run("ssh-keygen", ["-l", "-f", "-"], { input: scan.stdout });
    const keys = parse(fp.stdout);
    if (keys.length) {
      shownKeys.set(host, scan.stdout);
      return keys;
    }
  }
  // ssh-keyscan can't negotiate with newer servers (Windows' OpenSSH lacks their hybrid key exchange) and doesn't follow a
  // ProxyJump: let ssh itself learn the key into a scratch known_hosts file, which it writes once the key exchange is done.
  const dir = await mkdtemp(join(tmpdir(), "melon-hostkey-"));
  try {
    const file = join(dir, "known_hosts");
    await run(
      sshBin(),
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${file}`, "-o", "GlobalKnownHostsFile=none", "-o", "PreferredAuthentications=none", "--", host, "exit"],
      { timeoutMs: 15_000 },
    );
    const fp = await run("ssh-keygen", ["-l", "-f", file]);
    shownKeys.set(host, await readFile(file, "utf8").catch(() => ""));
    return parse(fp.stdout);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Copy this Mac's public key to the host (making one first if there's none), answering ssh's password prompt from `password`. */
async function setupKey(host: string, password: string): Promise<SshCheckResult & { createdKey?: string }> {
  if (!isSafeSshHost(host)) return { ok: false, error: "That isn't a valid SSH host.", kind: "ssh" };
  const sshDir = join(homedir(), ".ssh");
  const existing = ["id_ed25519", "id_ecdsa", "id_rsa"].map((n) => join(sshDir, `${n}.pub`)).find((f) => existsSync(f));
  let createdKey: string | undefined;
  let pub = existing;
  if (!pub) {
    const key = join(sshDir, "id_ed25519");
    const g = await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `melon@${basename(homedir())}`, "-f", key]);
    if (g.code !== 0) return { ok: false, error: `Couldn't create an SSH key: ${g.stderr.trim()}`, kind: "ssh" };
    pub = `${key}.pub`;
    createdKey = pub;
  }
  // The askpass helper only echoes an environment variable: the password never touches the disk or a command line.
  // The host key must already be trusted: the helper answers a yes/no host-key question with "no".
  // Windows has no ssh-copy-id: append the key the way it does.
  const r = process.platform === "win32"
    ? await run(sshBin(), ["-o", "BatchMode=no", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "-o", "NumberOfPasswordPrompts=1", host,
        "umask 077; mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"], {
        input: `${(await readFile(pub, "utf8")).trim()}\n`,
        env: sshEnv(host, process.env, password),
        timeoutMs: 45_000,
      })
    : await run("ssh-copy-id", ["-i", pub, "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "-o", "NumberOfPasswordPrompts=1", host], {
    env: sshEnv(host, process.env, password),
    timeoutMs: 45_000,
  });
  if (r.code !== 0) {
    const e = classifySshError(r.stderr, host);
    const kind = (e.details as { kind?: SshCheckResult["kind"] } | undefined)?.kind ?? "ssh";
    const passwordAllowed = kind === "ssh-auth" ? true : undefined; // it just asked for one
    return { ok: false, error: kind === "ssh-auth" ? "That password wasn't accepted." : e.message, kind, passwordAllowed, createdKey };
  }
  return { ...(await checkHost(host)), createdKey };
}

/** The folders in `path` on the host (`~` is the home folder), and the folder's absolute path. */
async function listDir(host: string, path: string): Promise<{ path: string; dirs: string[] }> {
  const q = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
  const p = (path || "~").trim();
  const target = p === "~" ? "~" : p.startsWith("~/") ? `~/${q(p.slice(2))}` : q(p);
  const r = await sshExec(host, `cd ${target} 2>/dev/null || cd ~; pwd; ls -1pA 2>/dev/null | grep '/$'`, {
    connectTimeoutSec: 10,
    timeoutMs: 20_000,
  });
  if (r.code !== 0 && !r.stdout) throw classifySshError(r.stderr, host);
  const [cwd = "~", ...rest] = r.stdout.split(/\r?\n/).filter(Boolean);
  const dirs = rest.map((d) => d.replace(/\/$/, "")).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  return { path: cwd, dirs };
}

const MAX_INCLUDE_DEPTH = 8;

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Files an `Include` line names: relative to ~/.ssh, `~` expanded, `*`/`?` matched in the last path segment only. */
async function resolveInclude(pattern: string): Promise<string[]> {
  const full = isAbsolute(expandHome(pattern)) ? expandHome(pattern) : join(homedir(), ".ssh", pattern);
  const dir = dirname(full);
  const base = basename(full);
  if (!/[*?]/.test(base)) return [full];
  const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  try {
    return (await readdir(dir)).filter((n) => re.test(n)).sort().map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * Hosts from an ssh config, following `Include` (a very common way to split ~/.ssh/config) and listing every
 * concrete alias on a `Host` line (no wildcards or `!negations`) — the way T3 Code reads it.
 */
export async function parseSshConfig(file = join(homedir(), ".ssh", "config"), depth = 0, seen = new Set<string>()): Promise<SshHost[]> {
  if (depth > MAX_INCLUDE_DEPTH || seen.has(file)) return [];
  seen.add(file);
  let text: string;
  try {
    if ((await stat(file)).isDirectory()) return []; // an Include glob can match a directory
    text = await readFile(file, "utf8");
  } catch (e) {
    if (depth === 0) logUnlessMissing("ssh", "cannot read ~/.ssh/config", e);
    return [];
  }
  const hosts: SshHost[] = [];
  let current: SshHost[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+?)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!m || !m[1] || !m[2]) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "include") {
      for (const pattern of value.split(/\s+/)) {
        for (const f of await resolveInclude(pattern.replace(/^"|"$/g, ""))) hosts.push(...(await parseSshConfig(f, depth + 1, seen)));
      }
    } else if (key === "host") {
      current = [];
      for (const alias of value.split(/\s+/)) {
        if (/[*?]/.test(alias) || alias.startsWith("!")) continue;
        const entry: SshHost = { host: alias };
        current.push(entry);
        hosts.push(entry);
      }
    } else if (key === "match") {
      current = [];
    } else if (current.length) {
      for (const h of current) {
        if (key === "hostname") h.hostName = value;
        else if (key === "user") h.user = value;
      }
    }
  }
  return hosts.filter((h, i) => hosts.findIndex((x) => x.host === h.host) === i);
}

/**
 * Machines you've connected to before, from known_hosts: plain names and `[name]:port` entries (hashed `|1|` lines,
 * patterns and @revoked keys are skipped). A machine an alias already covers isn't listed twice.
 */
export async function parseKnownHosts(file = join(homedir(), ".ssh", "known_hosts"), covered: SshHost[] = []): Promise<SshHost[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    logUnlessMissing("ssh", "cannot read ~/.ssh/known_hosts", e);
    return [];
  }
  // Git hosts are in known_hosts from cloning, not machines you'd open a shell on.
  const taken = new Set(["github.com", "gitlab.com", "bitbucket.org", "ssh.dev.azure.com", "vs-ssh.visualstudio.com", "codeberg.org"]);
  for (const h of covered) for (const x of [h.host, h.hostName]) if (x) taken.add(x.toLowerCase());
  const out: SshHost[] = [];
  const seen = new Set<string>();
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("|")) continue;
    if (line.startsWith("@")) {
      if (line.startsWith("@revoked")) continue;
      line = line.slice(line.indexOf(" ") + 1).trim();
    }
    const names = line.split(/\s+/)[0] ?? "";
    for (const n of names.split(",")) {
      if (!n || /[*?!|]/.test(n)) continue;
      const m = /^\[([^\]]+)\]:(\d+)$/.exec(n);
      const name = m ? m[1]! : n;
      const port = m ? Number(m[2]) : undefined;
      // An address-only twin of a named entry (github.com,140.82.x.x) is listed once, by its name.
      if (names.split(",").length > 1 && /^[\d.:a-f]+$/i.test(name) && names.split(",").some((x) => /[g-z]/i.test(x))) continue;
      const key = `${name.toLowerCase()}:${port ?? 22}`;
      if (seen.has(key) || taken.has(name.toLowerCase())) continue;
      seen.add(key);
      out.push({ host: port && port !== 22 ? `ssh://${name}:${port}` : name, hostName: name, port: port && port !== 22 ? port : undefined, source: "known-hosts" });
    }
  }
  return out;
}

/** Sign in with a password for this session: keep it only if the host accepts it. */
async function signIn(host: string, password: string): Promise<SshCheckResult> {
  if (!isSafeSshHost(host)) return { ok: false, error: "That isn't a valid SSH host.", kind: "ssh" };
  if (!password) return { ok: false, error: "Enter the password.", kind: "ssh-auth", passwordAllowed: true };
  setSshSecret(host, password);
  const r = await checkHost(host);
  if (r.ok) return r;
  if (r.kind === "ssh-auth") {
    forgetSshSecret(host);
    return { ...r, error: "That password wasn't accepted.", signedIn: false };
  }
  // Not a password problem (unreachable, an untrusted host key): keep it for the retry.
  return r;
}

export const sshModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  // Connections that need a password ask the app for it (a dialog in the shell) through this event.
  setSshPrompter({
    ask: (req) => ctx.bus.emit("ssh.passwordRequest", req),
    settled: (requestId) => ctx.bus.emit("ssh.passwordSettled", { requestId }),
  });
  return {
  name: "ssh",
  handlers: {
    "ssh.hosts": async () => {
      const config = (await parseSshConfig()).map((h) => ({ ...h, source: "config" as const }));
      return [...config, ...(await parseKnownHosts(undefined, config))];
    },
    "ssh.resolve": ({ host }) => (isSafeSshHost(host) ? resolveHost(host) : null),
    "ssh.check": ({ host }) => checkHost(host),
    "ssh.hostKeys": ({ host }) => (isSafeSshHost(host) ? hostKeys(host) : []),
    /** Trust a host seen for the first time (after the person compared its fingerprint); a changed key still fails. */
    "ssh.trust": async ({ host }) => (isSafeSshHost(host) && (await trustShown(host)) ? checkHost(host) : checkHost(host, true)),
    "ssh.setupKey": ({ host, password }) => setupKey(host, String(password ?? "")),
    "ssh.listDir": ({ host, path }) => {
      if (!isSafeSshHost(host)) throw new Error("invalid ssh host");
      return listDir(host, String(path ?? "~"));
    },
    "ssh.signIn": ({ host, password }) => {
      allowSshPrompt(String(host));
      return signIn(host, String(password ?? ""));
    },
    "ssh.pendingPasswords": () => pendingSshPasswords(),
    /** This computer's public key (the one key setup would send), to paste into a host's authorized_keys. */
    "ssh.publicKey": async () => {
      for (const n of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
        const key = await readFile(join(homedir(), ".ssh", `${n}.pub`), "utf8").catch(() => "");
        if (key.trim()) return { key: key.trim() };
      }
      return { key: null };
    },
    "ssh.signOut": ({ host }) => ({ ok: forgetSshSecret(String(host)) }),
    "ssh.answerPassword": ({ requestId, password }) => ({
      ok: answerSshPassword(String(requestId), typeof password === "string" ? password : null),
    }),
  },
  };
};
