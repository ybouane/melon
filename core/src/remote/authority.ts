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
 *  - Account access (docs/ACCOUNT-ACCESS.md): a device of the person's Melon account proves it holds the account's access
 *    key for this server (derived from the account keyring, per epoch) and is admitted to the Spaces the account access
 *    lists. Every row keeps its `basis` (ssh / account / grant / local); only credential holders (ssh, local, this
 *    machine's shell) may set or widen account access, everyone else may only narrow it. An `ssh` row not refreshed
 *    over SSH for 14 days loses credential status.
 *  - Every change is in the audit log.
 */
import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { ALL_REMOTE_SCOPES, RpcError, type DeviceInfo, type PairingRequest, type Scope } from "@melon/rpc-protocol";
import type { AuditLog } from "./audit.js";
import { fromB64u, verifyMessage } from "./crypto.js";
import type { Db } from "./db.js";
import { RateLimiter } from "./ratelimit.js";
import { accountProofMessage, displayFingerprint, inviteProofValid, type VerifiedClient } from "../secure/session.js";

/** Scopes a Space-restricted device never holds. */
export const RESTRICTED_FORBIDDEN_SCOPES: ReadonlySet<Scope> = new Set<Scope>(["*", "admin", "secrets", "ports", "devices"]);
/** What a phone or another computer gets by default when approved (no secrets, no admin, no device management). */
export const DEFAULT_DEVICE_SCOPES: Scope[] = ALL_REMOTE_SCOPES.filter((s) => s !== "ports");
/** What a device admitted through account access gets (a Space-restricted device: never admin/secrets/ports/devices). */
export const ACCOUNT_DEVICE_SCOPES: Scope[] = DEFAULT_DEVICE_SCOPES.filter((s) => s !== "devices");
export const MAX_INVITE_TTL_MS = 10 * 60_000;
/** An `ssh` row not refreshed over SSH for this long stops being a credential holder (docs/ACCOUNT-ACCESS.md §4). */
export const SSH_PROOF_TTL_MS = 14 * 24 * 3600_000;
const MAX_FAILURES = 5;
const MAX_ACCESS_SPACES = 1000;

/** Why a row exists. `ssh` and `local` hold real credentials to the server; `account` and `grant` don't. */
export type DeviceBasis = "ssh" | "account" | "grant" | "local";
/** Revocations the system made by itself (access turned off, SSH proof expired): an account proof may bring the row back. */
const AUTOMATIC_REVOCATIONS = new Set(["access-off", "ssh-expired"]);

/** The account access this server holds (one per server: a server serves one account). */
export interface AccountAccess {
  epoch: number;
  accessPub: string;
  /** Server Space ids every device of the account may open. */
  spaces: string[];
  setBy: string;
  setAt: number;
}

/** Who is changing account access: this machine's shell / CLI, or a connected device row. */
export type AccessActor = { kind: "local" } | { kind: "device"; rowId: string };

export interface Grant {
  scopes: Scope[];
  spaces?: string[];
}

export interface AuthorizedDevice {
  rowId: string;
  name: string;
  scopes: Scope[];
  spaces?: string[];
  basis: DeviceBasis;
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
  basis: string | null;
  account_epoch: number | null;
  ssh_proven_at: number | null;
  revoke_reason: string | null;
}

interface AccessRow {
  epoch: number;
  access_pub: string;
  spaces: string;
  set_by: string;
  set_at: number;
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

const basisOf = (r: DeviceRow): DeviceBasis =>
  r.basis === "ssh" || r.basis === "account" || r.basis === "local" ? r.basis : "grant";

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
    this.sweepCredentials();
    let known = this.o.db.prepare("SELECT * FROM devices WHERE public_key=?").get(h.edPub) as DeviceRow | undefined;
    const live = known && !known.revoked_at ? known : undefined;
    // An account device: admitted by key while its epoch is current; a newer epoch (a device was removed from the
    // account) needs a proof for that epoch — which a removed device can't make.
    if (live && basisOf(live) === "account") {
      const acc = this.accountAccess();
      if (!acc) return this.denyUnknown(source, "account access is off");
      if ((live.account_epoch ?? 0) < acc.epoch) {
        if (!h.account) return this.denyUnknown(source, "account epoch is stale");
        return this.admitByAccount(client, source, live);
      }
    }
    // A Space-restricted grant whose device also proves account access gets the account's Spaces too (a phone that was
    // granted one Space before account access existed).
    if (live && basisOf(live) === "grant" && live.spaces !== null && h.account) {
      const acc = this.accountAccess();
      const cur = parseSpaces(live.spaces) ?? [];
      if (acc && acc.spaces.some((x) => !cur.includes(x))) {
        const r = this.admitByAccount(client, source, live);
        if (r.kind === "welcome") return r;
        known = this.o.db.prepare("SELECT * FROM devices WHERE id=?").get(live.id) as DeviceRow | undefined;
      }
    }
    if (known && !known.revoked_at) {
      // Keep what the device says about itself current (name, platform, its keys); never its permissions.
      this.o.db
        .prepare("UPDATE devices SET client_id=?, static_key=?, enc_key=COALESCE(?,enc_key), platform=?, name=?, last_seen_at=? WHERE id=?")
        .run(h.deviceId, client.staticPub.toString("base64url"), validKey(h.encPub) ? h.encPub : null, String(h.platform ?? "").slice(0, 32), String(h.name ?? known.name).slice(0, 80) || known.name, this.now(), known.id);
      this.o.audit.write({ event: "session.opened", ok: true, deviceId: known.id, ip: source });
      return { kind: "welcome", device: this.toAuthorized(known) };
    }
    if (h.invite) return this.redeem(client, source);
    // Unknown, or revoked by the system (account access turned off, SSH proof expired): an account proof can admit it.
    // A device someone revoked on purpose stays revoked whatever it proves.
    if (h.account && (!known || AUTOMATIC_REVOCATIONS.has(known.revoke_reason ?? ""))) return this.admitByAccount(client, source, known);
    if (!this.unknownLimiter.take(source)) return { kind: "denied", reason: "rate-limited" };
    this.unknownLimiter.fail(source);
    this.o.audit.write({ event: "session.denied", ok: false, ip: source, detail: known ? "revoked" : "unknown device" });
    return { kind: "denied", reason: known ? "revoked" : "unknown-device" };
  }

  private denyUnknown(source: string, why: string): Admission {
    if (!this.unknownLimiter.take(source)) return { kind: "denied", reason: "rate-limited" };
    this.unknownLimiter.fail(source);
    this.o.audit.write({ event: "session.denied", ok: false, ip: source, detail: why });
    return { kind: "denied", reason: "unknown-device" };
  }

  /**
   * ClientHello `account {epoch, proof}`: `proof = Ed25519(accessPriv[epoch], "melon-account-access/1\n" ‖ h2 ‖ edPub)`,
   * bound to this handshake and this device key. Rate-limited like invitations; a bad proof is a coarse `unknown-device`.
   */
  private admitByAccount(client: VerifiedClient, source: string, existing: DeviceRow | undefined): Admission {
    const h = client.hello;
    if (!this.unknownLimiter.take(source)) return { kind: "denied", reason: "rate-limited" };
    const acc = this.accountAccess();
    const epoch = Number(h.account?.epoch);
    const proof = String(h.account?.proof ?? "");
    let ok = false;
    try {
      ok = !!acc && acc.spaces.length > 0 && epoch === acc.epoch && verifyMessage(acc.accessPub, accountProofMessage(client.h2, h.edPub), proof);
    } catch {
      ok = false;
    }
    if (!ok) {
      this.unknownLimiter.fail(source);
      this.o.audit.write({ event: "account.denied", ok: false, ip: source, detail: !acc ? "account access is off" : epoch !== acc.epoch ? `epoch ${epoch} (current ${acc.epoch})` : "bad proof" });
      return { kind: "denied", reason: "unknown-device" };
    }
    this.unknownLimiter.reset(source);
    const t = this.now();
    const live = existing && !existing.revoked_at ? existing : undefined;
    // A live row keeps the Spaces it already had (a grant), plus the account's.
    const spaces = [...new Set([...(live ? (parseSpaces(live.spaces) ?? []) : []), ...acc!.spaces])];
    const scopes = JSON.stringify(restrictScopes(ACCOUNT_DEVICE_SCOPES, spaces));
    const encKey = validKey(h.encPub) ? h.encPub : null;
    const name = String(h.name ?? "Device").slice(0, 80) || "Device";
    let id: string;
    if (existing) {
      id = existing.id;
      this.o.db
        .prepare("UPDATE devices SET basis='account', account_epoch=?, scopes=?, spaces=?, revoked_at=NULL, revoke_reason=NULL, client_id=?, static_key=?, enc_key=COALESCE(?,enc_key), platform=?, name=?, approved_by='account', last_seen_at=? WHERE id=?")
        .run(acc!.epoch, scopes, JSON.stringify(spaces), h.deviceId, client.staticPub.toString("base64url"), encKey, String(h.platform ?? "").slice(0, 32), name, t, id);
    } else {
      id = randomUUID();
      this.o.db
        .prepare("INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,spaces,client_id,static_key,enc_key,platform,approved_by,basis,account_epoch) VALUES(?,?,?,?,?,?,?,?,?,?,?,'account','account',?)")
        .run(id, name, h.edPub, scopes, t, t, JSON.stringify(spaces), h.deviceId, client.staticPub.toString("base64url"), encKey, String(h.platform ?? "").slice(0, 32), acc!.epoch);
    }
    this.o.audit.write({ event: "account.admitted", ok: true, deviceId: id, ip: source, detail: `epoch ${acc!.epoch}; spaces ${spaces.join(",")}` });
    this.emit("changed", id);
    return { kind: "welcome", device: this.toAuthorized(this.row(id)!) };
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
      // Pre-approved AND bound to this key = enrollment through the device's own SSH login (`pair --new-device --bind`):
      // real credentials. An unbound administrative invitation (a QR shown in a shell) is a grant like any other.
      const d = this.authorize(client, { scopes: JSON.parse(row.scopes) as Scope[], spaces: parseSpaces(row.spaces) }, row.created_by ?? "admin", row.bound_key ? "ssh" : "grant");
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
  private authorize(client: VerifiedClient, grant: Grant, approvedBy: string, basis: DeviceBasis = "grant"): AuthorizedDevice {
    const h = client.hello;
    return this.upsert(
      { edPub: h.edPub, clientId: h.deviceId, staticKey: client.staticPub.toString("base64url"), encKey: validKey(h.encPub) ? h.encPub : undefined, name: h.name, platform: h.platform },
      grant,
      approvedBy,
      basis,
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

  /**
   * `basis` applies to a new (or revoked) row; a live row keeps its own, except that an SSH enrollment always makes it a
   * credential holder again (`ssh`, proven now).
   */
  private upsert(
    dev: { edPub: string; clientId?: string; staticKey?: string; encKey?: string; name?: string; platform?: string },
    grant: Grant,
    approvedBy: string,
    basis: DeviceBasis = "grant",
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
      const nextBasis = basis === "ssh" || existing.revoked_at ? basis : basisOf(existing);
      if (basis === "ssh") {
        // SSH enrollment: everything this server offers, whatever the row was before.
        nextSpaces = spaces;
        nextScopes = JSON.stringify(scopes);
      }
      this.o.db
        .prepare("UPDATE devices SET name=?, scopes=?, spaces=?, revoked_at=NULL, revoke_reason=NULL, client_id=COALESCE(?,client_id), static_key=COALESCE(?,static_key), enc_key=COALESCE(?,enc_key), platform=COALESCE(?,platform), approved_by=?, last_seen_at=?, basis=?, ssh_proven_at=CASE WHEN ?='ssh' THEN ? ELSE ssh_proven_at END WHERE id=?")
        .run(name, nextScopes, nextSpaces, dev.clientId ?? null, dev.staticKey ?? null, dev.encKey ?? null, dev.platform ?? null, approvedBy, t, nextBasis, basis, t, id);
    } else {
      id = randomUUID();
      this.o.db
        .prepare("INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,spaces,client_id,static_key,enc_key,platform,approved_by,basis,ssh_proven_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, name, dev.edPub, JSON.stringify(scopes), t, t, spaces, dev.clientId ?? null, dev.staticKey ?? null, dev.encKey ?? null, dev.platform ?? null, approvedBy, basis, basis === "ssh" ? t : null);
    }
    this.o.audit.write({ event: "device.authorized", deviceId: id, detail: `by ${approvedBy} (${basis}); ${scopes.join(",")}${grant.spaces ? `; spaces ${grant.spaces.join(",")}` : ""}` });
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
    return { rowId: r.id, name: r.name, scopes: restrictScopes(JSON.parse(r.scopes) as Scope[], spaces), ...(spaces ? { spaces } : {}), basis: basisOf(r) };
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

  /** `reason`: `explicit` (someone revoked it; an account proof never undoes that) or a revocation the system made. */
  revoke(rowId: string, by: string, reason: "explicit" | "access-off" | "ssh-expired" = "explicit"): void {
    const r = this.o.db.prepare("UPDATE devices SET revoked_at=?, revoke_reason=? WHERE id=? AND revoked_at IS NULL").run(this.now(), reason, rowId);
    if (r.changes) this.o.audit.write({ event: "device.revoked", deviceId: rowId, detail: `by ${by}${reason === "explicit" ? "" : ` (${reason})`}` });
    this.emit("revoked", rowId);
  }

  /**
   * Remove `spaceId` from restricted devices (all of them, or `rowIds`). A device left with no Space is revoked.
   * Unrestricted devices are untouched.
   */
  removeSpace(spaceId: string, by: string, rowIds?: string[], reason: "explicit" | "access-off" = "explicit"): { affected: string[]; revoked: string[] } {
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
        this.revoke(r.id, by, reason);
        revoked.push(r.id);
      } else this.emit("changed", r.id);
    }
    return { affected, revoked };
  }

  // ── account access (docs/ACCOUNT-ACCESS.md) ─────────────────────────────────────────────────────────

  accountAccess(): AccountAccess | null {
    const r = this.o.db.prepare("SELECT * FROM account_access WHERE id=1").get() as AccessRow | undefined;
    if (!r) return null;
    return { epoch: r.epoch, accessPub: r.access_pub, spaces: parseSpaces(r.spaces) ?? [], setBy: r.set_by, setAt: r.set_at };
  }

  /** Whether `actor` holds real credentials to this server (may set, widen or re-key account access). */
  isCredentialHolder(actor: AccessActor): boolean {
    if (actor.kind === "local") return true;
    const r = this.row(actor.rowId);
    return !!r && !r.revoked_at && (basisOf(r) === "ssh" || basisOf(r) === "local");
  }

  /**
   * Set account access. A credential holder may set anything; any other device may only NARROW it: the same epoch and
   * key, a subset of the Spaces, and (for a Space-restricted grant) only Spaces it may use itself. Spaces leaving it are
   * removed from every `account`/`grant` row (a row left with none is revoked, its sessions close); `ssh`/`local` rows
   * keep them. A new epoch or key makes every account device prove itself again (a device removed from the account can't).
   */
  setAccountAccess(next: { epoch: number; accessPub: string; spaces: string[] }, actor: AccessActor): AccountAccess | null {
    if (!Number.isSafeInteger(next?.epoch) || next.epoch < 1) throw new RpcError("invalid_params", "epoch must be a positive integer");
    if (!validKey(next.accessPub)) throw new RpcError("invalid_params", "accessPub must be a raw Ed25519 key");
    if (!Array.isArray(next.spaces) || next.spaces.some((x) => typeof x !== "string" || !x || x.length > 200) || next.spaces.length > MAX_ACCESS_SPACES)
      throw new RpcError("invalid_params", "spaces must be a list of Space ids");
    const spaces = [...new Set(next.spaces)];
    const cur = this.accountAccess();
    if (!this.isCredentialHolder(actor)) this.checkNarrowing(actor, cur, { ...next, spaces });
    // Never back to an older epoch: that would let a device removed from the account in again.
    else if (cur && next.epoch < cur.epoch) throw new RpcError("conflict", `account access is already at epoch ${cur.epoch}`);
    if (!spaces.length) {
      this.clearAccountAccess(actor);
      return null;
    }
    const by = actor.kind === "local" ? "local" : actor.rowId;
    const t = this.now();
    const removed = (cur?.spaces ?? []).filter((x) => !spaces.includes(x));
    const added = spaces.filter((x) => !(cur?.spaces ?? []).includes(x));
    const rekeyed = !!cur && (cur.epoch !== next.epoch || cur.accessPub !== next.accessPub);
    if (cur && !rekeyed && !removed.length && !added.length) return cur;
    this.o.db.transaction(() => {
      this.o.db
        .prepare("INSERT INTO account_access(id,epoch,access_pub,spaces,set_by,set_at) VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch, access_pub=excluded.access_pub, spaces=excluded.spaces, set_by=excluded.set_by, set_at=excluded.set_at")
        .run(next.epoch, next.accessPub, JSON.stringify(spaces), by, t);
      // A different key at the same epoch can't be told apart by epoch: make every account row prove itself again.
      if (cur && cur.epoch === next.epoch && cur.accessPub !== next.accessPub) this.o.db.exec("UPDATE devices SET account_epoch=0 WHERE basis='account'");
    })();
    this.o.audit.write({
      event: cur ? "account.access.changed" : "account.access.set",
      deviceId: actor.kind === "device" ? actor.rowId : undefined,
      detail: `by ${by}; epoch ${next.epoch}; spaces ${spaces.join(",")}${removed.length ? `; removed ${removed.join(",")}` : ""}`,
    });
    for (const sp of removed) this.removeSpace(sp, by, this.accountOrGrantRows(), "access-off");
    const accountRows = this.o.db.prepare("SELECT * FROM devices WHERE basis='account' AND revoked_at IS NULL").all() as DeviceRow[];
    for (const r of accountRows) {
      const stale = (r.account_epoch ?? 0) < next.epoch || (rekeyed && cur!.accessPub !== next.accessPub);
      if (added.length) {
        const merged = [...new Set([...(parseSpaces(r.spaces) ?? []), ...added])];
        this.o.db.prepare("UPDATE devices SET spaces=?, scopes=? WHERE id=?").run(JSON.stringify(merged), JSON.stringify(restrictScopes(ACCOUNT_DEVICE_SCOPES, merged)), r.id);
      }
      // Its live sessions close; it reconnects with what it has now (and, after a re-key, a proof for the new key).
      if (stale) this.emit("reauth", r.id);
      else if (added.length) this.emit("changed", r.id);
    }
    return this.accountAccess();
  }

  /**
   * Take Spaces out of account access — the narrowing form that can't widen by construction (any device may use it, within
   * the rule for Space-restricted grants). The last Space out turns account access off.
   */
  removeAccountSpaces(spaces: string[], actor: AccessActor): AccountAccess | null {
    if (!Array.isArray(spaces) || spaces.some((x) => typeof x !== "string")) throw new RpcError("invalid_params", "spaces must be a list of Space ids");
    const cur = this.accountAccess();
    if (!cur) return null;
    const next = cur.spaces.filter((x) => !spaces.includes(x));
    if (next.length === cur.spaces.length) return cur;
    return this.setAccountAccess({ epoch: cur.epoch, accessPub: cur.accessPub, spaces: next }, actor);
  }

  /** Turn account access off: every Space it listed leaves every `account`/`grant` row (see `setAccountAccess`). */
  clearAccountAccess(actor: AccessActor): void {
    const cur = this.accountAccess();
    if (!cur) return;
    if (!this.isCredentialHolder(actor)) this.checkNarrowing(actor, cur, { epoch: cur.epoch, accessPub: cur.accessPub, spaces: [] });
    const by = actor.kind === "local" ? "local" : actor.rowId;
    this.o.db.prepare("DELETE FROM account_access WHERE id=1").run();
    this.o.audit.write({ event: "account.access.cleared", deviceId: actor.kind === "device" ? actor.rowId : undefined, detail: `by ${by}; spaces ${cur.spaces.join(",")}` });
    for (const sp of cur.spaces) this.removeSpace(sp, by, this.accountOrGrantRows(), "access-off");
    // What an account row still has came from a grant: it stays, as a grant.
    for (const r of this.o.db.prepare("SELECT * FROM devices WHERE basis='account' AND revoked_at IS NULL").all() as DeviceRow[]) {
      if ((parseSpaces(r.spaces) ?? []).length) this.o.db.prepare("UPDATE devices SET basis='grant', account_epoch=NULL WHERE id=?").run(r.id);
      else this.revoke(r.id, by, "access-off");
    }
  }

  private accountOrGrantRows(): string[] {
    return (this.o.db.prepare("SELECT id FROM devices WHERE revoked_at IS NULL AND basis IN ('account','grant')").all() as { id: string }[]).map((r) => r.id);
  }

  private checkNarrowing(actor: AccessActor, cur: AccountAccess | null, next: { epoch: number; accessPub: string; spaces: string[] }): void {
    const deny = (why: string) => new RpcError("permission_denied", `only a device with credentials to this server can ${why}`);
    if (actor.kind !== "device") return;
    const r = this.row(actor.rowId);
    if (!r || r.revoked_at) throw new RpcError("unauthenticated", "this device was revoked");
    if (!cur) throw deny("turn account access on");
    if (next.epoch !== cur.epoch || next.accessPub !== cur.accessPub) throw deny("change the account access key");
    if (next.spaces.some((x) => !cur.spaces.includes(x))) throw deny("add Spaces to account access");
    // A device restricted to some Spaces (a grant) may only take away Spaces it can use itself.
    const mine = parseSpaces(r.spaces);
    const removed = cur.spaces.filter((x) => !next.spaces.includes(x));
    if (mine && basisOf(r) !== "account" && removed.some((x) => !mine.includes(x)))
      throw new RpcError("permission_denied", "a device can only turn account access off for Spaces it can open");
  }

  /**
   * `ssh` rows not refreshed over SSH for 14 days lose credential status: they become account devices when account access
   * is on (and must prove it like any other), otherwise they are revoked. Cheap; run at admission and periodically.
   */
  sweepCredentials(): { downgraded: string[]; revoked: string[] } {
    const cutoff = this.now() - SSH_PROOF_TTL_MS;
    const rows = this.o.db.prepare("SELECT * FROM devices WHERE basis='ssh' AND revoked_at IS NULL AND COALESCE(ssh_proven_at,0) < ?").all(cutoff) as DeviceRow[];
    const out = { downgraded: [] as string[], revoked: [] as string[] };
    if (!rows.length) return out;
    const acc = this.accountAccess();
    for (const r of rows) {
      if (acc && acc.spaces.length) {
        this.o.db
          .prepare("UPDATE devices SET basis='account', account_epoch=0, spaces=?, scopes=? WHERE id=?")
          .run(JSON.stringify(acc.spaces), JSON.stringify(restrictScopes(ACCOUNT_DEVICE_SCOPES, acc.spaces)), r.id);
        this.o.audit.write({ event: "device.credentials.expired", deviceId: r.id, detail: "not refreshed over SSH for 14 days; now an account device" });
        out.downgraded.push(r.id);
        this.emit("changed", r.id);
      } else {
        this.o.audit.write({ event: "device.credentials.expired", deviceId: r.id, detail: "not refreshed over SSH for 14 days; revoked" });
        this.revoke(r.id, "credential-expiry", "ssh-expired");
        out.revoked.push(r.id);
      }
    }
    return out;
  }

  /**
   * `melon-service auth refresh --bind <edPub>`, run through the device's own SSH login: it still holds credentials.
   * Restores credential status (basis `ssh`, everything this server offers) on the row with that key, and stamps the
   * proof. A key with no row isn't enrolled here by this (enrollment goes through `pair --new-device --bind`).
   */
  refreshSsh(edPub: string): { refreshed: boolean; deviceId?: string } {
    if (!validKey(edPub)) throw new RpcError("invalid_params", "edPub must be a raw Ed25519 key");
    const r = this.o.db.prepare("SELECT * FROM devices WHERE public_key=?").get(edPub) as DeviceRow | undefined;
    if (!r) return { refreshed: false };
    const t = this.now();
    if (basisOf(r) === "ssh" && !r.revoked_at) {
      this.o.db.prepare("UPDATE devices SET ssh_proven_at=? WHERE id=?").run(t, r.id);
    } else {
      this.o.db
        .prepare("UPDATE devices SET basis='ssh', ssh_proven_at=?, scopes=?, spaces=NULL, account_epoch=NULL, revoked_at=NULL, revoke_reason=NULL WHERE id=?")
        .run(t, JSON.stringify(["*"]), r.id);
      this.o.audit.write({ event: "device.credentials.restored", deviceId: r.id, detail: `was ${basisOf(r)}${r.revoked_at ? " (revoked)" : ""}` });
      this.emit("changed", r.id);
    }
    return { refreshed: true, deviceId: r.id };
  }

  /** The server's own Mac (its Core's device key): basis `local`, the only credential holder for local Spaces. */
  markLocal(edPub: string): void {
    if (!validKey(edPub)) return;
    this.o.db.prepare("UPDATE devices SET basis='local' WHERE public_key=? AND COALESCE(basis,'')<>'local'").run(edPub);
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
  basis: basisOf(r),
  ...(r.account_epoch ? { accountEpoch: r.account_epoch } : {}),
  ...(r.ssh_proven_at ? { sshProvenAt: r.ssh_proven_at } : {}),
});
