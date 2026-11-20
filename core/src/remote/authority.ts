/**
 * The device authority (docs/REMOTE-PROTOCOL.md §5–6): the ONLY place that decides which devices may use this Melon
 * Server. Melon Cloud never takes part: a device is authorized because this table says so, and a revocation here applies
 * to the next frame of every live session.
 *
 *  - A device is identified by its Ed25519 key (proven by the Noise handshake + its static-key certificate). Rows carry
 *    permissions (scopes), an optional Space list, who approved them, and revocation.
 *  - Invitations: random 8-byte id + 16-byte secret, ≤ 10 min, single use (consumed atomically), burned after 5 bad
 *    proofs, optionally bound to one device key. The secret is kept only while the invitation is live (it is the key of
 *    the HMAC proof) and scrubbed on use or expiry.
 *  - Approval: a device that used a valid invitation waits until an authorized device with the `devices` permission accepts
 *    or denies it. Only administrative enrollment (SSH bootstrap, `melon-service pair --new-device` in a shell on the server)
 *    makes pre-approved invitations; there is no network API for that.
 *  - Every change is in the audit log.
 */
import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { ALL_REMOTE_SCOPES, RpcError, type DeviceInfo, type PairingRequest, type Scope } from "@melon/rpc-protocol";
import type { AuditLog } from "./audit.js";
import { fromB64u } from "./crypto.js";
import type { Db } from "./db.js";
import { RateLimiter } from "./ratelimit.js";
import { displayFingerprint, inviteProofValid, type VerifiedClient } from "../secure/session.js";

/** Scopes a Space-restricted device never holds. */
export const RESTRICTED_FORBIDDEN_SCOPES: ReadonlySet<Scope> = new Set<Scope>(["*", "admin", "secrets", "ports", "devices"]);
/** What a phone or another computer gets by default when approved (no secrets, no admin, no device management). */
export const DEFAULT_DEVICE_SCOPES: Scope[] = ALL_REMOTE_SCOPES.filter((s) => s !== "ports");
export const MAX_INVITE_TTL_MS = 10 * 60_000;
const MAX_FAILURES = 5;

export interface Grant {
  scopes: Scope[];
  spaces?: string[];
}

export interface AuthorizedDevice {
  rowId: string;
  name: string;
  scopes: Scope[];
  spaces?: string[];
}

export type Admission =
  | { kind: "welcome"; device: AuthorizedDevice }
  | { kind: "pending"; request: PairingRequest; decision: Promise<AuthorizedDevice> }
  | { kind: "denied"; reason: "unknown-device" | "revoked" | "invite-invalid" | "rate-limited" };

export interface CreatedInvitation {
  id: string;
  secret: Buffer;
  expiresAt: number;
  scopes: Scope[];
  spaces?: string[];
  preApproved: boolean;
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
  client_id: string | null;
  static_key: string | null;
  enc_key: string | null;
  platform: string | null;
  approved_by: string | null;
}

interface InviteRow {
  id: string;
  secret_hash: string;
  scopes: string;
  spaces: string | null;
  pre_approved: number;
  bound_key: string | null;
  label: string | null;
  created_by: string | null;
  expires_at: number;
  used_at: number | null;
  failures: number;
}

const parseSpaces = (raw: string | null | undefined): string[] | undefined => {
  if (raw === null || raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return []; // corrupt list: fail closed (no Space), never open
  }
};
export const restrictScopes = (scopes: Scope[], spaces: string[] | undefined): Scope[] =>
  spaces ? scopes.filter((x) => !RESTRICTED_FORBIDDEN_SCOPES.has(x)) : scopes;

const validKey = (k: unknown): k is string => {
  try {
    return typeof k === "string" && fromB64u(k).length === 32;
  } catch {
    return false;
  }
};

interface Pending {
  request: PairingRequest;
  client: VerifiedClient;
  invite: InviteRow;
  resolve(d: AuthorizedDevice): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
}

/**
 * Events: `request` (PairingRequest) when a device waits for approval; `resolved` ({requestId, approved, deviceId?}).
 * `revoked` (rowId) and `changed` (rowId) so the transport can close or re-check live sessions.
 */
export class DeviceAuthority extends EventEmitter {
  private now: () => number;
  private pending = new Map<string, Pending>();
  /** Handshakes that matched no device and no invitation, per source (behind a tunnel: per Cloudflare client IP). */
  readonly unknownLimiter: RateLimiter;

