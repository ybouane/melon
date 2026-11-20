/**
 * ChaCha20-Poly1305 (RFC 8439) seal/open, the AEAD of Noise, HPKE and the vault. Node's OpenSSL has it as a cipher;
 * Bun's BoringSSL doesn't expose it through createCipheriv, so there it falls back to @noble/ciphers (audited, pure JS).
 * Same bytes either way (core/test/noise.test.ts, hpke.test.ts and vault.test.ts check published vectors).
 */
import { createCipheriv, createDecipheriv, getCiphers } from "node:crypto";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

const TAG = 16;
const NATIVE = getCiphers().includes("chacha20-poly1305") && !process.env.MELON_FORCE_JS_AEAD;

/** Which implementation this process uses ("node" = OpenSSL, "noble" = JS), for `melon-service doctor`. */
export const AEAD_IMPL: "node" | "noble" = NATIVE ? "node" : "noble";

/** ciphertext ‖ 16-byte tag */
export function chachaSeal(key: Buffer, nonce: Buffer, aad: Buffer, pt: Buffer): Buffer {
  if (NATIVE) {
    const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
    c.setAAD(aad, { plaintextLength: pt.length });
    return Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
  }
  return Buffer.from(chacha20poly1305(key, nonce, aad).encrypt(pt));
}

/** Throws on a short input or a failed authentication. */
export function chachaOpen(key: Buffer, nonce: Buffer, aad: Buffer, ct: Buffer): Buffer {
  if (ct.length < TAG) throw new Error("aead: ciphertext too short");
  if (NATIVE) {
    const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
    d.setAAD(aad, { plaintextLength: ct.length - TAG });
    d.setAuthTag(ct.subarray(ct.length - TAG));
    return Buffer.concat([d.update(ct.subarray(0, ct.length - TAG)), d.final()]);
  }
  return Buffer.from(chacha20poly1305(key, nonce, aad).decrypt(ct));
}
