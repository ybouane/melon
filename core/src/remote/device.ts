/**
 * This installation's device identity (docs/REMOTE-PROTOCOL.md §1): an Ed25519 signing key (who I am), an X25519 Noise
 * static key (the session key the Ed25519 key certifies), an X25519 encryption key (HPKE recipient for access grants sent
 * through Melon Cloud) and a random device id. Private keys live in Melon's secret store (macOS Keychain-backed master key
 * when the shell vends one) and are never uploaded or synced: every installation is authorized on its own and can be
 * revoked on its own.
 *
 * If the keys are lost (the secret store was wiped), a new identity is created — a device has no other way forward — but
 * it is NOT silent: `regenerated` carries the old public key and when it happened, so the client can tell the person
 * that servers paired with the old key will refuse it until it pairs again (over SSH it does this by itself).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import { generateEd25519, signMessage } from "./crypto.js";
import { getSecret, secretsLocked, setSecret as storeSecret } from "../secrets-store.js";
import { logWarn } from "../log.js";
import { x25519FromPrivate, x25519Generate, type KeyPair } from "../secure/noise.js";
import type { SessionIdentity } from "../secure/session.js";

export interface DeviceIdentity {
  /** Random, bound to the keys by the static certificate. */
  id: string;
  name: string;
  platform: string;
  /** Ed25519 public key, raw base64url. */
  publicKey: string;
  /** X25519 encryption public key, raw base64url. */
  encPublicKey: string;
  sign(message: string | Buffer): string;
  /** Open an HPKE box sealed to this device (access grants). */
  encPrivateKey(): Buffer;
  session(): SessionIdentity & { name: string; platform: string; encPub: string };
  /** Set when the keys had to be recreated this run. */
  regenerated?: { previousPublicKey: string; at: number };
}

interface DeviceFile {
  id: string;
  name: string;
  publicKey: string;
  encPublicKey?: string;
  staticPublicKey?: string;
}

const SECRET = "melon.device.privateKey";
const STATIC = "melon.device.noiseStatic";
const ENC = "melon.device.encKey";

export function loadOrCreateDevice(home: string, name?: string): DeviceIdentity {
  const dir = join(home, "environment");
  const f = join(dir, "device.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let meta: DeviceFile | null = null;
  try {
    if (existsSync(f)) meta = JSON.parse(readFileSync(f, "utf8")) as DeviceFile;
  } catch {
    meta = null;
  }
  let priv = getSecret(home, SECRET);
  // Saved with another master key than this process has: the keys are there, just not readable here. Nothing is
  // written or replaced (a new identity would break every server paired with this Mac); this run uses
  // throwaway keys that pair with nothing.
  const locked = secretsLocked(home);
  if (locked) logWarn("device", "device keys are saved with another secret key: using temporary keys for this run, replacing nothing");
  const setSecret = (h: string, n: string, v: string): void => {
    if (!locked) storeSecret(h, n, v);
  };
  let regenerated: DeviceIdentity["regenerated"];
  if (!meta || !priv) {
    if (meta && !priv && !locked) {
      regenerated = { previousPublicKey: meta.publicKey, at: Date.now() };
      logWarn("device", "device key unreadable: created a new device identity; servers paired with the old one must pair again");
    }
    const pair = generateEd25519();
    priv = pair.privateKeyPem;
    setSecret(home, SECRET, priv);
    meta = { name: meta?.name ?? name ?? hostname(), publicKey: pair.publicKey, id: randomBytes(16).toString("base64url") };
  }
  let st = getSecret(home, STATIC);
  if (!st || regenerated) {
    st = x25519Generate().privateKey.toString("hex");
    setSecret(home, STATIC, st);
  }
  let enc = getSecret(home, ENC);
  if (!enc || regenerated) {
    enc = x25519Generate().privateKey.toString("hex");
    setSecret(home, ENC, enc);
  }
  const noise: KeyPair = x25519FromPrivate(Buffer.from(st, "hex"));
  const encPair: KeyPair = x25519FromPrivate(Buffer.from(enc, "hex"));
  const next: DeviceFile = {
    ...meta,
    staticPublicKey: noise.publicKey.toString("base64url"),
    encPublicKey: encPair.publicKey.toString("base64url"),
  };
  if (!locked && (JSON.stringify(next) !== JSON.stringify(meta) || !existsSync(f))) {
    writeFileSync(`${f}.tmp`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
  }
  const pem = priv;
  const plat = platform();
  return {
    id: next.id,
    name: next.name,
    platform: plat,
    publicKey: next.publicKey,
    encPublicKey: next.encPublicKey!,
    sign: (m) => signMessage(pem, m),
    encPrivateKey: () => Buffer.from(encPair.privateKey),
    session: () => ({
      role: "device",
      id: next.id,
      edPub: next.publicKey,
      static: noise,
      name: next.name,
      platform: plat,
      encPub: next.encPublicKey!,
      sign: (m: Buffer) => signMessage(pem, m),
    }),
    regenerated,
  };
}
