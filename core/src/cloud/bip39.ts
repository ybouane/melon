/**
 * The recovery key `R` (32 bytes) as 24 BIP-39 English words: 256 bits of entropy + an 8-bit checksum (the first byte of
 * SHA-256(R)), split into 24 groups of 11 bits (docs/SYNC-E2E.md §4). Same mapping as the Swift package (RecoveryWords.swift).
 */
import { createHash, randomBytes } from "node:crypto";
import { BIP39_ENGLISH } from "./bip39-words.js";

export class RecoveryWordsError extends Error {
  constructor(
    readonly kind: "wrongCount" | "unknownWord" | "badChecksum",
    message: string,
  ) {
    super(message);
    this.name = "RecoveryWordsError";
  }
}

export const newRecoveryKey = (): Buffer => randomBytes(32);

export function recoveryWords(key: Buffer): string[] {
  if (key.length !== 32) throw new Error("recovery key must be 32 bytes");
  const bytes = Buffer.concat([key, createHash("sha256").update(key).digest().subarray(0, 1)]);
  return Array.from({ length: 24 }, (_, w) => {
    let idx = 0;
    for (let b = 0; b < 11; b++) {
      const bit = w * 11 + b;
      idx = (idx << 1) | ((bytes[bit >> 3]! >> (7 - (bit % 8))) & 1);
    }
    return BIP39_ENGLISH[idx]!;
  });
}

const byWord = new Map(BIP39_ENGLISH.map((w, i) => [w, i]));
const byPrefix = new Map<string, number>();
BIP39_ENGLISH.forEach((w, i) => {
  if (!byPrefix.has(w.slice(0, 4))) byPrefix.set(w.slice(0, 4), i);
});

function wordIndex(w: string): number | null {
  const exact = byWord.get(w);
  if (exact !== undefined) return exact;
  if (w.length < 4) return null;
  const i = byPrefix.get(w.slice(0, 4));
  return i !== undefined && BIP39_ENGLISH[i]!.startsWith(w) ? i : null;
}

/** The recovery key behind typed words: any whitespace, any case, a word may be cut to its first 4+ letters. */
export function parseRecoveryWords(words: string): Buffer {
  const typed = words.toLowerCase().split(/\s+/).filter(Boolean);
  const indices: number[] = [];
  for (const [i, w] of typed.entries()) {
    const idx = wordIndex(w);
    if (idx === null) throw new RecoveryWordsError("unknownWord", `Word ${i + 1} (“${w}”) isn't a recovery-key word. Check its spelling.`);
    indices.push(idx);
  }
  if (typed.length !== 24) throw new RecoveryWordsError("wrongCount", `A recovery key has 24 words; you entered ${typed.length}.`);
  const bytes = Buffer.alloc(33);
  indices.forEach((idx, w) => {
    for (let b = 0; b < 11; b++) {
      if ((idx >> (10 - b)) & 1) {
        const bit = w * 11 + b;
        bytes[bit >> 3]! |= 1 << (7 - (bit % 8));
      }
    }
  });
  const key = bytes.subarray(0, 32);
  if (createHash("sha256").update(key).digest()[0] !== bytes[32]) {
    throw new RecoveryWordsError("badChecksum", "These 24 words don't form a valid recovery key. One of them is probably wrong or out of order.");
  }
  return Buffer.from(key);
}
