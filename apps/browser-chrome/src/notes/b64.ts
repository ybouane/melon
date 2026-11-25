/** Base64 for Yjs update bytes (standard alphabet, padded), the encoding every notes host speaks (docs/NOTES.md). */

export function toB64(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

export function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * A Yjs update that changes nothing (no structs, empty delete set): what a Markdown-only push carries, since
 * `notes.push` always takes an update. Hosts may recognise it (`isEmptyUpdate`) and skip storing or syncing it.
 */
export const EMPTY_UPDATE = "AAA=";

export function isEmptyUpdate(b64: string): boolean {
  return b64 === EMPTY_UPDATE || b64 === "";
}
