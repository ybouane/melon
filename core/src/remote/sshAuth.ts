/**
 * Password sign-in for SSH hosts that don't take this Mac's key, the way T3 Code does it: when a connection is refused
 * and the host offers password (or keyboard-interactive) auth, the app asks for the password in its own dialog, the
 * Core keeps it in memory for that host, and every ssh process it starts for the host (the bootstrap commands, the
 * tunnel and its restarts, plain-SSH terminals, files, git and agents) answers ssh's prompt from it through
 * SSH_ASKPASS. It is never written to disk or put on a command line, and it is forgotten when it stops working or the
 * Core exits.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcError } from "@melon/rpc-protocol";
import { logDebug } from "../log.js";

const secrets = new Map<string, string>();

/** Hosts whose password prompt was dismissed: no new prompt until the person asks to connect again. */
const declined = new Set<string>();

export const hasSshSecret = (host: string): boolean => secrets.has(host);
export function setSshSecret(host: string, secret: string): void {
  secrets.set(host, secret);
  declined.delete(host);
  // Signed in another way (the Space editor's field) while a dialog was up: that dialog has its answer.
  for (const [id, p] of pending) if (p.host === host) answerSshPassword(id, secret);
}
export const forgetSshSecret = (host: string): boolean => secrets.delete(host);
/** Allow prompting for `host` again (an explicit Connect). */
export const allowSshPrompt = (host: string): boolean => declined.delete(host);

// The helper answers password and verification-code prompts only. A host-key yes/no question gets "no" (keys are
// trusted in the app, after the fingerprint is shown) and a key passphrase prompt gets nothing, so that key is skipped.
const ASKPASS = `#!/bin/sh
case "$1" in
  *yes/no*) echo no; exit 0 ;;
  *assphrase*) exit 1 ;;
esac
# A jump host's ssh inherits this helper: only a prompt that names the destination gets the password.
if [ -n "$MELON_SSH_ONLY" ]; then
  case "$1" in "$MELON_SSH_ONLY's "*|"($MELON_SSH_ONLY) "*) ;; *) exit 1 ;; esac
fi
if [ "\${MELON_SSH_SECRET+x}" = "x" ]; then printf '%s\\n' "$MELON_SSH_SECRET"; exit 0; fi
exit 1
`;

// Windows' OpenSSH runs SSH_ASKPASS as a program: a .cmd that hands the prompt to this same Node, which answers the same
// way (the secret is only read from the environment, never echoed through cmd, which would mangle ^ & | % and !).
const ASKPASS_JS = `const q = process.argv.slice(2).join(" ");
if (/yes\\/no/.test(q)) { process.stdout.write("no\\n"); process.exit(0); }
if (/assphrase/.test(q)) process.exit(1);
const only = process.env.MELON_SSH_ONLY;
if (only && !q.startsWith(only + "'s ") && !q.startsWith("(" + only + ") ")) process.exit(1);
const s = process.env.MELON_SSH_SECRET;
if (s === undefined) process.exit(1);
process.stdout.write(s + "\\n");
`;

let helper: string | null = null;
function askpassHelper(): string {
  if (helper && existsSync(helper)) return helper;
  const dir = mkdtempSync(join(tmpdir(), "melon-ssh-"));
  chmodSync(dir, 0o700);
  let file: string;
  if (process.platform === "win32") {
    writeFileSync(join(dir, "askpass.js"), ASKPASS_JS);
    file = join(dir, "askpass.cmd");
    // A single-binary (Bun) server runs a script only when told to act as Bun itself.
    const bun = (process.versions as { bun?: string }).bun ? "set BUN_BE_BUN=1& " : "";
    writeFileSync(file, `@${bun}"${process.execPath}" "%~dp0askpass.js" %*\r\n`);
  } else {
    file = join(dir, "askpass.sh");
    writeFileSync(file, ASKPASS, { mode: 0o700 });
  }
  helper = file;
  return file;
}

const jumped = new Map<string, { at: number; only: string }>();

/** `user@host` of the destination when another program (a jump's ssh, a proxy) asks over the same helper, else "". */
function passwordOnlyFor(host: string): string {
  const known = jumped.get(host);
  if (known && Date.now() - known.at < 30_000) return known.only;
  let only = "";
  try {
    const out = execFileSync(process.env.MELON_SSH_BIN || "ssh", ["-G", "--", host], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    const c = new Map(out.split("\n").map((l) => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1).trim()] as const));
    const via = c.get("proxyjump") || c.get("proxycommand");
    if (via && via !== "none" && c.get("user") && c.get("hostname")) only = `${c.get("user")}@${c.get("hostname")!.toLowerCase()}`;
  } catch (e) {
    logDebug("ssh", `couldn't read ssh's settings for ${host}`, e);
  }
  jumped.set(host, { at: Date.now(), only });
  return only;
}

/** The environment for an ssh process to `host`: the base one, plus the askpass helper and secret when signed in. */
export function sshEnv(host: string, base: NodeJS.ProcessEnv = process.env, secret = secrets.get(host)): NodeJS.ProcessEnv {
  if (secret === undefined) return base;
  return {
    ...base,
    SSH_ASKPASS: askpassHelper(),
    SSH_ASKPASS_REQUIRE: "force",
    DISPLAY: base.DISPLAY || "melon",
    MELON_SSH_SECRET: secret,
    MELON_SSH_ONLY: passwordOnlyFor(host),
  };
}

