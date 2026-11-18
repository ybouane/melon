/**
 * Signed endpoint leases (docs/REMOTE-PROTOCOL.md §7): how a Melon Server tells clients where it can be reached right now
 * (a Cloudflare Quick Tunnel URL, LAN addresses). The server signs every lease with its identity key; clients accept one
 * only if it verifies against the PINNED key, is unexpired, and isn't older than the newest they have seen. So any
 * discovery provider — Melon Cloud, a cache, a pasted link — can withhold an address but can't redirect a client to an
 * impostor or roll it back to a stale one. The Noise handshake still authenticates the server on every connection.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyMessage } from "./crypto.js";
import { canon, serverIdOf } from "../secure/session.js";

export type EndpointKind = "tunnel" | "direct";
export interface EndpointUrl {
  kind: EndpointKind;
  /** `wss://x.trycloudflare.com` / `ws://192.168.1.5:43117` (base URL; the client appends `/v2/connect`). */
  url: string;
}

export interface SignedServerEndpoint {
  v: 1;
  serverId: string;
  generation: number;
  issuedAt: number;
  expiresAt: number;
  urls: EndpointUrl[];
  sig: string;
}

export const LEASE_TTL_MS = 2 * 3600_000;
export const LEASE_REFRESH_MS = 30 * 60_000;

const leaseMessage = (l: Omit<SignedServerEndpoint, "sig">): string => `melon-endpoint/1\n${canon(l)}`;

export function signLease(
  sign: (m: string) => string,
  serverId: string,
  generation: number,
  urls: EndpointUrl[],
  now = Date.now(),
  ttlMs = LEASE_TTL_MS,
): SignedServerEndpoint {
  const body = { v: 1 as const, serverId, generation, issuedAt: now, expiresAt: now + ttlMs, urls };
  return { ...body, sig: sign(leaseMessage(body)) };
}

export type LeaseCheck =
  | { ok: true }
  | { ok: false; reason: "malformed" | "wrong-server" | "bad-signature" | "expired" | "stale" };

/**
 * Accept `lease` only if it is signed by `edPub` (the pinned key), names that key's server, is unexpired, and is not older
 * than `newest` (higher generation, or the same generation issued later).
 */
export function checkLease(
  lease: unknown,
  edPub: string,
  newest?: { generation: number; issuedAt: number },
  now = Date.now(),
): LeaseCheck {
  const l = lease as SignedServerEndpoint;
  if (
    !l ||
    l.v !== 1 ||
    typeof l.serverId !== "string" ||
    !Number.isSafeInteger(l.generation) ||
    typeof l.issuedAt !== "number" ||
    typeof l.expiresAt !== "number" ||
    !Array.isArray(l.urls) ||
    typeof l.sig !== "string" ||
    l.urls.some((u) => !u || (u.kind !== "tunnel" && u.kind !== "direct") || typeof u.url !== "string" || !/^wss?:\/\//.test(u.url))
  )
    return { ok: false, reason: "malformed" };
  if (l.serverId !== serverIdOf(edPub)) return { ok: false, reason: "wrong-server" };
  const { sig, ...body } = l;
  if (!verifyMessage(edPub, leaseMessage(body), sig)) return { ok: false, reason: "bad-signature" };
  if (l.expiresAt <= now || l.issuedAt > now + 5 * 60_000) return { ok: false, reason: "expired" };
  if (newest && (l.generation < newest.generation || (l.generation === newest.generation && l.issuedAt < newest.issuedAt)))
    return { ok: false, reason: "stale" };
  return { ok: true };
}

// ── the server's own endpoint state (persisted: the generation must never go backwards, even across reboots) ─────────────

export interface EndpointState {
  generation: number;
  urls: EndpointUrl[];
  updatedAt: number;
}

const stateFile = (home: string) => join(home, "environment", "endpoint.json");

export function loadEndpointState(home: string): EndpointState {
  try {
    if (existsSync(stateFile(home))) {
      const s = JSON.parse(readFileSync(stateFile(home), "utf8")) as EndpointState;
      if (Number.isSafeInteger(s.generation) && Array.isArray(s.urls)) return s;
    }
  } catch {
    /* fall through */
  }
  return { generation: 0, urls: [], updatedAt: 0 };
}

export function saveEndpointState(home: string, s: EndpointState): void {
  mkdirSync(join(home, "environment"), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile(home)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, stateFile(home));
}

const sameUrls = (a: EndpointUrl[], b: EndpointUrl[]) => canon([...a].sort((x, y) => x.url.localeCompare(y.url))) === canon([...b].sort((x, y) => x.url.localeCompare(y.url)));

/** Record the current URL set; bumps (and persists) the generation only when it changed. */
export function updateEndpoint(home: string, urls: EndpointUrl[], now = Date.now()): { state: EndpointState; changed: boolean } {
  const cur = loadEndpointState(home);
  if (sameUrls(cur.urls, urls)) return { state: cur, changed: false };
  const next = { generation: cur.generation + 1, urls, updatedAt: now };
  saveEndpointState(home, next);
  return { state: next, changed: true };
}
