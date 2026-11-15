/**
 * Environment authentication — three separate layers (T3 model):
 *   1. TRANSPORT access (reaching the port: SSH tunnel / LAN / relay) grants nothing by itself.
 *   2. BOOTSTRAP credentials: one-time, short-lived pairing tokens (QR / URL / local bootstrap file), bound to
 *      this environmentId and, optionally, to one client's device public key. Stored only as SHA-256 hashes.
 *   3. APPLICATION sessions: bearer tokens signed by the environment key, scoped, short-lived, renewable, and
 *      revocable per session or per device. Devices re-authenticate with a key-possession challenge, so a
 *      paired device reconnects over ANY route without SSH credentials or a new pairing token.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ALL_REMOTE_SCOPES,
  RpcError,
  type DeviceInfo,
  type PairRequest,
  type Scope,
  type SessionInfo,
} from "@melon/rpc-protocol";
import type { AuditLog } from "./audit.js";
import { b64u, constantTimeEqual, fromB64u, randomToken, sha256hex, verifyMessage } from "./crypto.js";
import type { Db } from "./db.js";
import type { EnvironmentIdentityStore } from "./identity.js";
import { RateLimiter } from "./ratelimit.js";

export interface AuthOptions {
  db: Db;
  identity: EnvironmentIdentityStore;
  audit: AuditLog;
  home: string;
  now?: () => number;
  sessionTtlMs?: number;
  pairTtlMs?: number;
}

export interface VerifiedSession {
  sessionId: string;
  deviceId: string;
  scopes: Scope[];
  /** Space ids the device may touch (read from the device row on every verification); absent = unrestricted. */
  spaces?: string[];
  expiresAt: number;
}

/** Scopes a Space-restricted device never holds, whatever its token says. */
export const RESTRICTED_FORBIDDEN_SCOPES: ReadonlySet<Scope> = new Set<Scope>(["*", "admin", "secrets", "ports"]);
const parseSpaces = (raw: string | null | undefined): string[] | undefined => {
  if (raw === null || raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return []; // corrupt list: fail closed (no Space), never open
  }
};
const restrictScopes = (scopes: Scope[], spaces: string[] | undefined): Scope[] =>
  spaces ? scopes.filter((x) => !RESTRICTED_FORBIDDEN_SCOPES.has(x)) : scopes;

interface SessionPayload {
  v: 1;
  sid: string;
  did: string;
  env: string;
  scp: Scope[];
  iat: number;
  exp: number;
}

const MAX_PAIR_TTL_MS = 15 * 60_000;

export const pairProofMessage = (environmentId: string, token: string, devicePublicKey: string): string =>
  `melon-pair|${environmentId}|${sha256hex(token)}|${devicePublicKey}`;
export const sessionProofMessage = (environmentId: string, deviceId: string, nonce: string): string =>
  `melon-session|${environmentId}|${deviceId}|${nonce}`;

export class AuthManager {
  private now: () => number;
  private sessionTtl: number;
  private pairTtl: number;
  private nonces = new Map<string, { deviceId: string; expiresAt: number }>();
  /** Brute-force / flood protection, per client address. */
  readonly pairLimiter: RateLimiter;
  readonly sessionLimiter: RateLimiter;

  constructor(private o: AuthOptions) {
    this.now = o.now ?? Date.now;
    this.sessionTtl = o.sessionTtlMs ?? 60 * 60_000;
    this.pairTtl = o.pairTtlMs ?? 5 * 60_000;
    this.pairLimiter = new RateLimiter(10, 60_000, 15 * 60_000, 5, this.now);
    this.sessionLimiter = new RateLimiter(30, 60_000, 5 * 60_000, 10, this.now);
  }

  get environmentId(): string {
    return this.o.identity.file.environmentId;
  }

  // ── bootstrap credentials ────────────────────────────────────────────────────────────────────────
  createPairingToken(
    opts: { ttlSec?: number; scopes?: Scope[]; bindDevicePublicKey?: string; label?: string; spaces?: string[] } = {},
  ): {
    token: string;
    expiresAt: number;
  } {
    const ttl = Math.min(Math.max((opts.ttlSec ?? this.pairTtl / 1000) * 1000, 5_000), MAX_PAIR_TTL_MS);
    const token = randomToken(32);
    const t = this.now();
    this.o.db
      .prepare(
        "INSERT INTO pairing_tokens(hash,scopes,bind_key,label,created_at,expires_at,spaces) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        sha256hex(token),
        JSON.stringify(restrictScopes(opts.scopes ?? ALL_REMOTE_SCOPES, opts.spaces)),
        opts.bindDevicePublicKey ?? null,
        opts.label ?? null,
        t,
        t + ttl,
        opts.spaces ? JSON.stringify([...new Set(opts.spaces)]) : null,
      );
    this.o.db.prepare("DELETE FROM pairing_tokens WHERE expires_at < ?").run(t - 60 * 60_000); // GC
    this.o.audit.write({ event: "pairing.token.created", detail: opts.label });
    return { token, expiresAt: t + ttl };
  }

