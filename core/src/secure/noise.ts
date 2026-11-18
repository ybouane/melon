/**
 * Noise Protocol Framework (revision 34), `Noise_XX_25519_ChaChaPoly_SHA256`: the authenticated key exchange under every
 * Melon client ↔ Melon Server session (docs/MELON-REMOTE.md, "Secure session").
 *
 * Only the framework's state machines live here (CipherState / SymmetricState / HandshakeState, spec §5); every primitive
 * is Node's own crypto (OpenSSL): X25519, ChaCha20-Poly1305 (IETF, 96-bit nonce), SHA-256, HMAC. Nothing is invented: the
 * code follows the spec section by section and is checked byte-for-byte against the published Noise test vectors
 * (core/test/noise.test.ts) and against the Swift implementation in MelonKit, which follows the same spec.
 *
 * XX gives mutual authentication with both static keys sent encrypted (identity hiding against passive observers) and
 * forward secrecy from the ephemeral-ephemeral exchange. Melon binds its long-term Ed25519 identities to the session by
 * signing the handshake hash inside the handshake payloads (see secure/session.ts); the Noise static keys are per-identity
 * X25519 keys.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from "node:crypto";

export const DHLEN = 32;
const HASHLEN = 32;
const TAGLEN = 16;
/** Noise caps every message at 65535 bytes. */
export const MAX_MESSAGE = 65535;
/** n = 2^64-1 is reserved; we rekey far earlier (secure/session.ts). */
const MAX_NONCE = 0xffff_ffff_ffff_fffen;

export class NoiseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoiseError";
  }
}

// --- X25519 (RFC 7748) over raw 32-byte keys ---------------------------------------------------------------------------

const X25519_SPKI = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");

export interface KeyPair {
  publicKey: Buffer;
  privateKey: Buffer;
}

function privKey(raw: Buffer): KeyObject {
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8, raw]), format: "der", type: "pkcs8" });
}
function pubKey(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI, raw]), format: "der", type: "spki" });
}

export function x25519Generate(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32) as Buffer,
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32) as Buffer,
  };
}

/** The key pair for a raw private key (clamping is X25519's own, so any 32 random bytes are valid). */
export function x25519FromPrivate(priv: Buffer): KeyPair {
  if (priv.length !== 32) throw new NoiseError("bad X25519 private key");
  const k = privKey(priv);
  return { privateKey: Buffer.from(priv), publicKey: createPublicKey(k).export({ format: "der", type: "spki" }).subarray(-32) as Buffer };
}

export function x25519(priv: Buffer, pub: Buffer): Buffer {
  if (pub.length !== 32) throw new NoiseError("bad X25519 public key");
  let out: Buffer;
  try {
    out = diffieHellman({ privateKey: privKey(priv), publicKey: pubKey(pub) });
  } catch {
    // OpenSSL itself refuses low-order points ("failed during derivation").
    throw new NoiseError("invalid public key");
  }
  // An all-zero result means a low-order public key: refuse it rather than continue with a known secret.
  if (out.every((b) => b === 0)) throw new NoiseError("invalid public key");
  return out;
}

// --- Hash / HKDF (§4.3) ---------------------------------------------------------------------------------------------------

function sha256(...parts: Buffer[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}
function hmac(key: Buffer, ...parts: Buffer[]): Buffer {
  const h = createHmac("sha256", key);
  for (const p of parts) h.update(p);
  return h.digest();
}
function hkdf(chainingKey: Buffer, ikm: Buffer, outputs: 2 | 3): Buffer[] {
  const temp = hmac(chainingKey, ikm);
  const o1 = hmac(temp, Buffer.from([1]));
  const o2 = hmac(temp, o1, Buffer.from([2]));
  if (outputs === 2) return [o1, o2];
  return [o1, o2, hmac(temp, o2, Buffer.from([3]))];
}

// --- CipherState (§5.1) ---------------------------------------------------------------------------------------------------

function nonceBytes(n: bigint): Buffer {
  const b = Buffer.alloc(12);
  b.writeBigUInt64LE(n, 4);
  return b;
}

function encryptWithAd(k: Buffer, n: bigint, ad: Buffer, plaintext: Buffer): Buffer {
  const c = createCipheriv("chacha20-poly1305", k, nonceBytes(n), { authTagLength: TAGLEN });
  c.setAAD(ad, { plaintextLength: plaintext.length });
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}

function decryptWithAd(k: Buffer, n: bigint, ad: Buffer, ciphertext: Buffer): Buffer {
  if (ciphertext.length < TAGLEN) throw new NoiseError("message too short");
  const d = createDecipheriv("chacha20-poly1305", k, nonceBytes(n), { authTagLength: TAGLEN });
  d.setAAD(ad, { plaintextLength: ciphertext.length - TAGLEN });
  d.setAuthTag(ciphertext.subarray(ciphertext.length - TAGLEN));
  try {
    return Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - TAGLEN)), d.final()]);
  } catch {
    throw new NoiseError("decryption failed");
  }
}