/** Options that replace `BatchMode=yes` for a signed-in host: prompts go to the helper, once, and never to a TTY. */
export function sshAuthArgs(host: string, signedIn = secrets.has(host)): string[] {
  return signedIn
    ? ["-o", "BatchMode=no", "-o", "NumberOfPasswordPrompts=1", "-o", "KbdInteractiveAuthentication=yes"]
    : ["-o", "BatchMode=yes"];
}

/** ssh refused us, and a password could get in (the host lists password or keyboard-interactive). */
export function passwordWouldHelp(stderr: string): boolean {
  const m = /Permission denied \(([^)]*)\)/i.exec(stderr);
  return !!m && /password|keyboard-interactive/i.test(m[1]!);
}

// ── asking the person ───────────────────────────────────────────────────────────────────────────────────────────

export interface SshPasswordRequest {
  requestId: string;
  host: string;
  attempt: number;
  /** Why Melon needs to sign in over SSH right now (shown in the dialog), e.g. the tunnel can't be reached. */
  reason?: string;
}

/** Shows a request, and is told when one is settled without the app's answer (so its dialog can close). */
interface Prompter {
  ask(req: SshPasswordRequest): void;
  settled(requestId: string): void;
}
let prompter: Prompter | null = null;
const pending = new Map<string, { host: string; attempt: number; reason?: string; resolve: (v: string | null) => void; timer: NodeJS.Timeout }>();
const inflight = new Map<string, Promise<string | null>>();
const PROMPT_TIMEOUT_MS = 3 * 60_000;

/** Called once by the ssh module with a way to reach the app (a bus event). */
export function setSshPrompter(p: Prompter | ((req: SshPasswordRequest) => void) | null): void {
  prompter = typeof p === "function" ? { ask: p, settled: () => {} } : p;
}

/** Requests still waiting for an answer: the app asks again for these after it reconnects, in case it missed one. */
export const pendingSshPasswords = (): SshPasswordRequest[] =>
  [...pending].map(([requestId, p]) => ({ requestId, host: p.host, attempt: p.attempt, ...(p.reason ? { reason: p.reason } : {}) }));

/** The app's answer to a request: the password, or null when the person cancelled. */
export function answerSshPassword(requestId: string, password: string | null): boolean {
  const p = pending.get(requestId);
  if (!p) return false;
  pending.delete(requestId);
  clearTimeout(p.timer);
  p.resolve(password);
  prompter?.settled(requestId);
  return true;
}

/**
 * Ask for `host`'s password (one dialog per host at a time, shared by everyone waiting on it). Resolves to the
 * password, already stored for the host, or null when nobody can answer, the person cancelled, or it timed out.
 */
export function requestSshPassword(host: string, attempt: number, reason?: string): Promise<string | null> {
  if (!prompter || declined.has(host)) {
    logDebug("ssh", `not asking for ${host}'s password (${prompter ? "dismissed earlier" : "no app to ask"})`);
    return Promise.resolve(null);
  }
  const running = inflight.get(host);
  if (running) return running;
  const ask = new Promise<string | null>((resolve) => {
    const requestId = randomUUID();
    const timer = setTimeout(() => answerSshPassword(requestId, null), PROMPT_TIMEOUT_MS);
    timer.unref?.();
    pending.set(requestId, { host, attempt, ...(reason ? { reason } : {}), resolve, timer });
    prompter!.ask({ requestId, host, attempt, ...(reason ? { reason } : {}) });
  }).then((pw) => {
    inflight.delete(host);
    if (pw === null || pw === "") {
      declined.add(host);
      return null;
    }
    setSshSecret(host, pw);
    return pw;
  });
  inflight.set(host, ask);
  return ask;
}

/**
 * Run an ssh operation for `host`, signing in with a password when that is what it takes: on a refusal that a password
 * could fix, the stored password (if any) is dropped, the person is asked (twice at most, as T3 Code does) and the
 * operation is run again with the answer. Any other failure, or a refusal nobody answers, is returned unchanged.
 */
export async function withSshPassword<T>(
  host: string,
  op: () => Promise<T>,
  refused: (r: T) => string | null,
  reason?: string,
): Promise<T> {
  let r = await op();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const stderr = refused(r);
    if (stderr === null || !passwordWouldHelp(stderr)) return r;
    forgetSshSecret(host);
    if ((await requestSshPassword(host, attempt, reason)) === null) return r;
    r = await op();
  }
  if (refused(r) !== null) forgetSshSecret(host);
  return r;
}

/** `withSshPassword` for operations that throw an RpcError carrying ssh's stderr in `details.stderr`. */
export async function withSshPasswordThrowing<T>(host: string, op: () => Promise<T>): Promise<T> {
  const wrapped = await withSshPassword<{ ok: true; v: T } | { ok: false; e: unknown }>(
    host,
    () => op().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e })),
    (r) => (r.ok ? null : r.e instanceof RpcError ? String(r.e.details?.["stderr"] ?? "") : null),
  );
  if (wrapped.ok) return wrapped.v;
  throw wrapped.e;
}