  /** Trusted LOCAL desktop bootstrap: write a one-time token to a 0600 file only the owning OS user can read.
   *  A desktop client on the same machine reads it and pairs with no QR/typing. Replaced on every call. */
  writeLocalBootstrap(): { path: string; expiresAt: number } {
    const { token, expiresAt } = this.createPairingToken({ ttlSec: 120, scopes: ["*"], label: "local-bootstrap" });
    const dir = join(this.o.home, "environment");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "bootstrap.json");
    writeFileSync(path, JSON.stringify({ environmentId: this.environmentId, token, expiresAt }), { mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      /* best-effort */
    }
    return { path, expiresAt };
  }

  // ── pairing ──────────────────────────────────────────────────────────────────────────────────────
  pair(req: PairRequest, ip = "unknown"): { device: DeviceInfo; session: SessionInfo } {
    if (!this.pairLimiter.take(ip)) {
      this.o.audit.write({ event: "pair.rate_limited", ok: false, ip });
      throw new RpcError("rate_limited", "too many pairing attempts; try again later");
    }
    const deny = (
      why: string,
      code: "unauthenticated" | "environment_mismatch" | "invalid_params" = "unauthenticated",
    ): never => {
      this.pairLimiter.fail(ip);
      this.o.audit.write({ event: "pair.denied", ok: false, ip, detail: why });
      throw new RpcError(
        code,
        code === "environment_mismatch" ? "token was issued for a different environment" : "pairing failed",
      );
    };
    if (
      !req ||
      typeof req.token !== "string" ||
      typeof req.devicePublicKey !== "string" ||
      typeof req.proof !== "string"
    ) {
      return deny("malformed", "invalid_params");
    }
    if (req.environmentId !== this.environmentId) return deny("environment mismatch", "environment_mismatch");
    try {
      if (fromB64u(req.devicePublicKey).length !== 32) return deny("bad device key", "invalid_params");
    } catch {
      return deny("bad device key", "invalid_params");
    }
    // Key-possession proof, bound to THIS environment and THIS token (so a leaked token alone is useless
    // without also having a key to register, and a proof can't be replayed against another environment).
    if (
      !verifyMessage(
        req.devicePublicKey,
        pairProofMessage(this.environmentId, req.token, req.devicePublicKey),
        req.proof,
      )
    ) {
      return deny("bad proof");
    }
    const t = this.now();
    const hash = sha256hex(req.token);
    const row = this.o.db.prepare("SELECT * FROM pairing_tokens WHERE hash=?").get(hash) as
      | { scopes: string; bind_key: string | null; expires_at: number; used_at: number | null; spaces: string | null }
      | undefined;
    if (!row) return deny("unknown token");
    if (row.bind_key && !constantTimeEqual(row.bind_key, req.devicePublicKey))
      return deny("token bound to another device");
    // Atomic single-use consumption: exactly one concurrent pair() wins; replays (used or expired) fail.
    const res = this.o.db
      .prepare("UPDATE pairing_tokens SET used_at=? WHERE hash=? AND used_at IS NULL AND expires_at>?")
      .run(t, hash, t);
    if (res.changes !== 1) return deny(row.used_at ? "token replayed" : "token expired");
    this.pairLimiter.reset(ip);

    let scopes = JSON.parse(row.scopes) as Scope[];
    const tokenSpaces = parseSpaces(row.spaces);
    let dev = this.o.db.prepare("SELECT * FROM devices WHERE public_key=?").get(req.devicePublicKey) as
      DeviceRow | undefined;
    if (dev) {
      // Re-pairing a known key. A Space-restricted token never narrows a live unrestricted device (it keeps its
      // scopes and full access); for a live restricted device the Space lists are unioned. A revoked device starts
      // over with exactly what the new token grants.
      const live = !dev.revoked_at;
      const devSpaces = parseSpaces(dev.spaces);
      let spaces: string[] | undefined;
      if (live && tokenSpaces && !devSpaces) {
        spaces = undefined;
        scopes = JSON.parse(dev.scopes) as Scope[];
      } else if (live && tokenSpaces && devSpaces) spaces = [...new Set([...devSpaces, ...tokenSpaces])];
      else spaces = tokenSpaces;
      this.o.db
        .prepare("UPDATE devices SET name=?, scopes=?, spaces=?, revoked_at=NULL, last_seen_at=? WHERE id=?")
        .run(req.deviceName.slice(0, 80), JSON.stringify(scopes), spaces ? JSON.stringify(spaces) : null, t, dev.id);
    } else {
      const id = randomUUID();
      this.o.db
        .prepare(
          "INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,spaces) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          id,
          req.deviceName.slice(0, 80),
          req.devicePublicKey,
          JSON.stringify(scopes),
          t,
          t,
          tokenSpaces ? JSON.stringify(tokenSpaces) : null,
        );
    }
    dev = this.o.db.prepare("SELECT * FROM devices WHERE public_key=?").get(req.devicePublicKey) as DeviceRow;
    const session = this.issueSession(dev.id, restrictScopes(scopes, parseSpaces(dev.spaces)));
    this.o.audit.write({ event: "pair.ok", ok: true, ip, deviceId: dev.id });
    return { device: toDevice(dev), session };
  }

