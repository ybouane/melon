/** This machine's client-device identity: an Ed25519 key pair proving "I am the device you authorized". The private
 *  key lives in Melon's secret store (OS-keychain-backed master key when vended by the shell). */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { generateEd25519, signMessage } from "./crypto.js";
import { getSecret, setSecret } from "../secrets-store.js";

export interface DeviceIdentity {
  name: string;
  publicKey: string;
  sign(message: string): string;
}

const SECRET = "melon.device.privateKey";

export function loadOrCreateDevice(home: string, name?: string): DeviceIdentity {
  const dir = join(home, "environment");
  const f = join(dir, "device.json");
  let meta: { name: string; publicKey: string; id: string } | null = null;
  try {
    if (existsSync(f)) meta = JSON.parse(readFileSync(f, "utf8"));
  } catch {
    meta = null;
  }
  let priv = getSecret(home, SECRET);
  if (!meta || !priv) {
    const pair = generateEd25519();
    priv = pair.privateKeyPem;
    setSecret(home, SECRET, priv);
    meta = { name: name ?? hostname(), publicKey: pair.publicKey, id: randomUUID() };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(f, JSON.stringify(meta), { mode: 0o600 });
  }
  const pem = priv;
  return { name: meta.name, publicKey: meta.publicKey, sign: (m) => signMessage(pem, m) };
}