export class CipherState {
  private k: Buffer | null = null;
  private n = 0n;

  initializeKey(key: Buffer | null): void {
    this.k = key ? Buffer.from(key) : null;
    this.n = 0n;
  }
  hasKey(): boolean {
    return this.k !== null;
  }
  /** Messages sent/received with the current key (for rekey policy). */
  get nonce(): bigint {
    return this.n;
  }
  encryptWithAd(ad: Buffer, plaintext: Buffer): Buffer {
    if (!this.k) return Buffer.from(plaintext);
    if (this.n > MAX_NONCE) throw new NoiseError("nonce exhausted");
    const out = encryptWithAd(this.k, this.n, ad, plaintext);
    this.n++;
    return out;
  }
  /** Fails (and leaves n unchanged) on a forged, reordered or replayed message: every nonce is used exactly once, in order. */
  decryptWithAd(ad: Buffer, ciphertext: Buffer): Buffer {
    if (!this.k) return Buffer.from(ciphertext);
    if (this.n > MAX_NONCE) throw new NoiseError("nonce exhausted");
    const out = decryptWithAd(this.k, this.n, ad, ciphertext);
    this.n++;
    return out;
  }
  /** §11.3 Rekey: k = ENCRYPT(k, 2^64-1, zerolen, zeros)[0:32]. Nonce continues. */
  rekey(): void {
    if (!this.k) return;
    this.k = encryptWithAd(this.k, 0xffff_ffff_ffff_ffffn, Buffer.alloc(0), Buffer.alloc(32)).subarray(0, 32);
  }
  /** Wipe the key from this object (best effort; JS can't guarantee zeroization of copies). */
  destroy(): void {
    this.k?.fill(0);
    this.k = null;
  }
}

// --- SymmetricState (§5.2) ------------------------------------------------------------------------------------------------

class SymmetricState {
  cs = new CipherState();
  ck: Buffer;
  h: Buffer;

  constructor(protocolName: string) {
    const name = Buffer.from(protocolName, "utf8");
    this.h = name.length <= HASHLEN ? Buffer.concat([name, Buffer.alloc(HASHLEN - name.length)]) : sha256(name);
    this.ck = Buffer.from(this.h);
  }
  mixKey(ikm: Buffer): void {
    const [ck, tempK] = hkdf(this.ck, ikm, 2);
    this.ck = ck!;
    this.cs.initializeKey(tempK!);
  }
  mixHash(data: Buffer): void {
    this.h = sha256(this.h, data);
  }
  encryptAndHash(plaintext: Buffer): Buffer {
    const c = this.cs.encryptWithAd(this.h, plaintext);
    this.mixHash(c);
    return c;
  }
  decryptAndHash(ciphertext: Buffer): Buffer {
    const p = this.cs.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return p;
  }
  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf(this.ck, Buffer.alloc(0), 2);
    const c1 = new CipherState();
    const c2 = new CipherState();
    c1.initializeKey(k1!);
    c2.initializeKey(k2!);
    return [c1, c2];
  }
}

// --- HandshakeState for XX (§5.3, §7.5) ------------------------------------------------------------------------------------

type Token = "e" | "s" | "ee" | "es" | "se" | "ss";
/** XX:  -> e  /  <- e, ee, s, es  /  -> s, se */
const XX: Token[][] = [["e"], ["e", "ee", "s", "es"], ["s", "se"]];
export const PROTOCOL_XX = "Noise_XX_25519_ChaChaPoly_SHA256";

export interface HandshakeResult {
  /** Cipher for messages this side sends / receives. */
  send: CipherState;
  recv: CipherState;
  /** The final handshake hash: a unique, unpredictable id of this session (channel binding). */
  handshakeHash: Buffer;
  /** The peer's static X25519 public key (authenticated by the handshake). */
  remoteStatic: Buffer;
}

