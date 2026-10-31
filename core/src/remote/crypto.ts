/** Small crypto helpers shared by the environment identity, device identity and token code (Ed25519 + SHA-256). */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as nodeSign,
  timingSafeEqual,
  verify as nodeVerify,
  type KeyObject,
} from "node:crypto";

export const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url");
export const fromB64u = (s: string): Buffer => Buffer.from(s, "base64url");
export const sha256hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

// RFC 8410 SPKI prefix for an Ed25519 public key: lets us convert raw 32-byte keys <-> KeyObject.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface Ed25519Pair {
  /** Raw 32-byte public key, base64url. */
  publicKey: string;
  /** PKCS#8 PEM private key. */
  privateKeyPem: string;
}

export function generateEd25519(): Ed25519Pair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: rawPublic(publicKey),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function rawPublic(key: KeyObject): string {
  const der = key.export({ type: "spki", format: "der" }) as Buffer;
  return b64u(der.subarray(der.length - 32));
}

export function publicKeyObject(raw: string): KeyObject {
  const bytes = fromB64u(raw);
  if (bytes.length !== 32) throw new Error("invalid ed25519 public key");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, bytes]), format: "der", type: "spki" });
}

export function signMessage(privateKeyPem: string, message: string | Buffer): string {
  return b64u(nodeSign(null, Buffer.from(message), createPrivateKey(privateKeyPem)));
}

export function verifyMessage(publicKeyRaw: string, message: string | Buffer, signature: string): boolean {
  try {
    return nodeVerify(null, Buffer.from(message), publicKeyObject(publicKeyRaw), fromB64u(signature));
  } catch {
    return false;
  }
}

/** Fingerprint = SHA-256 (hex) of the raw public key — what a user compares / a client pins. */
export const fingerprintOf = (publicKeyRaw: string): string => sha256hex(fromB64u(publicKeyRaw));

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
