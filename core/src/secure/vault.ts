/**
 * Vault v1 (docs/SYNC-E2E.md): the account keyring, record encryption, opaque record ids, device and recovery envelopes,
 * and encrypted server addresses. This is the Node reference: Melon Server uses the lease part; the rest is checked
 * byte-for-byte against the Swift package (packages/swift/MelonVault) through shared vectors (core/test/fixtures/vault-vectors.json).
 * Primitives from Node's crypto (OpenSSL): HKDF-SHA256, HMAC-SHA256, SHA-256, Ed25519; ChaCha20-Poly1305 from aead.ts (OpenSSL,
 * or @noble/ciphers under Bun); HPKE from hpke.ts.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign as nodeSign } from "node:crypto";
import { chachaOpen, chachaSeal } from "./aead.js";
import { open as hpkeOpen, seal as hpkeSeal } from "./hpke.js";
import { canon } from "./session.js";
import { x25519FromPrivate } from "./noise.js";

const SALT = Buffer.from("melon-vault/1");
export const hkdf = (ikm: Buffer, info: string, n = 32): Buffer => Buffer.from(hkdfSync("sha256", ikm, SALT, Buffer.from(info), n));

export interface Keyring {
  v: 1;
  epoch: number;
  keys: Record<string, string>;
  idKey: string;
  discoveryKey: string;
  accountId: string;
  /** X25519 public key derived from the recovery key: any device can re-seal the recovery envelope, only the words open it. */
  recoveryPublicKey: string;
}

/** The X25519 key pair the recovery key stands for: private = HKDF(R, "recovery"). */
export const recoveryKeyPair = (recoveryKey: Buffer) => x25519FromPrivate(hkdf(recoveryKey, "recovery"));

export function newKeyring(accountId: string, recoveryKey: Buffer): Keyring {
  return {
    v: 1,
    epoch: 1,
    keys: { "1": randomBytes(32).toString("base64url") },
    idKey: randomBytes(32).toString("base64url"),
    discoveryKey: randomBytes(32).toString("base64url"),
    accountId,
    recoveryPublicKey: recoveryKeyPair(recoveryKey).publicKey.toString("base64url"),
  };
}

/** A new recovery key: a new epoch too, so every device gets the keyring naming the new recovery public key. */
export function withNewRecovery(k: Keyring, recoveryKey: Buffer): Keyring {
  return { ...rotate(k), recoveryPublicKey: recoveryKeyPair(recoveryKey).publicKey.toString("base64url") };
}

/** A new epoch (after removing a device): a fresh account key; the id and discovery keys never change. */
export function rotate(k: Keyring): Keyring {
  const epoch = k.epoch + 1;
  return { ...k, epoch, keys: { ...k.keys, [String(epoch)]: randomBytes(32).toString("base64url") } };
}

const accountKey = (k: Keyring, e: number): Buffer | null => {
  const s = k.keys[String(e)];
  return s ? Buffer.from(s, "base64url") : null;
};
export const recordsKey = (k: Keyring, e: number): Buffer | null => {
  const ak = accountKey(k, e);
  return ak ? hkdf(ak, "records") : null;
};

function aeadSeal(key: Buffer, nonce: Buffer, aad: Buffer, pt: Buffer): Buffer {
  return chachaSeal(key, nonce, aad, pt);
}
function aeadOpen(key: Buffer, nonce: Buffer, aad: Buffer, ct: Buffer): Buffer | null {
  if (ct.length < 16 || nonce.length !== 12) return null;
  try {
    return chachaOpen(key, nonce, aad, ct);
  } catch {
    return null;
  }
}

// ── records ───────────────────────────────────────────────────────────────────────────────────────────

export interface SealedRecord {
  v: 2;
  e: number;
  n: string;
  c: string;
}

const recordAad = (collection: string, id: string, e: number) => Buffer.from(`melon-rec/1\n${collection}\n${id}\n${e}`);

export function sealRecord(k: Keyring, collection: string, id: string, data: unknown, nonce: Buffer = randomBytes(12)): SealedRecord {
  const key = recordsKey(k, k.epoch)!;
  const c = aeadSeal(key, nonce, recordAad(collection, id, k.epoch), Buffer.from(canon(data)));
  return { v: 2, e: k.epoch, n: nonce.toString("base64url"), c: c.toString("base64url") };
}

/** The record's data, or null when it can't be opened (unknown epoch, tampered, moved to another id). Never throws. */
export function openRecord(k: Keyring, collection: string, id: string, rec: unknown): unknown | null {
  const r = rec as SealedRecord;
  if (!r || r.v !== 2 || !Number.isSafeInteger(r.e) || typeof r.n !== "string" || typeof r.c !== "string") return null;
  const key = recordsKey(k, r.e);
  if (!key) return null;
  const pt = aeadOpen(key, Buffer.from(r.n, "base64url"), recordAad(collection, id, r.e), Buffer.from(r.c, "base64url"));
  if (!pt) return null;
  try {
    return JSON.parse(pt.toString("utf8"));
  } catch {
    return null;
  }
}

export const isSealed = (d: unknown): d is SealedRecord =>
  !!d && typeof d === "object" && (d as SealedRecord).v === 2 && typeof (d as SealedRecord).n === "string" && typeof (d as SealedRecord).c === "string";

/** Ids that would reveal content (a URL, an extension, a pref name) become keyed hashes. */
export const opaqueId = (k: Keyring, collection: string, naturalKey: string): string =>
  createHmac("sha256", Buffer.from(k.idKey, "base64url")).update(`${collection}\n${naturalKey}`).digest("base64url").slice(0, 32);

