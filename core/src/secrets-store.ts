/**
 * Secret store — Melon's secure secret storage, reproducing VS Code's `safeStorage`
 * envelope model: a single random MASTER KEY is held by the OS keychain, and the actual secrets live in an
 * AES-256-GCM-encrypted blob on disk. We are not Electron, so the master key is vended by the native Swift
 * shell (the only stably-signed process) which reads/creates it in the macOS Keychain and passes it to the
 * Core as `MELON_SECRET_KEY` at spawn (never on disk). When the Core runs WITHOUT the shell (dev / CI), we
 * fall back to a 0600 key file under the Melon home so the store still works.
 *
 * Secrets are simple `name → value` pairs; the names double as environment-variable names so the agent
 * layer can inject them into agent processes (local) or into the remote command's env (remote — for the
 * process lifetime only, never written to the remote disk).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ALG = "aes-256-gcm";

function keyFile(home: string): string {
  return join(home, ".secret-key");
}
function blobFile(home: string): string {
  return join(home, "secrets.json");
}
/** The store as last saved, for when the store itself can't be read (a crash or a full disk damaged it). */
function backupFile(home: string): string {
  return blobFile(home) + ".bak";
}
/** Which master key the store was written with (a hash, never the key). */
function keyIdFile(home: string): string {
  return join(home, "secrets.keyid");
}

let pinnedEnvKey: Buffer | null = null;
/** The shell just created the master key (none existed in the Keychain): a store written with another key may start over. */
let freshKey = process.env.MELON_SECRET_KEY_FRESH === "1";

/**
 * Move the shell-vended master key out of `process.env` into memory. Every terminal, agent and language server
 * the Core spawns inherits its environment; leaving MELON_SECRET_KEY there would let any program (or agent) the
 * user runs decrypt `secrets.json`. Call once at Core startup, before any child process is spawned.
 */
export function pinSecretKeyFromEnv(): void {
  const fromEnv = process.env.MELON_SECRET_KEY;
  if (!fromEnv) return;
  const buf = Buffer.from(fromEnv, "base64");
  if (buf.length === 32) pinnedEnvKey = buf;
  delete process.env.MELON_SECRET_KEY;
  if (process.env.MELON_SECRET_KEY_FRESH === "1") freshKey = true;
  delete process.env.MELON_SECRET_KEY_FRESH;
}

const keyId = (home: string): string => createHash("sha256").update(masterKey(home)).digest("hex").slice(0, 16);

/**
 * The store was written with a different master key than this process has, so its secrets can't be read here — and
 * must not be replaced: the right key may come back (the Keychain prompt answered, the right app launched), and a
 * process with another key (a test run on this folder, a fallback key file) must never write over them. Then a key
 * that can't be read is "locked", not "missing": identities aren't regenerated (they'd break every pairing). Only a
 * key the shell has just created (the Keychain was reset: nothing can be read again) lets the store start over.
 */
export function secretsLocked(home: string): boolean {
  if (freshKey) return false;
  if (loadBlob(home) === "damaged") return true;
  let stored: string | null = null;
  try {
    stored = readFileSync(keyIdFile(home), "utf8").trim() || null;
  } catch {
    stored = null;
  }
  if (stored) return stored !== keyId(home);
  // An older store (no key id yet): locked when it holds secrets and not one of them opens with this key.
  const entries = Object.values(readBlob(home));
  return entries.length > 0 && !entries.some((p) => decrypt(home, p) != null);
}

/** The 32-byte master key: from the shell-vended env var, else a local 0600 key file (created on demand). */
function masterKey(home: string): Buffer {
  const fromEnv = process.env.MELON_SECRET_KEY;
  if (fromEnv) {
    const buf = Buffer.from(fromEnv, "base64");
    if (buf.length === 32) return buf;
  }
  if (pinnedEnvKey) return pinnedEnvKey;
  const path = keyFile(home);
  try {
    if (existsSync(path)) {
      const buf = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
      if (buf.length === 32) return buf;
    }
  } catch {
    /* regenerate below */
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  writeFileSync(path, key.toString("base64"), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best-effort on platforms without POSIX perms */
  }
  return key;
}

function encrypt(home: string, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALG, masterKey(home), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString("base64"); // iv(12) | tag(16) | ciphertext
}

function decrypt(home: string, packed: string): string | null {
  try {
    const buf = Buffer.from(packed, "base64");
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const d = createDecipheriv(ALG, masterKey(home), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
  } catch {
    // Wrong key (e.g. the keychain master key changed) or corrupt blob — treat as unreadable.
    return null;
  }
}

/** One file of `name → sealed value`: null when there is none, "damaged" when it's there and isn't that. */
function parseBlob(file: string): Record<string, string> | null | "damaged" {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "damaged";
  }
  try {
    const v: unknown = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((s) => typeof s === "string")) return v as Record<string, string>;
  } catch {
    /* not JSON */
  }
  return "damaged";
}

/** The store, from its copy when it is damaged. "damaged": neither can be read, which is not the same as empty. */
function loadBlob(home: string): Record<string, string> | "damaged" {
  const main = parseBlob(blobFile(home));
  if (main !== "damaged") return main ?? {};
  const copy = parseBlob(backupFile(home));
  return copy && copy !== "damaged" ? copy : "damaged";
}

