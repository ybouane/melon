/**
 * Secret store — Melon's secure secret storage (PLAN.md §2.5, §7.4), reproducing VS Code's `safeStorage`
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
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const ALG = "aes-256-gcm";

function keyFile(home: string): string {
  return join(home, ".secret-key");
}
function blobFile(home: string): string {
  return join(home, "secrets.json");
}

/** The 32-byte master key: from the shell-vended env var, else a local 0600 key file (created on demand). */
function masterKey(home: string): Buffer {
  const fromEnv = process.env.MELON_SECRET_KEY;
  if (fromEnv) {
    const buf = Buffer.from(fromEnv, "base64");
    if (buf.length === 32) return buf;
  }
  const path = keyFile(home);
  try {
    if (existsSync(path)) {
      const buf = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
      if (buf.length === 32) return buf;
    }
  } catch {
    /* regenerate below */
  }
  mkdirSync(home, { recursive: true });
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

function readBlob(home: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(blobFile(home), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

function writeBlob(home: string, blob: Record<string, string>): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(blobFile(home), JSON.stringify(blob), { mode: 0o600 });
}

/** Get one decrypted secret (null if absent/unreadable). */
export function getSecret(home: string, name: string): string | null {
  const packed = readBlob(home)[name];
  return packed ? decrypt(home, packed) : null;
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
