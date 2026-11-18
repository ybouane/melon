/**
 * HPKE (RFC 9180), base mode, single-shot, suite DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / ChaCha20-Poly1305
 * (kem 0x0020, kdf 0x0001, aead 0x0003). Seals access grants and other small records to a device's X25519 encryption key
 * so Melon Cloud only ever stores ciphertext (docs/REMOTE-PROTOCOL.md §8). Melon Mobile uses CryptoKit's own `HPKE` with
 * the same suite; this file follows the RFC step by step and is checked against its published vectors (core/test/hpke.test.ts).
 */
import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import { x25519, x25519FromPrivate, x25519Generate, type KeyPair } from "./noise.js";

const KEM_ID = 0x0020;
const KDF_ID = 0x0001;
const AEAD_ID = 0x0003;
const NK = 32;
const NN = 12;
const NT = 16;

const i2osp = (n: number, len: number) => {
  const b = Buffer.alloc(len);
  b.writeUIntBE(n, 0, len);
  return b;
};
const KEM_SUITE = Buffer.concat([Buffer.from("KEM"), i2osp(KEM_ID, 2)]);
const HPKE_SUITE = Buffer.concat([Buffer.from("HPKE"), i2osp(KEM_ID, 2), i2osp(KDF_ID, 2), i2osp(AEAD_ID, 2)]);

const extract = (salt: Buffer, ikm: Buffer) => createHmac("sha256", salt).update(ikm).digest();
function expand(prk: Buffer, info: Buffer, len: number): Buffer {
  const out: Buffer[] = [];
  let t = Buffer.alloc(0);
  for (let i = 1; Buffer.concat(out).length < len; i++) {
    t = createHmac("sha256", prk).update(Buffer.concat([t, info, Buffer.from([i])])).digest();
    out.push(t);
  }
  return Buffer.concat(out).subarray(0, len);
}
const labeledExtract = (suite: Buffer, salt: Buffer, label: string, ikm: Buffer) =>
  extract(salt, Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), ikm]));
const labeledExpand = (suite: Buffer, prk: Buffer, label: string, info: Buffer, len: number) =>
  expand(prk, Buffer.concat([i2osp(len, 2), Buffer.from("HPKE-v1"), suite, Buffer.from(label), info]), len);

function encapWith(pkR: Buffer, eph: KeyPair): { shared: Buffer; enc: Buffer } {
  const dh = x25519(eph.privateKey, pkR);
  const kemContext = Buffer.concat([eph.publicKey, pkR]);
  const eaePrk = labeledExtract(KEM_SUITE, Buffer.alloc(0), "eae_prk", dh);
  return { shared: labeledExpand(KEM_SUITE, eaePrk, "shared_secret", kemContext, 32), enc: Buffer.from(eph.publicKey) };
}

function decap(enc: Buffer, skR: KeyPair): Buffer {
  const dh = x25519(skR.privateKey, enc);
  const kemContext = Buffer.concat([enc, skR.publicKey]);
  const eaePrk = labeledExtract(KEM_SUITE, Buffer.alloc(0), "eae_prk", dh);
  return labeledExpand(KEM_SUITE, eaePrk, "shared_secret", kemContext, 32);
}

/** KeySchedule for mode_base (no PSK). */
export function keySchedule(shared: Buffer, info: Buffer): { key: Buffer; baseNonce: Buffer } {
  const pskIdHash = labeledExtract(HPKE_SUITE, Buffer.alloc(0), "psk_id_hash", Buffer.alloc(0));
  const infoHash = labeledExtract(HPKE_SUITE, Buffer.alloc(0), "info_hash", info);
  const ctx = Buffer.concat([Buffer.from([0x00]), pskIdHash, infoHash]);
  const secret = labeledExtract(HPKE_SUITE, shared, "secret", Buffer.alloc(0));
  return { key: labeledExpand(HPKE_SUITE, secret, "key", ctx, NK), baseNonce: labeledExpand(HPKE_SUITE, secret, "base_nonce", ctx, NN) };
}

function nonceFor(base: Buffer, seq: number): Buffer {
  const n = Buffer.from(base);
  const s = Buffer.alloc(NN);
  s.writeBigUInt64BE(BigInt(seq), NN - 8);
  for (let i = 0; i < NN; i++) n[i]! ^= s[i]!;
  return n;
}

function aeadSeal(key: Buffer, nonce: Buffer, aad: Buffer, pt: Buffer): Buffer {
  const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: NT });
  c.setAAD(aad, { plaintextLength: pt.length });
  return Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
}
function aeadOpen(key: Buffer, nonce: Buffer, aad: Buffer, ct: Buffer): Buffer {
  if (ct.length < NT) throw new Error("hpke: ciphertext too short");
  const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: NT });
  d.setAAD(aad, { plaintextLength: ct.length - NT });
  d.setAuthTag(ct.subarray(ct.length - NT));
  try {
    return Buffer.concat([d.update(ct.subarray(0, ct.length - NT)), d.final()]);
  } catch {
    throw new Error("hpke: open failed");
  }
}

/** A sealing context (seq-numbered, as in RFC 9180 §5.2). Exposed for the test vectors' multi-message encryptions. */
export function setupBaseS(pkR: Buffer, info: Buffer, eph?: KeyPair) {
  const { shared, enc } = encapWith(pkR, eph ?? x25519Generate());
  const { key, baseNonce } = keySchedule(shared, info);
  let seq = 0;
  return { enc, seal: (aad: Buffer, pt: Buffer) => aeadSeal(key, nonceFor(baseNonce, seq++), aad, pt) };
}

export function setupBaseR(enc: Buffer, skR: Buffer, info: Buffer) {
  const { key, baseNonce } = keySchedule(decap(enc, x25519FromPrivate(skR)), info);
  let seq = 0;
  return { open: (aad: Buffer, ct: Buffer) => aeadOpen(key, nonceFor(baseNonce, seq++), aad, ct) };
}

/** Single-shot seal: returns `enc ‖ ciphertext` as one buffer (enc is the fixed 32-byte X25519 public key). */
export function seal(pkR: Buffer, info: string, plaintext: Buffer, aad = Buffer.alloc(0)): Buffer {
  const s = setupBaseS(pkR, Buffer.from(info));
  return Buffer.concat([s.enc, s.seal(aad, plaintext)]);
}

export function open(skR: Buffer, info: string, sealed: Buffer, aad = Buffer.alloc(0)): Buffer {
  if (sealed.length < 32 + NT) throw new Error("hpke: sealed box too short");
  return setupBaseR(sealed.subarray(0, 32), skR, Buffer.from(info)).open(aad, sealed.subarray(32));
}
