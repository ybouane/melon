/**
 * Attachments upload into the Space as soon as they're added (T3 shows each one's progress the same way), in pieces
 * through `fs.uploadChunk` so the composer can show how far along each is; sending then only waits for what's still
 * on its way. A Core without `fs.uploadChunk` (an older Melon Server) takes the file in one `fs.upload`.
 */

export interface UploadProgress {
  status: "uploading" | "done" | "failed";
  sent: number;
  total: number;
  error?: string;
}

/** Bytes per piece: small enough to show progress on a slow link, big enough not to crawl. */
export const CHUNK_BYTES = 192 * 1024;

type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>;

const unknownMethod = (e: unknown): boolean =>
  /no handler for method|unknown method|method not found/i.test(String((e as Error)?.message ?? e));

export function dataUrlBytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Where an attachment goes in the Space. */
export const attachmentPath = (name: string, now = Date.now()): string =>
  `.melon/attachments/${now}-${name.replace(/[^\w.-]/g, "_")}`;

/** Upload one attachment, reporting bytes sent as it goes. */
export async function uploadAttachment(
  call: Call,
  spaceId: string,
  path: string,
  dataUrl: string,
  onProgress: (sent: number, total: number) => void,
): Promise<void> {
  const bytes = dataUrlBytes(dataUrl);
  const total = bytes.length;
  onProgress(0, total);
  if (total > CHUNK_BYTES) {
    try {
      for (let offset = 0; offset < total; offset += CHUNK_BYTES) {
        const piece = bytes.subarray(offset, offset + CHUNK_BYTES);
        await call("fs.uploadChunk", {
          spaceId,
          path,
          dataBase64: toBase64(piece),
          offset,
          final: offset + piece.length >= total,
        });
        onProgress(offset + piece.length, total);
      }
      return;
    } catch (e) {
      if (!unknownMethod(e)) throw e;
    }
  }
  await call("fs.upload", { spaceId, path, dataBase64: toBase64(bytes) });
  onProgress(total, total);
}
