/** Keeping Files and the editor from losing what is on disk: what counts as UTF-8 text, and what may be replaced. */
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import { RpcError } from "@melon/rpc-protocol";

/** A file's text. `lossy`: it isn't UTF-8, so the text can't be written back. A byte order mark is kept. */
export function decodeText(bytes: Buffer): { content: string; lossy?: true } {
  try {
    return { content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { content: bytes.toString("utf8"), lossy: true };
  }
}

/** The character a lossy read puts where bytes weren't UTF-8. */
export const REPLACEMENT = "\uFFFD";

export const notUtf8 = (path: string): RpcError =>
  new RpcError("conflict", `“${basename(path)}” isn't UTF-8 text; saving it from here would damage it.`, { reason: "not-utf8" });

export const taken = (path: string): RpcError =>
  new RpcError("conflict", `“${basename(path)}” already exists.`, { reason: "exists" });

const stats = (path: string) =>
  lstat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  });

export async function refuseExisting(path: string): Promise<void> {
  if (await stats(path)) throw taken(path);
}

/** Before a rename: nothing else may be at `to`. The same file under another spelling (a case-only rename) may. */
export async function refuseReplacing(from: string, to: string): Promise<void> {
  const there = await stats(to);
  if (!there) return;
  const moving = await stats(from);
  // Some file systems give no file numbers (0): then only the spelling's case may differ.
  const same = !!moving && moving.dev === there.dev && moving.ino === there.ino && (moving.ino !== 0n || from.toLowerCase() === to.toLowerCase());
  if (!same) throw taken(to);
}