// ── envelopes ─────────────────────────────────────────────────────────────────────────────────────────

const envelopeAad = (accountId: string, deviceId: string, e: number) => Buffer.from(`${accountId}\n${deviceId}\n${e}`);

export function sealEnvelope(k: Keyring, deviceId: string, encPub: Buffer): string {
  return hpkeSeal(encPub, "melon-vault/1", Buffer.from(canon(k)), envelopeAad(k.accountId, deviceId, k.epoch)).toString("base64url");
}

export function openEnvelope(sealed: string, encPriv: Buffer, accountId: string, deviceId: string, epoch: number): Keyring | null {
  try {
    const k = JSON.parse(hpkeOpen(encPriv, "melon-vault/1", Buffer.from(sealed, "base64url"), envelopeAad(accountId, deviceId, epoch)).toString()) as Keyring;
    return k && k.v === 1 && k.epoch === epoch && k.accountId === accountId && typeof k.recoveryPublicKey === "string" ? k : null;
  } catch {
    return null;
  }
}

/** What the issuing device signs (Ed25519) for an envelope it made. */
export const envelopeStatement = (accountId: string, deviceId: string, epoch: number, sealed: string, issuer: string): string =>
  `melon-envelope/1\n${canon({ accountId, deviceId, epoch, sealedHash: createHash("sha256").update(Buffer.from(sealed, "base64url")).digest("base64url"), issuer })}`;

export interface SealedBox {
  e?: number;
  n: string;
  c: string;
}

const recoveryAad = (accountId: string, e: number) => Buffer.from(`${accountId}\n${e}`);

/** The recovery envelope: the keyring HPKE-sealed to its own `recoveryPublicKey` (info "melon-recovery/1"). */
export interface RecoveryBox {
  e: number;
  c: string;
}

export function sealRecovery(k: Keyring): RecoveryBox {
  const c = hpkeSeal(Buffer.from(k.recoveryPublicKey, "base64url"), "melon-recovery/1", Buffer.from(canon(k)), recoveryAad(k.accountId, k.epoch));
  return { e: k.epoch, c: c.toString("base64url") };
}

export function openRecovery(box: RecoveryBox, recoveryKey: Buffer, accountId: string): Keyring | null {
  try {
    const kp = recoveryKeyPair(recoveryKey);
    const k = JSON.parse(hpkeOpen(kp.privateKey, "melon-recovery/1", Buffer.from(box.c, "base64url"), recoveryAad(accountId, box.e)).toString()) as Keyring;
    return k.v === 1 && k.accountId === accountId && k.epoch === box.e && k.recoveryPublicKey === kp.publicKey.toString("base64url") ? k : null;
  } catch {
    return null;
  }
}

// ── server addresses ──────────────────────────────────────────────────────────────────────────────────

/** The one key a Melon Server gets for its own published addresses (never the keyring). */
export const leaseKey = (discoveryKey: Buffer, serverId: string): Buffer => hkdf(discoveryKey, `lease\n${serverId}`);

const leaseAad = (serverId: string, generation: number) => Buffer.from(`melon-lease/1\n${serverId}\n${generation}`);

/** Seal a lease box's content (`{urls, name}`, or a bare url list from older servers: endpoint.ts `sealLease`). */
export function sealLeaseUrls(key: Buffer, serverId: string, generation: number, urls: unknown, nonce: Buffer = randomBytes(12)): SealedBox {
  const c = aeadSeal(key, nonce, leaseAad(serverId, generation), Buffer.from(canon(urls)));
  return { n: nonce.toString("base64url"), c: c.toString("base64url") };
}

export function openLeaseUrls(key: Buffer, serverId: string, generation: number, box: SealedBox): unknown | null {
  const pt = aeadOpen(key, Buffer.from(box.n, "base64url"), leaseAad(serverId, generation), Buffer.from(box.c, "base64url"));
  if (!pt) return null;
  try {
    return JSON.parse(pt.toString());
  } catch {
    return null;
  }
}

// ── account access (docs/ACCOUNT-ACCESS.md) ───────────────────────────────────────────────────────────────

/** RFC 8410 PKCS#8 prefix for an Ed25519 private key from its 32-byte seed. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * The account access key for one server at one epoch: an Ed25519 key every device of the account can derive from the
 * keyring (seed = HKDF(AK[e], "access\n" ‖ serverId)). The server stores only its public key and admits a device that signs
 * its handshake with it. Null when the keyring lacks that epoch.
 */
export function accountAccessKey(k: Keyring, serverId: string, epoch = k.epoch): AccountAccessKey | null {
  const ak = k.keys[String(epoch)];
  if (!ak) return null;
  return accessKeyFromSeed(accountAccessSeed(Buffer.from(ak, "base64url"), serverId), epoch);
}

export interface AccountAccessKey {
  epoch: number;
  publicKey: string;
  sign(m: string | Buffer): string;
}

/** seed = HKDF(AK[e], "access\n" ‖ serverId, 32): what a device's shell hands its Core per server (never the keyring). */
export const accountAccessSeed = (accountKey: Buffer, serverId: string): Buffer => hkdf(accountKey, `access\n${serverId}`);

/** The Ed25519 account access key from its 32-byte seed. */
export function accessKeyFromSeed(seed: Buffer, epoch: number): AccountAccessKey {
  const priv = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
  return {
    epoch,
    publicKey: Buffer.from(spki.subarray(spki.length - 32)).toString("base64url"),
    sign: (m) => nodeSign(null, Buffer.from(m), priv).toString("base64url"),
  };
}

/** What an account device signs in ClientHello: bound to this handshake (h2) and this device key. */
export { accountProofMessage } from "./session.js";
