/**
 * The Mac `NoteHost`: the local app Core (docs/NOTES.md §4). `notes.open/push/close` over RPC, and the
 * `notes.update` event (filtered to this note, ignoring this editor's own pushes) for everyone else's changes.
 */
import type { MelonClient } from "@melon/client";
import type { NoteHost } from "./session.js";

export function randomId(len = 16): string {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = "";
  for (const b of bytes) s += abc[b % abc.length];
  return s;
}

export function createCoreNoteHost(
  client: MelonClient,
  opts: { openLink?: (url: string) => void } = {},
): NoteHost & {
  clientId: string;
} {
  const clientId = `web_${randomId()}`;
  let noteId: string | null = null;
  const host: NoteHost & { clientId: string } = {
    clientId,
    async open(id) {
      noteId = id;
      return client.call("notes.open", { id, clientId });
    },
    async push(update, markdown) {
      if (!noteId) throw new Error("note not open");
      await client.call(
        "notes.push",
        markdown === undefined ? { id: noteId, update, clientId } : { id: noteId, update, markdown, clientId },
      );
    },
    onRemote(cb) {
      return client.on("notes.update", (p) => {
        if (p.id === noteId && p.clientId !== clientId) cb(p.update);
      });
    },
    async close() {
      if (noteId) await client.call("notes.close", { id: noteId, clientId }).catch(() => {});
    },
  };
  if (opts.openLink) host.openLink = opts.openLink;
  return host;
}