  constructor(
    private readonly o: { db: Db; audit: AuditLog; now?: () => number },
  ) {
    super();
    this.now = o.now ?? Date.now;
    this.unknownLimiter = new RateLimiter(20, 60_000, 10 * 60_000, 20, this.now);
  }

  // ── invitations ─────────────────────────────────────────────────────────────────────────────────

  createInvitation(opts: {
    ttlSec?: number;
    scopes?: Scope[];
    spaces?: string[];
    /** Administrative enrollment only (SSH bootstrap, local CLI): the device is authorized as soon as it proves the invite. */
    preApproved?: boolean;
    boundKey?: string;
    label?: string;
    createdBy: string;
  }): CreatedInvitation {
    if (opts.boundKey !== undefined && !validKey(opts.boundKey)) throw new RpcError("invalid_params", "boundKey must be a raw Ed25519 key");
    const ttl = Math.min(Math.max((opts.ttlSec ?? 600) * 1000, 30_000), MAX_INVITE_TTL_MS);
    const spaces = opts.spaces ? [...new Set(opts.spaces)] : undefined;
    const scopes = restrictScopes(opts.scopes ?? DEFAULT_DEVICE_SCOPES, spaces);
    const id = randomBytes(8).toString("base64url");
    const secret = randomBytes(16);
    const t = this.now();
    this.o.db
      .prepare(
        "INSERT INTO invitations(id,secret_hash,scopes,spaces,pre_approved,bound_key,label,created_by,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(id, secret.toString("base64url"), JSON.stringify(scopes), spaces ? JSON.stringify(spaces) : null, opts.preApproved ? 1 : 0, opts.boundKey ?? null, opts.label?.slice(0, 80) ?? null, opts.createdBy, t, t + ttl);
    this.gc();
    this.o.audit.write({ event: "invitation.created", deviceId: opts.createdBy, detail: `${id}${opts.preApproved ? " pre-approved" : ""}${opts.label ? ` ${opts.label}` : ""}` });
    return { id, secret, expiresAt: t + ttl, scopes, spaces, preApproved: !!opts.preApproved };
  }

  /** Expire every live invitation now (e.g. "stop sharing"). */
  revokeInvitations(): number {
    const r = this.o.db.prepare("UPDATE invitations SET used_at=?, secret_hash='' WHERE used_at IS NULL").run(this.now());
    this.o.audit.write({ event: "invitation.revoked_all", detail: String(r.changes) });
    return r.changes as number;
  }

  private gc(): void {
    const t = this.now();
    this.o.db.prepare("UPDATE invitations SET secret_hash='' WHERE secret_hash<>'' AND (used_at IS NOT NULL OR expires_at<?)").run(t);
    this.o.db.prepare("DELETE FROM invitations WHERE expires_at<?").run(t - 24 * 3600_000);
  }

  // ── admission (called once per authenticated handshake) ────────────────────────────────────────

  admit(client: VerifiedClient, source: string): Admission {
    const h = client.hello;
    if (!validKey(h.edPub)) return { kind: "denied", reason: "unknown-device" };
    const known = this.o.db.prepare("SELECT * FROM devices WHERE public_key=?").get(h.edPub) as DeviceRow | undefined;
    if (known && !known.revoked_at) {
      // Keep what the device says about itself current (name, platform, its keys); never its permissions.
      this.o.db
        .prepare("UPDATE devices SET client_id=?, static_key=?, enc_key=COALESCE(?,enc_key), platform=?, name=?, last_seen_at=? WHERE id=?")
        .run(h.deviceId, client.staticPub.toString("base64url"), validKey(h.encPub) ? h.encPub : null, String(h.platform ?? "").slice(0, 32), String(h.name ?? known.name).slice(0, 80) || known.name, this.now(), known.id);
      this.o.audit.write({ event: "session.opened", ok: true, deviceId: known.id, ip: source });
      return { kind: "welcome", device: this.toAuthorized(known) };
    }
    if (!h.invite) {
      if (!this.unknownLimiter.take(source)) return { kind: "denied", reason: "rate-limited" };
      this.unknownLimiter.fail(source);
      this.o.audit.write({ event: "session.denied", ok: false, ip: source, detail: known ? "revoked" : "unknown device" });
      return { kind: "denied", reason: known ? "revoked" : "unknown-device" };
    }
    return this.redeem(client, source);
  }

  private redeem(client: VerifiedClient, source: string): Admission {
    const h = client.hello;
    const deny = (why: string): Admission => {
      this.unknownLimiter.fail(source);
      this.o.audit.write({ event: "invitation.denied", ok: false, ip: source, detail: why });
      return { kind: "denied", reason: "invite-invalid" };
    };
    if (!this.unknownLimiter.take(source)) return { kind: "denied", reason: "rate-limited" };
    const id = String(h.invite!.id ?? "");
    const row = this.o.db.prepare("SELECT * FROM invitations WHERE id=?").get(id) as InviteRow | undefined;
    const t = this.now();
    if (!row || row.used_at || row.expires_at <= t || !row.secret_hash || row.failures >= MAX_FAILURES) return deny("unknown, used or expired");
    if (row.bound_key && row.bound_key !== h.edPub) return deny("bound to another key");
    if (!inviteProofValid(fromB64u(row.secret_hash), client.h2, h.edPub, String(h.invite!.proof ?? ""))) {
      // A wrong proof burns attempts on this invitation (and, at the limit, the invitation itself).
      this.o.db.prepare("UPDATE invitations SET failures=failures+1, secret_hash=CASE WHEN failures+1>=? THEN '' ELSE secret_hash END WHERE id=?").run(MAX_FAILURES, id);
      return deny("bad proof");
    }
    // Single use, atomically: of two concurrent redemptions exactly one wins.
    const won = this.o.db
      .prepare("UPDATE invitations SET used_at=?, used_by=?, secret_hash='' WHERE id=? AND used_at IS NULL AND expires_at>?")
      .run(t, h.edPub, id, t);
    if (won.changes !== 1) return deny("raced");
    this.unknownLimiter.reset(source);
    if (row.pre_approved) {
      const d = this.authorize(client, { scopes: JSON.parse(row.scopes) as Scope[], spaces: parseSpaces(row.spaces) }, row.created_by ?? "admin");
      return { kind: "welcome", device: d };
    }
    const requestId = randomUUID();
    const request: PairingRequest = {
      requestId,
      name: String(h.name ?? "New device").slice(0, 80),
      platform: String(h.platform ?? "").slice(0, 32),
      publicKey: h.edPub,
      fingerprint: displayFingerprint(h.edPub),
      // Upper case on every device (the Mac, the phone and this list all show it so).
      words: displayFingerprint(h.edPub).split("-").slice(0, 3).join(" ").toUpperCase(),
      scopes: JSON.parse(row.scopes) as Scope[],
      ...(parseSpaces(row.spaces) ? { spaces: parseSpaces(row.spaces) } : {}),
      // A request waits until the invitation would have expired, and at least two minutes.
      expiresAt: Math.max(row.expires_at, t + 2 * 60_000),
    };
    const decision = new Promise<AuthorizedDevice>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.o.audit.write({ event: "pairing.expired", detail: requestId });
        this.emit("resolved", { requestId, approved: false });
        reject(new RpcError("deadline_exceeded", "nobody approved this device in time"));
      }, request.expiresAt - t);
      timer.unref?.();
      this.pending.set(requestId, { request, client, invite: row, resolve, reject, timer });
    });
    decision.catch(() => {});
    this.o.audit.write({ event: "pairing.requested", ip: source, detail: `${requestId} ${request.name} ${request.fingerprint}` });
    this.emit("request", request);
    return { kind: "pending", request, decision };
  }

  pendingRequests(): PairingRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  /** An authorized device (or this machine's own shell, `approver: "local"`) accepts a waiting device. */
  approve(requestId: string, approver: string, narrow?: Partial<Grant>): DeviceInfo {
    const p = this.pending.get(requestId);
    if (!p) throw new RpcError("not_found", "that request expired or was already answered");
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    // The approver may narrow what the invitation offered, never widen it.
    const offered = p.request.scopes;
    const scopes = narrow?.scopes ? narrow.scopes.filter((s) => offered.includes(s)) : offered;
    const spaces = narrow?.spaces ?? p.request.spaces;
    if (p.request.spaces && spaces && spaces.some((s) => !p.request.spaces!.includes(s)))
      throw new RpcError("permission_denied", "can't grant Spaces the invitation didn't offer");
    const d = this.authorize(p.client, { scopes, spaces }, approver);
    p.resolve(d);
    this.emit("resolved", { requestId, approved: true, deviceId: d.rowId });
    return this.info(d.rowId)!;
  }

  deny(requestId: string, approver: string): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    clearTimeout(p.timer);
    this.o.audit.write({ event: "pairing.denied", deviceId: approver, detail: `${requestId} ${p.request.name}` });
    p.reject(new RpcError("permission_denied", "the request was declined"));
    this.emit("resolved", { requestId, approved: false });
  }

  /** Insert (or re-enable) the device row for a verified client. */
  private authorize(client: VerifiedClient, grant: Grant, approvedBy: string): AuthorizedDevice {
    const h = client.hello;
    return this.upsert(
      { edPub: h.edPub, clientId: h.deviceId, staticKey: client.staticPub.toString("base64url"), encKey: validKey(h.encPub) ? h.encPub : undefined, name: h.name, platform: h.platform },
      grant,
      approvedBy,
    );
  }

  /**
   * Authorize a device by its keys before it connects (an authorized device approving an access request that came
   * through Melon Cloud; the requester then connects and is admitted by key). Requires the caller's `devices` permission.
   */
  preauthorize(
    dev: { edPub: string; clientId?: string; staticKey?: string; encKey?: string; name: string; platform?: string },
    grant: Grant,
    approvedBy: string,
  ): DeviceInfo {
    if (!validKey(dev.edPub)) throw new RpcError("invalid_params", "edPub must be a raw Ed25519 key");
    const d = this.upsert(dev, grant, approvedBy);
    return this.info(d.rowId)!;
  }

  private upsert(
    dev: { edPub: string; clientId?: string; staticKey?: string; encKey?: string; name?: string; platform?: string },
    grant: Grant,
    approvedBy: string,
  ): AuthorizedDevice {
    const t = this.now();
    const scopes = restrictScopes(grant.scopes, grant.spaces);
    const spaces = grant.spaces ? JSON.stringify([...new Set(grant.spaces)]) : null;
    const name = String(dev.name ?? "Device").slice(0, 80) || "Device";
    const existing = this.o.db.prepare("SELECT * FROM devices WHERE public_key=?").get(dev.edPub) as DeviceRow | undefined;
    let id: string;
    if (existing) {
      id = existing.id;
      // A live restricted device gaining Spaces keeps the union; an unrestricted one stays unrestricted.
      let nextSpaces = spaces;
      let nextScopes = JSON.stringify(scopes);
      if (!existing.revoked_at) {
        const cur = parseSpaces(existing.spaces);
        if (!cur) {
          nextSpaces = null;
          nextScopes = existing.scopes;
        } else if (grant.spaces) nextSpaces = JSON.stringify([...new Set([...cur, ...grant.spaces])]);
      }
      this.o.db
        .prepare("UPDATE devices SET name=?, scopes=?, spaces=?, revoked_at=NULL, client_id=COALESCE(?,client_id), static_key=COALESCE(?,static_key), enc_key=COALESCE(?,enc_key), platform=COALESCE(?,platform), approved_by=?, last_seen_at=? WHERE id=?")
        .run(name, nextScopes, nextSpaces, dev.clientId ?? null, dev.staticKey ?? null, dev.encKey ?? null, dev.platform ?? null, approvedBy, t, id);
    } else {
      id = randomUUID();
      this.o.db
        .prepare("INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,spaces,client_id,static_key,enc_key,platform,approved_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, name, dev.edPub, JSON.stringify(scopes), t, t, spaces, dev.clientId ?? null, dev.staticKey ?? null, dev.encKey ?? null, dev.platform ?? null, approvedBy);
    }
    this.o.audit.write({ event: "device.authorized", deviceId: id, detail: `by ${approvedBy}; ${scopes.join(",")}${grant.spaces ? `; spaces ${grant.spaces.join(",")}` : ""}` });
    this.emit("changed", id);
    return this.toAuthorized(this.row(id)!);
  }

  // ── live checks ────────────────────────────────────────────────────────────────────────────────

  /** What a device may do right now, or null when it was revoked/removed. Read on every call. */
  current(rowId: string): AuthorizedDevice | null {
    const r = this.row(rowId);
    return r && !r.revoked_at ? this.toAuthorized(r) : null;
  }

  private row(id: string): DeviceRow | undefined {
    return this.o.db.prepare("SELECT * FROM devices WHERE id=?").get(id) as DeviceRow | undefined;
  }

  private toAuthorized(r: DeviceRow): AuthorizedDevice {
    const spaces = parseSpaces(r.spaces);
    return { rowId: r.id, name: r.name, scopes: restrictScopes(JSON.parse(r.scopes) as Scope[], spaces), ...(spaces ? { spaces } : {}) };
  }

  // ── management ─────────────────────────────────────────────────────────────────────────────────

  list(): DeviceInfo[] {
    return (this.o.db.prepare("SELECT * FROM devices ORDER BY created_at").all() as DeviceRow[]).map(toInfo);
  }

  info(rowId: string): DeviceInfo | undefined {
    const r = this.row(rowId);
    return r ? toInfo(r) : undefined;
  }

  byKey(edPub: string): DeviceInfo | undefined {
    const r = this.o.db.prepare("SELECT * FROM devices WHERE public_key=? AND revoked_at IS NULL").get(edPub) as DeviceRow | undefined;
    return r ? toInfo(r) : undefined;
  }

  rename(rowId: string, name: string, by: string): void {
    const n = String(name ?? "").trim().slice(0, 80);
    if (!n) throw new RpcError("invalid_params", "name required");
    if (this.o.db.prepare("UPDATE devices SET name=? WHERE id=?").run(n, rowId).changes !== 1) throw new RpcError("not_found", "no such device");
    this.o.audit.write({ event: "device.renamed", deviceId: rowId, detail: `by ${by}` });
  }

  setPermissions(rowId: string, grant: Grant, by: string): void {
    const r = this.row(rowId);
    if (!r || r.revoked_at) throw new RpcError("not_found", "no such device");
    const scopes = restrictScopes(grant.scopes, grant.spaces);
    this.o.db.prepare("UPDATE devices SET scopes=?, spaces=? WHERE id=?").run(JSON.stringify(scopes), grant.spaces ? JSON.stringify([...new Set(grant.spaces)]) : null, rowId);
    this.o.audit.write({ event: "device.permissions", deviceId: rowId, detail: `by ${by}; ${scopes.join(",")}${grant.spaces ? `; spaces ${grant.spaces.join(",")}` : ""}` });
    this.emit("changed", rowId);
  }

  revoke(rowId: string, by: string): void {
    const r = this.o.db.prepare("UPDATE devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(this.now(), rowId);
    if (r.changes) this.o.audit.write({ event: "device.revoked", deviceId: rowId, detail: `by ${by}` });
    this.emit("revoked", rowId);
  }

  /**
   * Remove `spaceId` from restricted devices (all of them, or `rowIds`). A device left with no Space is revoked.
   * Unrestricted devices are untouched.
   */
  removeSpace(spaceId: string, by: string, rowIds?: string[]): { affected: string[]; revoked: string[] } {
    const rows = this.o.db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL AND spaces IS NOT NULL").all() as DeviceRow[];
    const affected: string[] = [];
    const revoked: string[] = [];
    for (const r of rows) {
      if (rowIds && !rowIds.includes(r.id)) continue;
      const cur = parseSpaces(r.spaces) ?? [];
      if (!cur.includes(spaceId)) continue;
      const next = cur.filter((s) => s !== spaceId);
      this.o.db.prepare("UPDATE devices SET spaces=? WHERE id=?").run(JSON.stringify(next), r.id);
      this.o.audit.write({ event: "device.space.revoked", deviceId: r.id, detail: `${spaceId} by ${by}` });
      affected.push(r.id);
      if (next.length === 0) {
        this.revoke(r.id, by);
        revoked.push(r.id);
      } else this.emit("changed", r.id);
    }
    return { affected, revoked };
  }

  dispose(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RpcError("unavailable", "server stopping"));
    }
    this.pending.clear();
  }
}

const toInfo = (r: DeviceRow): DeviceInfo => ({
  deviceId: r.id,
  ...(r.client_id ? { clientId: r.client_id } : {}),
  name: r.name,
  ...(r.platform ? { platform: r.platform } : {}),
  publicKey: r.public_key,
  ...(r.enc_key ? { encPublicKey: r.enc_key } : {}),
  fingerprint: displayFingerprint(r.public_key),
  scopes: JSON.parse(r.scopes) as Scope[],
  ...(parseSpaces(r.spaces) ? { spaces: parseSpaces(r.spaces) } : {}),
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  ...(r.revoked_at ? { revokedAt: r.revoked_at } : {}),
  ...(r.approved_by ? { approvedBy: r.approved_by } : {}),
});
