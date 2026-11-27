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
import { openLeaseUrls, sealLeaseUrls } from "../secure/vault.js";

export type EndpointKind = "tunnel" | "direct";
export interface EndpointUrl {
  kind: EndpointKind;
  /** `wss://x.trycloudflare.com` / `ws://192.168.1.5:43117` (base URL; the client appends `/v2/connect`). */
  url: string;
  /** A direct address's network: the local network, the tailnet, a global IPv6 address, or a port the router maps to
   *  this server. Absent on tunnel URLs and from older servers (a direct URL without it is a LAN one). */
  via?: "lan" | "tailnet" | "ipv6" | "mapped";
}

/**
 * What a sealed lease's box opens to: `canon({urls, name})` — the addresses and the server's display name, which Melon
 * Cloud therefore never sees (SYNC-E2E §6). Older servers sealed `canon(urls)` alone, and a build of 2026-11-21 sealed
 * `{urls, spaces}` (since dropped); readers take `urls` and an optional `name` and ignore the rest. (Builds since
 * 2026-11-21 read the object form; older ones read only the bare list.)
 */
export function parseLeaseBox(opened: unknown): EndpointUrl[] | null {
  if (Array.isArray(opened)) return opened as EndpointUrl[];
  const o = opened as { urls?: unknown } | null;
  return o && typeof o === "object" && Array.isArray(o.urls) ? (o.urls as EndpointUrl[]) : null;
}

/** Longest server name a lease box carries (what Melon Cloud used to accept in the clear). */
export const LEASE_NAME_MAX = 80;

/** A server display name fit to seal or show: trimmed, no control characters, at most `LEASE_NAME_MAX`; else null. */
export function cleanServerName(n: unknown): string | null {
  if (typeof n !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = n.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, LEASE_NAME_MAX).trim();
  return s || null;
}

/** The server name inside an opened box (null for a bare list or no usable name). */
export function leaseBoxName(opened: unknown): string | null {
  return opened && typeof opened === "object" && !Array.isArray(opened) ? cleanServerName((opened as { name?: unknown }).name) : null;
}

export interface SignedServerEndpoint {
  v: 1;
  serverId: string;
  generation: number;
  issuedAt: number;
  expiresAt: number;
  urls: EndpointUrl[];
  /** Published through Melon Cloud: the addresses sealed with the server's lease key (SYNC-E2E §6). The signature covers
   *  `box` (not `urls`); a device holding the account keyring opens it and fills `urls`. */
  box?: { n: string; c: string };
  sig: string;
}

export const LEASE_TTL_MS = 2 * 3600_000;
export const LEASE_REFRESH_MS = 30 * 60_000;

const leaseMessage = (l: Partial<Omit<SignedServerEndpoint, "sig">>): string => `melon-endpoint/1\n${canon(l)}`;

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

/**
 * The same lease with its addresses — and the server's display name, when given — sealed for Melon Cloud (the signature
 * then covers `box`, not `urls`). The name travels only in the box: Melon Cloud never gets it in the clear.
 */
export function sealLease(
  sign: (m: string) => string,
  lease: SignedServerEndpoint,
  key: Buffer,
  name?: string | null,
): Omit<SignedServerEndpoint, "urls"> & { urls?: undefined } {
  const n = cleanServerName(name);
  const box = sealLeaseUrls(key, lease.serverId, lease.generation, n ? { urls: lease.urls, name: n } : lease.urls);
  const body = { v: 1 as const, serverId: lease.serverId, generation: lease.generation, issuedAt: lease.issuedAt, expiresAt: lease.expiresAt, box };
  return { ...body, sig: sign(leaseMessage(body)) };
}

/** Open a sealed lease from Melon Cloud: the same lease with `urls` filled in, or null when the key doesn't open it. */
export function openSealedLease(lease: unknown, key: Buffer): SignedServerEndpoint | null {
  const l = lease as SignedServerEndpoint;
  if (!l?.box) return null;
  const urls = parseLeaseBox(openLeaseUrls(key, l.serverId, l.generation, l.box));
  return urls ? { ...l, urls } : null;
}

/**
 * The server's display name from a sealed lease (Melon Cloud's copy), or null: no box, the wrong key, or a box from a
 * server that doesn't seal its name. The box is AEAD-bound to the server id and generation and the server's signature
 * covers it, so Melon Cloud can neither read nor forge the name.
 */
export function sealedLeaseName(lease: unknown, key: Buffer | null | undefined): string | null {
  const l = lease as SignedServerEndpoint | null;
  if (!key || !l?.box || typeof l.serverId !== "string" || !Number.isSafeInteger(l.generation)) return null;
  try {
    return leaseBoxName(openLeaseUrls(key, l.serverId, l.generation, l.box));
  } catch {
    return null;
  }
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
  /** For a sealed lease: the server's lease key. Its urls must be exactly what the box opens to. */
  leaseKey?: Buffer | null,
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
  // A sealed lease is signed over its box; its urls were opened with the account's key (AEAD bound to the server id and
  // generation), so a cloud without that key can neither read nor forge them.
  const { sig, ...rest } = l;
  const body = l.box ? { v: l.v, serverId: l.serverId, generation: l.generation, issuedAt: l.issuedAt, expiresAt: l.expiresAt, box: l.box } : (({ box: _b, ...b }) => b)(rest);
  if (!verifyMessage(edPub, leaseMessage(body as Omit<SignedServerEndpoint, "sig">), sig)) return { ok: false, reason: "bad-signature" };
  if (l.box) {
    // The signature covers the box only: the urls next to it count only if they are exactly what the box opens to.
    const opened = leaseKey ? parseLeaseBox(openLeaseUrls(leaseKey, l.serverId, l.generation, l.box)) : null;
    if (!opened || canon(opened) !== canon(l.urls)) return { ok: false, reason: "bad-signature" };
  }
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

/**
 * Jump the generation past anything published before (Melon Cloud answered `409 stale`: it holds a lease with a higher
 * generation than this server remembers, e.g. its state was restored from an old backup). Seconds since the epoch are
 * far above any count of address changes, so the next lease wins everywhere; the URL set is kept.
 */
export function bumpEndpointGeneration(home: string, now = Date.now()): EndpointState {
  const cur = loadEndpointState(home);
  const next = { ...cur, generation: Math.max(cur.generation + 1, Math.floor(now / 1000)), updatedAt: now };
  saveEndpointState(home, next);
  return next;
}
