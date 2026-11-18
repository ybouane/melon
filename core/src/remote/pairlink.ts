/**
 * `melon://pair?v=2&s=<serverId>&k=<edPub>&i=<invite id>&c=<secret>&u=<url>…&n=<name>` (docs/REMOTE-PROTOCOL.md §6): the
 * QR / link a device uses to pair with a Melon Server without any cloud. The same link (or one without `i`/`c`) also
 * carries fresh addresses for "Update server address": the identity in it must match the pinned one.
 */
import { RpcError } from "@melon/rpc-protocol";
import { fromB64u } from "./crypto.js";
import { serverIdOf } from "../secure/session.js";

export interface PairLink {
  serverId: string;
  edPub: string;
  name?: string;
  urls: string[];
  invite?: { id: string; secret: Buffer };
}

export function parsePairLink(link: string): PairLink {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    throw new RpcError("invalid_params", "that isn't a Melon pairing link");
  }
  if (u.protocol !== "melon:" || (u.hostname !== "pair" && u.pathname.replace(/^\/+/, "") !== "pair"))
    throw new RpcError("invalid_params", "that isn't a Melon pairing link");
  if (u.searchParams.get("v") !== "2") throw new RpcError("version_mismatch", "this link is from an older Melon; create a new one");
  const serverId = u.searchParams.get("s") ?? "";
  const edPub = u.searchParams.get("k") ?? "";
  let keyOk = false;
  try {
    keyOk = fromB64u(edPub).length === 32;
  } catch {
    keyOk = false;
  }
  // The id is derived from the key: a link whose two halves disagree was tampered with.
  if (!keyOk || serverIdOf(edPub) !== serverId) throw new RpcError("invalid_params", "the link's server identity is inconsistent");
  const urls = u.searchParams.getAll("u").filter((x) => /^wss?:\/\//.test(x));
  const id = u.searchParams.get("i");
  const c = u.searchParams.get("c");
  let invite: PairLink["invite"];
  if (id && c) {
    const secret = fromB64u(c);
    if (secret.length !== 16) throw new RpcError("invalid_params", "the link's invitation is malformed");
    invite = { id, secret };
  }
  return { serverId, edPub, name: u.searchParams.get("n") ?? undefined, urls, invite };
}
