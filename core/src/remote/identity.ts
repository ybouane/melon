/**
 * Melon Server identity (docs/REMOTE-PROTOCOL.md §1): an Ed25519 identity key and an X25519 Noise static key, both
 * generated once with the OS CSPRNG and kept in Melon's secret store (AES-GCM under the OS-keychain master key when the
 * macOS shell vends one, otherwise a 0600 key file). The public half lives in `<home>/environment/identity.json`.
 *
 * The **server ID is derived from the public key** (`ms2_…`), so it can never drift from the key, and it survives restarts,
 * upgrades, reinstalls of the runtime and tunnel changes (all of that lives under the data home, not the install dir).
 *
 * The private key is never regenerated silently: when `identity.json` exists but its key can't be read, loading fails
 * with `IdentityUnavailableError`. Making a new identity is an explicit act (`resetIdentity`, `melon-service auth reset`),
 * and every client then sees a *different server* that it must re-verify.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { arch, hostname, platform } from "node:os";
import { join } from "node:path";
import { fingerprintOf, generateEd25519, signMessage, verifyMessage } from "./crypto.js";
import { deleteSecret, getSecret, setSecret } from "../secrets-store.js";
import { x25519FromPrivate, x25519Generate, type KeyPair } from "../secure/noise.js";
import { displayFingerprint, serverIdOf, type SessionIdentity } from "../secure/session.js";

export interface IdentityFile {
  /** Legacy id (v1 clients, stored links); kept as an alias. The real id is `serverId`. */
  environmentId: string;
  serverId?: string;
  publicKey: string;
  /** The Noise static public key (raw, base64url). */
  staticKey?: string;
  name: string;
  createdAt: number;
  keyVersion: number;
}

export class IdentityUnavailableError extends Error {
  constructor(readonly home: string) {
    super(
      "this Melon Server's identity key can't be read (the secret store was wiped or its master key is unavailable). " +
        "Restore it, or run `melon-service auth reset` to create a NEW server identity (every device must pair again).",
    );
    this.name = "IdentityUnavailableError";
  }
}

export interface EnvironmentIdentityStore {
  readonly file: IdentityFile;
  /** `ms2_…`, derived from the public key. */
  readonly serverId: string;
  /** SHA-256 hex of the public key (v1 pin format; still used in logs and stored links). */
  readonly fingerprint: string;
  /** Human-comparable fingerprint (`abcd-efgh-…`). */
  readonly displayFingerprint: string;
  sign(message: string | Buffer): string;
  verify(message: string | Buffer, signature: string): boolean;
  /** This identity as a Noise session party. */
  session(): SessionIdentity & { name: string };
}

const SECRET = "melon.environment.privateKey";
const STATIC_SECRET = "melon.environment.noiseStatic";
const dirOf = (home: string): string => join(home, "environment");
const fileOf = (home: string): string => join(dirOf(home), "identity.json");

function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best-effort (no POSIX perms on Windows) */
  }
}

function readFile(home: string): IdentityFile | null {
  if (!existsSync(fileOf(home))) return null;
  const raw = readFileSync(fileOf(home), "utf8");
  if (!raw.trim()) return null; // blanked by an explicit reset
  return JSON.parse(raw) as IdentityFile; // a corrupt file throws: never treated as "no identity"
}

export function loadOrCreateIdentity(home: string, name?: string): EnvironmentIdentityStore {
  mkdirSync(dirOf(home), { recursive: true, mode: 0o700 });
  let file = readFile(home);
  let priv = getSecret(home, SECRET);
  if (file && !priv) throw new IdentityUnavailableError(home);
  if (!file) {
    // First run: a brand-new identity.
    const pair = generateEd25519();
    priv = pair.privateKeyPem;
    setSecret(home, SECRET, priv);
    const st = x25519Generate();
    setSecret(home, STATIC_SECRET, st.privateKey.toString("hex"));
    file = {
      environmentId: randomUUID(),
      serverId: serverIdOf(pair.publicKey),
      publicKey: pair.publicKey,
      staticKey: st.publicKey.toString("base64url"),
      name: name ?? hostname(),
      createdAt: Date.now(),
      keyVersion: 1,
    };
    writeAtomic(fileOf(home), JSON.stringify(file, null, 2));
  }
  // Upgrade an identity made before protocol v2: add the Noise static key and the derived id, keep everything else.
  let staticHex = getSecret(home, STATIC_SECRET);
  if (!staticHex || !file.staticKey) {
    const st = x25519Generate();
    staticHex = st.privateKey.toString("hex");
    setSecret(home, STATIC_SECRET, staticHex);
    file = { ...file, staticKey: st.publicKey.toString("base64url") };
  }
  if (file.serverId !== serverIdOf(file.publicKey)) file = { ...file, serverId: serverIdOf(file.publicKey) };
  writeAtomic(fileOf(home), JSON.stringify(file, null, 2));

  const current = file;
  const pem = priv!;
  const noise: KeyPair = x25519FromPrivate(Buffer.from(staticHex, "hex"));
  if (noise.publicKey.toString("base64url") !== current.staticKey) {
    // The stored public half doesn't match the secret: trust the secret, fix the file.
    current.staticKey = noise.publicKey.toString("base64url");
    writeAtomic(fileOf(home), JSON.stringify(current, null, 2));
  }
  const serverId = serverIdOf(current.publicKey);
  return {
    get file() {
      return current;
    },
    serverId,
    fingerprint: fingerprintOf(current.publicKey),
    displayFingerprint: displayFingerprint(current.publicKey),
    sign: (m) => signMessage(pem, m),
    verify: (m, s) => verifyMessage(current.publicKey, m, s),
    session: () => ({
      role: "server",
      id: serverId,
      edPub: current.publicKey,
      static: noise,
      name: current.name,
      sign: (m: Buffer) => signMessage(pem, m),
    }),
  };
}

/**
 * Explicitly replace this server's identity (`melon-service auth reset`). The old keys are deleted; the new server has a new
 * id, so no client follows it silently — each must re-verify (SSH bootstrap, an admin invitation).
 */
export function resetIdentity(home: string, name?: string): EnvironmentIdentityStore {
  deleteSecret(home, SECRET);
  deleteSecret(home, STATIC_SECRET);
  try {
    writeFileSync(fileOf(home), "");
  } catch {
    /* missing is fine */
  }
  return loadOrCreateIdentity(home, name);
}

/** Remove the identity (tests). */
export function destroyIdentity(home: string): void {
  deleteSecret(home, SECRET);
  deleteSecret(home, STATIC_SECRET);
  try {
    writeFileSync(fileOf(home), "");
  } catch {
    /* ignore */
  }
}

export const runtimeFacts = (): { platform: string; arch: string } => ({ platform: platform(), arch: arch() });