export class XXHandshake {
  private ss: SymmetricState;
  private e: KeyPair | null;
  private re: Buffer | null = null;
  private rs: Buffer | null = null;
  private step = 0;

  /**
   * @param ephemeral fixed ephemeral key (test vectors only); a fresh one is generated otherwise.
   */
  constructor(
    readonly initiator: boolean,
    private readonly s: KeyPair,
    prologue: Buffer,
    ephemeral?: KeyPair,
  ) {
    this.ss = new SymmetricState(PROTOCOL_XX);
    this.ss.mixHash(prologue);
    this.e = ephemeral ?? null;
  }

  /** The current handshake hash: what a party signs to bind its long-term identity to this exact session so far. */
  get hash(): Buffer {
    return Buffer.from(this.ss.h);
  }

  get remoteStatic(): Buffer | null {
    return this.rs;
  }

  /** Whose turn: true when this side writes the next message. */
  get myTurn(): boolean {
    return (this.step % 2 === 0) === this.initiator;
  }

  get done(): boolean {
    return this.step >= XX.length;
  }

  writeMessage(payload: Buffer): Buffer {
    if (this.done || !this.myTurn) throw new NoiseError("out of turn");
    const out: Buffer[] = [];
    for (const t of XX[this.step]!) {
      switch (t) {
        case "e":
          this.e ??= x25519Generate();
          out.push(this.e.publicKey);
          this.ss.mixHash(this.e.publicKey);
          break;
        case "s":
          out.push(this.ss.encryptAndHash(this.s.publicKey));
          break;
        default:
          this.ss.mixKey(this.dh(t));
      }
    }
    out.push(this.ss.encryptAndHash(payload));
    this.step++;
    const msg = Buffer.concat(out);
    if (msg.length > MAX_MESSAGE) throw new NoiseError("message too long");
    return msg;
  }

  readMessage(message: Buffer): Buffer {
    if (this.done || this.myTurn) throw new NoiseError("out of turn");
    if (message.length > MAX_MESSAGE) throw new NoiseError("message too long");
    let off = 0;
    for (const t of XX[this.step]!) {
      switch (t) {
        case "e": {
          if (message.length - off < DHLEN) throw new NoiseError("message too short");
          this.re = message.subarray(off, off + DHLEN);
          off += DHLEN;
          this.ss.mixHash(this.re);
          break;
        }
        case "s": {
          const len = this.ss.cs.hasKey() ? DHLEN + TAGLEN : DHLEN;
          if (message.length - off < len) throw new NoiseError("message too short");
          this.rs = this.ss.decryptAndHash(message.subarray(off, off + len));
          off += len;
          break;
        }
        default:
          this.ss.mixKey(this.dh(t));
      }
    }
    const payload = this.ss.decryptAndHash(message.subarray(off));
    this.step++;
    return payload;
  }

  /** After the last message: the transport ciphers. Initiator sends with the first, responder with the second (§5.3). */
  finish(): HandshakeResult {
    if (!this.done || !this.rs) throw new NoiseError("handshake not complete");
    const [c1, c2] = this.ss.split();
    const result = {
      send: this.initiator ? c1 : c2,
      recv: this.initiator ? c2 : c1,
      handshakeHash: Buffer.from(this.ss.h),
      remoteStatic: Buffer.from(this.rs),
    };
    this.e?.privateKey.fill(0);
    this.e = null;
    return result;
  }

  private dh(t: Token): Buffer {
    const need = (v: Buffer | KeyPair | null, what: string) => {
      if (!v) throw new NoiseError(`missing ${what}`);
      return v;
    };
    // Per §7: "es" is DH(e, rs) for the initiator and DH(s, re) for the responder, and so on.
    switch (t) {
      case "ee":
        return x25519(need(this.e, "e").privateKey, need(this.re, "re") as Buffer);
      case "es":
        return this.initiator
          ? x25519(need(this.e, "e").privateKey, need(this.rs, "rs") as Buffer)
          : x25519(this.s.privateKey, need(this.re, "re") as Buffer);
      case "se":
        return this.initiator
          ? x25519(this.s.privateKey, need(this.re, "re") as Buffer)
          : x25519(need(this.e, "e").privateKey, need(this.rs, "rs") as Buffer);
      case "ss":
        return x25519(this.s.privateKey, need(this.rs, "rs") as Buffer);
      default:
        throw new NoiseError(`bad token ${t}`);
    }
  }
}