function readBlob(home: string): Record<string, string> {
  const blob = loadBlob(home);
  return blob === "damaged" ? {} : blob;
}

/** Replaces `file` in one step, once the new text is on the disk: a crash or power cut leaves the old or the new. */
function replaceFile(file: string, text: string): void {
  const tmp = file + ".tmp";
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

function writeBlob(home: string, blob: Record<string, string>): void {
  const damaged = parseBlob(blobFile(home)) === "damaged";
  if (!freshKey && loadBlob(home) === "damaged")
    throw new Error(`Melon's saved secrets can't be read (${blobFile(home)} is damaged): nothing was changed. Restore that file from a backup, or move it away to start over.`);
  if (secretsLocked(home)) throw new Error("Melon's secrets were saved with another key: nothing was changed (open Melon itself, or reset the keychain item)");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // The damaged file is kept beside the new one: what's in it may still be worth something.
  if (damaged) renameSync(blobFile(home), `${blobFile(home)}.damaged-${Date.now()}`);
  const text = JSON.stringify(blob);
  replaceFile(blobFile(home), text);
  replaceFile(backupFile(home), text); // after it, so a deleted secret leaves the copy too
  writeFileSync(keyIdFile(home), keyId(home), { mode: 0o600 });
  try {
    chmodSync(blobFile(home), 0o600);
  } catch {
    /* best-effort on platforms without POSIX perms */
  }
}

/** Get one decrypted secret (null if absent/unreadable). */
export function getSecret(home: string, name: string): string | null {
  const packed = readBlob(home)[name];
  return packed ? decrypt(home, packed) : null;
}

const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Names that, injected as environment variables into an agent process, would hijack execution. */
const RESERVED_ENV =
  /^(PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|IFS|BASH_ENV|BASH_FUNC_\w*|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|ZDOTDIR|ENV|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|BUN_OPTIONS|BUN_INSPECT\w*|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|PERL5LIB|PERL5OPT|RUBYLIB|RUBYOPT|GIT_(SSH|SSH_COMMAND|ASKPASS|EXEC_PATH|CONFIG\w*|EXTERNAL_DIFF|PAGER|EDITOR|SEQUENCE_EDITOR|TEMPLATE_DIR|PROXY_COMMAND)|SSH_ASKPASS|LD_[A-Z_]+|DYLD_[A-Z_]+|MELON_[A-Z0-9_]+)$/;

/** Secret names double as env-var names for agent processes, so they must be valid and non-hijacking. */
export function assertSecretName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !SECRET_NAME_RE.test(name)) throw new Error("invalid secret name");
  if (RESERVED_ENV.test(name)) throw new Error(`secret name '${name}' is reserved`);
}

/** Store/overwrite a secret. */
export function setSecret(home: string, name: string, value: string): void {
  const blob = readBlob(home);
  blob[name] = encrypt(home, value);
  writeBlob(home, blob);
}

/** Delete a secret (no-op if absent). */
export function deleteSecret(home: string, name: string): void {
  const blob = readBlob(home);
  if (name in blob) {
    delete blob[name];
    writeBlob(home, blob);
  }
}

/** The names of all stored secrets — never the values (for a settings list). */
export function listSecretNames(home: string): string[] {
  return Object.keys(readBlob(home)).sort();
}

/** All secrets decrypted as a `name → value` map (used to inject env into agent processes). */
export function allSecrets(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, packed] of Object.entries(readBlob(home))) {
    const v = decrypt(home, packed);
    if (v != null) out[name] = v;
  }
  return out;
}

/** The secrets an agent may receive as env: only names the user could have set (valid, non-reserved env names). Melon's
 *  own keys and tokens (`melon.device.privateKey`, Connect/relay tokens, …) are dotted names and never qualify. */
export function agentEnvSecrets(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(allSecrets(home))) {
    if (SECRET_NAME_RE.test(name) && !RESERVED_ENV.test(name)) out[name] = v;
  }
  return out;
}

/** Environment variables asked for when a session starts, held to the same rule as secrets: none that would make the
 *  agent's process load other code or another program. */
export function safeAgentEnv(asked: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (asked && typeof asked === "object")
    for (const [name, v] of Object.entries(asked)) if (typeof v === "string" && SECRET_NAME_RE.test(name) && !RESERVED_ENV.test(name)) out[name] = v;
  return out;
}

// ── Encrypted-at-rest text files (terminal scrollback) ───────────────────────────────────────────────────
// Same master key + AES-256-GCM envelope as the secret blob. A magic prefix distinguishes encrypted files from
// legacy plaintext ones so existing scrollback keeps working and is re-encrypted on its next write.
export const ENC_PREFIX = "MLNENC1:";

/** Encrypt text for storage in a file. */
export function sealText(home: string, plain: string): string {
  return ENC_PREFIX + encrypt(home, plain);
}

/** Read sealed text. Legacy plaintext (no prefix) is returned as-is; an undecryptable file yields "". */
export function openText(home: string, stored: string): string {
  if (!stored.startsWith(ENC_PREFIX)) return stored;
  return decrypt(home, stored.slice(ENC_PREFIX.length)) ?? "";
}
