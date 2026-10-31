/**
 * Persistent environment identity. An environment is "who this Core is": a stable `environmentId` plus an
 * Ed25519 signing key. The private key is held in Melon's secret store (AES-GCM under the OS-keychain master
 * key when the macOS shell vends one, else a 0600 key file), the public half and id live in
 * `<home>/environment/identity.json`. The id and key survive restarts, upgrades and re-installs of the runtime
 * (they live under the data home, not the versioned install dir), so every route reaches the SAME environment.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname, arch, platform } from "node:os";
import { join } from "node:path";
import { fingerprintOf, generateEd25519, signMessage, verifyMessage } from "./crypto.js";
import { deleteSecret, getSecret, setSecret } from "../secrets-store.js";
import { logWarn } from "../log.js";

export interface RotationLink {
  /** Previous public key (raw b64url) whose private half signed this link. */
  previousPublicKey: string;
  /** Signature by the PREVIOUS key over `melon-rotate|<environmentId>|<newPublicKey>`. */
  signature: string;
  rotatedAt: number;
}

export interface IdentityFile {
  environmentId: string;
  publicKey: string;
  name: string;
  createdAt: number;
  keyVersion: number;
  rotation?: RotationLink;
}

export interface EnvironmentIdentityStore {
  readonly file: IdentityFile;
  readonly fingerprint: string;
  sign(message: string | Buffer): string;
  verify(message: string | Buffer, signature: string): boolean;
  /** Generate a new key; the old key signs a rotation link so pinned clients can follow the change. */
  rotate(): IdentityFile;
}

const SECRET = "melon.environment.privateKey";
const dirOf = (home: string): string => join(home, "environment");
const fileOf = (home: string): string => join(dirOf(home), "identity.json");

function writeAtomic(path: string, data: string): void {
  const tmp = path + ".tmp";
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best-effort (no POSIX perms on Windows) */
  }
}

export function loadOrCreateIdentity(home: string, name?: string): EnvironmentIdentityStore {
  mkdirSync(dirOf(home), { recursive: true, mode: 0o700 });
  let file: IdentityFile | null = null;
  try {
    if (existsSync(fileOf(home))) file = JSON.parse(readFileSync(fileOf(home), "utf8")) as IdentityFile;
  } catch (e) {
    logWarn("identity", "identity file unreadable; regenerating", e);
    file = null;
  }
  let priv = getSecret(home, SECRET);
  if (!file || !priv) {
    // First run (or the key/identity pair is incomplete). Never mint a NEW key for an EXISTING id silently:
    // a missing private key with an existing identity means the secret store was wiped — re-key and bump.
    const pair = generateEd25519();
    priv = pair.privateKeyPem;
    setSecret(home, SECRET, priv);
    file = {
      environmentId: file?.environmentId ?? randomUUID(),
      publicKey: pair.publicKey,
      name: file?.name ?? name ?? hostname(),
      createdAt: file?.createdAt ?? Date.now(),
      keyVersion: (file?.keyVersion ?? 0) + 1,
    };
    writeAtomic(fileOf(home), JSON.stringify(file, null, 2));
  }
  let current = file;
  let privatePem = priv;
  return {
    get file() {
      return current;
    },
    get fingerprint() {
      return fingerprintOf(current.publicKey);
    },
    sign: (m) => signMessage(privatePem, m),
    verify: (m, s) => verifyMessage(current.publicKey, m, s),
    rotate() {
      const pair = generateEd25519();
      const link: RotationLink = {
        previousPublicKey: current.publicKey,
        signature: signMessage(privatePem, `melon-rotate|${current.environmentId}|${pair.publicKey}`),
        rotatedAt: Date.now(),
      };
      setSecret(home, SECRET, pair.privateKeyPem);
      privatePem = pair.privateKeyPem;
      current = { ...current, publicKey: pair.publicKey, keyVersion: current.keyVersion + 1, rotation: link };
      writeAtomic(fileOf(home), JSON.stringify(current, null, 2));
      return current;
    },
  };
}

/** Remove the identity (used by tests and `melon-core auth reset`). */
export function destroyIdentity(home: string): void {
  deleteSecret(home, SECRET);
  try {
    writeFileSync(fileOf(home), "");
  } catch (e) {
    logWarn("identity", "could not blank identity file", e);
  }
}

/** Does `identity` (as announced by a server) legitimately continue a previously pinned key? */
export function verifyRotation(
  pinnedFingerprint: string,
  announced: { environmentId: string; publicKey: string; rotation?: RotationLink },
): boolean {
  if (fingerprintOf(announced.publicKey) === pinnedFingerprint) return true;
  const r = announced.rotation;
  if (!r || fingerprintOf(r.previousPublicKey) !== pinnedFingerprint) return false;
  return verifyMessage(
    r.previousPublicKey,
    `melon-rotate|${announced.environmentId}|${announced.publicKey}`,
    r.signature,
  );
}

export const runtimeFacts = (): { platform: string; arch: string } => ({ platform: platform(), arch: arch() });