  // ── sessions ─────────────────────────────────────────────────────────────────────────────────────
  challenge(deviceId: string, ip = "unknown"): { nonce: string; expiresAt: number } {
    if (!this.sessionLimiter.take(ip)) throw new RpcError("rate_limited", "too many session attempts");
    const dev = this.activeDevice(deviceId);
    if (!dev) {
      this.sessionLimiter.fail(ip);
      throw new RpcError("unauthenticated", "unknown or revoked device");
    }
    const t = this.now();
    for (const [n, v] of this.nonces) if (v.expiresAt < t) this.nonces.delete(n);
    const nonce = randomToken(24);
    this.nonces.set(nonce, { deviceId, expiresAt: t + 30_000 });
    return { nonce, expiresAt: t + 30_000 };
  }

  /** Exchange a signed challenge for a session. The nonce is single-use (replay-proof). */
  createSession(deviceId: string, nonce: string, signature: string, ip = "unknown"): SessionInfo {
    if (!this.sessionLimiter.take(ip)) throw new RpcError("rate_limited", "too many session attempts");
    const n = this.nonces.get(nonce);
    this.nonces.delete(nonce); // consume first: success or failure, a nonce is never reusable
    const dev = this.activeDevice(deviceId);
    const fail = (why: string): never => {
      this.sessionLimiter.fail(ip);
      this.o.audit.write({ event: "session.denied", ok: false, ip, deviceId, detail: why });
      throw new RpcError("unauthenticated", "authentication failed");
    };
    if (!n || n.deviceId !== deviceId || n.expiresAt < this.now()) return fail("bad/expired nonce");
    if (!dev) return fail("unknown or revoked device");
    if (!verifyMessage(dev.public_key, sessionProofMessage(this.environmentId, deviceId, nonce), signature))
      return fail("bad signature");
    this.sessionLimiter.reset(ip);
    return this.issueSession(dev.id, restrictScopes(JSON.parse(dev.scopes) as Scope[], parseSpaces(dev.spaces)));
  }

  private issueSession(deviceId: string, scopes: Scope[]): SessionInfo {
    const t = this.now();
    const sid = randomUUID();
    const exp = t + this.sessionTtl;
    this.o.db
      .prepare("INSERT INTO sessions(id,device_id,created_at,expires_at) VALUES(?,?,?,?)")
      .run(sid, deviceId, t, exp);
    this.o.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(t - 24 * 3600_000);
    const payload: SessionPayload = { v: 1, sid, did: deviceId, env: this.environmentId, scp: scopes, iat: t, exp };
    const body = b64u(Buffer.from(JSON.stringify(payload)));
    const token = `m1.${body}.${this.o.identity.sign(body)}`;
    this.o.db.prepare("UPDATE devices SET last_seen_at=? WHERE id=?").run(t, deviceId);
    return { token, expiresAt: exp, sessionId: sid, deviceId, scopes };
  }

  /** Validate a bearer token: signature, environment binding, expiry, and that neither session nor device was revoked. */
  verify(token: string | undefined): VerifiedSession {
    const bad = (m: string): never => {
      throw new RpcError("unauthenticated", m);
    };
    if (!token) return bad("missing credentials");
    const [ver, body, sig] = token.split(".");
    if (ver !== "m1" || !body || !sig) return bad("malformed token");
    if (!this.o.identity.verify(body, sig)) return bad("invalid token signature");
    let p: SessionPayload;
    try {
      p = JSON.parse(fromB64u(body).toString("utf8")) as SessionPayload;
    } catch {
      return bad("malformed token");
    }
    if (p.env !== this.environmentId)
      throw new RpcError("environment_mismatch", "token is for a different environment");
    if (p.exp <= this.now()) return bad("session expired");
    const row = this.o.db
      .prepare(
        "SELECT s.revoked_at AS sr, d.revoked_at AS dr, d.spaces AS sp FROM sessions s JOIN devices d ON d.id=s.device_id WHERE s.id=?",
      )
      .get(p.sid) as { sr: number | null; dr: number | null; sp: string | null } | undefined;
    if (!row || row.sr || row.dr) return bad("session revoked");
    // The Space restriction comes from the device row NOW, never from the (possibly stale) token payload, so a
    // revocation of one Space applies to the very next call.
    const spaces = parseSpaces(row.sp);
    return {
      sessionId: p.sid,
      deviceId: p.did,
      scopes: restrictScopes(p.scp, spaces),
      ...(spaces ? { spaces } : {}),
      expiresAt: p.exp,
    };
  }

