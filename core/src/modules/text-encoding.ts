/**
 * Text files as they are on disk. Most are UTF-8; a file that isn't (an old Windows or Latin-1 source, a UTF-16 export)
 * used to be read as UTF-8 with "�" for every byte that isn't, and saving it wrote those over the real letters. It is
 * read as what it is, and saved back as that.
 */
import { createHash } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";

export type TextEncoding = "utf8" | "utf16le" | "utf16be" | "windows-1252";

/** What windows-1252 has at 0x80-0x9f; the five bytes it leaves out stay the control characters they are in Latin-1. */
const HIGH =
  "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";

const swapped = (b: Buffer): Buffer => Buffer.from(b.subarray(0, b.length & ~1)).swap16();

export function detectEncoding(bytes: Buffer): TextEncoding {
  // UTF-16 says so in its first two bytes. (An odd number of bytes isn't UTF-16, whatever they are.)
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf16le";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf16be";
  }
  if (bytes.includes(0)) return "utf8"; // not text: the view shows it as binary
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "utf8";
  } catch {
    return "windows-1252";
  }
}

/** The file's text. A byte order mark stays its first character, so it is written back. */
export function decodeText(bytes: Buffer): string {
  switch (detectEncoding(bytes)) {
    case "utf16le":
      return bytes.toString("utf16le");
    case "utf16be":
      return swapped(bytes).toString("utf16le");
    case "windows-1252":
      return bytes.toString("latin1").replace(/[\x80-\x9f]/g, (c) => HIGH[c.charCodeAt(0) - 0x80]!);
    default:
      return bytes.toString("utf8");
  }
}

export function encodeText(text: string, encoding: TextEncoding): Buffer {
  if (encoding === "utf16le") return Buffer.from(text, "utf16le");
  if (encoding === "utf16be") return swapped(Buffer.from(text, "utf16le"));
  if (encoding === "utf8") return Buffer.from(text, "utf8");
  const out = Buffer.alloc(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const high = code >= 0x80 && (code < 0xa0 || code > 0xff) ? HIGH.indexOf(text[i]!) : -1;
    if (high >= 0) out[i] = 0x80 + high;
    else if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) out[i] = code;
    else
      throw new RpcError(
        "invalid_params",
        `This file is saved as Windows-1252 (Latin) text, which has no \u201c${String.fromCodePoint(text.codePointAt(i)!)}\u201d. Remove that character, or convert the file to UTF-8 first.`,
      );
  }
  return out;
}

/** Names what a file holds, so a save can tell that it is still what was opened. */
export const contentVersion = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("base64url");