  renew(token: string): SessionInfo {
    const v = this.verify(token);
    const dev = this.activeDevice(v.deviceId);
    if (!dev) throw new RpcError("unauthenticated", "device revoked");
    this.o.audit.write({ event: "session.renewed", ok: true, deviceId: v.deviceId, sessionId: v.sessionId });
    const next = this.issueSession(v.deviceId, restrictScopes(JSON.parse(dev.scopes) as Scope[], parseSpaces(dev.spaces)));
    // The old session stays valid until its own expiry (in-flight calls finish); it just stops being renewed.
    return next;
  }

  revokeSession(sessionId: string): void {
    this.o.db.prepare("UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(this.now(), sessionId);
    this.o.audit.write({ event: "session.revoked", sessionId });
  }

  revokeDevice(deviceId: string): void {
    const t = this.now();
    this.o.db.prepare("UPDATE devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(t, deviceId);
    this.o.db.prepare("UPDATE sessions SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL").run(t, deviceId);
    this.o.audit.write({ event: "device.revoked", deviceId });
  }

  /** The live (unrevoked) device registered with this public key, if any. */
  deviceByKey(publicKey: string): DeviceInfo | undefined {
    const r = this.o.db.prepare("SELECT * FROM devices WHERE public_key=? AND revoked_at IS NULL").get(publicKey) as
      DeviceRow | undefined;
    return r ? toDevice(r) : undefined;
  }

  /** Add a Space to a restricted device's list (an unrestricted device already reaches every Space). */
  addDeviceSpace(deviceId: string, spaceId: string): void {
    const r = this.activeDevice(deviceId);
    if (!r) throw new RpcError("not_found", "unknown or revoked device");
    const cur = parseSpaces(r.spaces);
    if (!cur || cur.includes(spaceId)) return;
    this.o.db.prepare("UPDATE devices SET spaces=? WHERE id=?").run(JSON.stringify([...cur, spaceId]), deviceId);
    this.o.audit.write({ event: "device.space.granted", deviceId, detail: spaceId });
  }

  /**
   * Remove `spaceId` from the given devices (every live restricted device when `deviceIds` is omitted). Unrestricted
   * devices are untouched. A device left with no Space is revoked. Returns the devices that lost the Space and,
   * among them, those revoked.
   */
  removeDeviceSpace(spaceId: string, deviceIds?: string[]): { affected: string[]; revoked: string[] } {
    const rows = this.o.db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL AND spaces IS NOT NULL").all() as
      DeviceRow[];
    const affected: string[] = [];
    const revoked: string[] = [];
    for (const r of rows) {
      if (deviceIds && !deviceIds.includes(r.id)) continue;
      const cur = parseSpaces(r.spaces) ?? [];
      if (!cur.includes(spaceId)) continue;
      const next = cur.filter((s) => s !== spaceId);
      this.o.db.prepare("UPDATE devices SET spaces=? WHERE id=?").run(JSON.stringify(next), r.id);
      this.o.audit.write({ event: "device.space.revoked", deviceId: r.id, detail: spaceId });
      affected.push(r.id);
      if (next.length === 0) {
        this.revokeDevice(r.id);
        revoked.push(r.id);
      }
    }
    return { affected, revoked };
  }

  listDevices(): DeviceInfo[] {
    return (this.o.db.prepare("SELECT * FROM devices ORDER BY created_at").all() as DeviceRow[]).map(toDevice);
  }

  /** After rotating the environment key every issued session is unverifiable; drop them so state matches. */
  invalidateAllSessions(): void {
    this.o.db.prepare("UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL").run(this.now());
    this.o.audit.write({ event: "sessions.invalidated" });
  }

  private activeDevice(id: string): DeviceRow | undefined {
    return this.o.db.prepare("SELECT * FROM devices WHERE id=? AND revoked_at IS NULL").get(id) as
      DeviceRow | undefined;
  }
}

interface DeviceRow {
  id: string;
  name: string;
  public_key: string;
  scopes: string;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
  spaces: string | null;
}

const toDevice = (r: DeviceRow): DeviceInfo => ({
  deviceId: r.id,
  name: r.name,
  publicKey: r.public_key,
  scopes: JSON.parse(r.scopes) as Scope[],
  ...(parseSpaces(r.spaces) ? { spaces: parseSpaces(r.spaces) } : {}),
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  ...(r.revoked_at ? { revokedAt: r.revoked_at } : {}),
});
