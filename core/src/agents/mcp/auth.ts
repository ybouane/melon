/**
 * MCP client identities and pairing (docs/AGENT-SESSIONS.md §14.3).
 *
 * - A token is 32 random bytes (`mlnmcp_<base64url>`), stored only as its SHA-256 in `ag_mcp_clients`, shown once.
 * - External clients are added in Settings ▸ Agents (label + access level) or paired: the `melon-mcp` bridge asks for a
 *   pairing, Melon asks the user (a native card), and on Allow the Core writes the token to
 *   `<home>/mcp/<client>.token` (0600) for the bridge to read. The token never travels over the socket.
 * - Session clients are Melon's own provider processes (Codex): a token per process, written to
 *   `<home>/mcp/sessions/<clientId>.token`, revoked (and the file removed) when the process exits — and all of them at
 *   startup, since a restarted Core has no provider process left.
 *
 * Any process of the user can reach the socket: a token is identity and an access level, not a boundary against the
 * user's own processes.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpAccess, McpClientInfo, McpPairingRequest } from "@melon/types";
import { RpcError } from "@melon/rpc-protocol";
import { openSqlite, type Db } from "../../remote/db.js";
import { isMcpAccess } from "../../capabilities.js";
import { logWarn } from "../../log.js";

export const TOKEN_PREFIX = "mlnmcp_";
const PAIRING_TTL_MS = 5 * 60_000;
/** Pairings waiting at once (a runaway loop of bridges can't flood the user with cards). */
const MAX_PENDING_PAIRINGS = 8;
const REVOKED_KEEP_MS = 30 * 24 * 3600_000;

const MCP_CLIENTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ag_mcp_clients (
    client_id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL, access TEXT NOT NULL, token_hash TEXT NOT NULL,
    thread_id TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
  );
`;

const hashToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");
const newToken = (): string => TOKEN_PREFIX + randomBytes(32).toString("base64url");

/** A client's file name: what the bridge calls itself (`--client`), letters, digits, `-` and `_`. */
export function clientSlug(name: unknown): string {
  const s = (typeof name === "string" ? name : "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return s || "mcp-client";
}

interface Row {
  client_id: string;
  label: string;
  kind: string;
  access: string;
  token_hash: string;
  thread_id: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

const info = (r: Row): McpClientInfo => ({
  clientId: r.client_id,
  label: r.label,
  kind: r.kind === "session" ? "session" : "external",
  access: isMcpAccess(r.access) ? r.access : "read-only",
  ...(r.thread_id ? { threadId: r.thread_id as McpClientInfo["threadId"] } : {}),
  createdAt: r.created_at,
  ...(r.last_used_at ? { lastUsedAt: r.last_used_at } : {}),
  ...(r.revoked_at ? { revokedAt: r.revoked_at } : {}),
});

interface Pairing extends McpPairingRequest {
  slug: string;
  status: "pending" | "approved" | "denied" | "expired";
  waiters: Set<() => void>;
}

export type PairingStatus = "pending" | "approved" | "denied" | "expired";

export class McpAuth {
  readonly db: Db;
  private pairings = new Map<string, Pairing>();
  private lastTouch = new Map<string, number>();
  /** Clients changed (Settings refreshes) / a pairing arrived or was answered. */
  onChange: (() => void) | null = null;
  onPairing: ((p: McpPairingRequest) => void) | null = null;
  onPairingResolved: ((pairingId: string, approved: boolean) => void) | null = null;

  constructor(
    db: Db | null,
    readonly home: string,
  ) {
    this.db = db ?? openSqlite(":memory:");
    this.db.exec(MCP_CLIENTS_SCHEMA);
  }

  get dir(): string {
    return join(this.home, "mcp");
  }

  /** Startup: tokens of provider processes that no longer exist are revoked; old revoked rows go. */
  init(): void {
    const now = Date.now();
    for (const r of this.db.prepare("SELECT client_id FROM ag_mcp_clients WHERE kind='session' AND revoked_at IS NULL").all() as Array<{ client_id: string }>)
      this.revoke(r.client_id, { quiet: true });
    this.db.prepare("DELETE FROM ag_mcp_clients WHERE revoked_at IS NOT NULL AND revoked_at < ?").run(now - REVOKED_KEEP_MS);
    try {
      rmSync(join(this.dir, "sessions"), { recursive: true, force: true });
    } catch {
      /* nothing left behind */
    }
  }

  create(o: { label: string; kind: "external" | "session"; access: McpAccess; threadId?: string }): { client: McpClientInfo; token: string } {
    const label = o.label.trim().slice(0, 120);
    if (!label) throw new RpcError("invalid_params", "Give the client a name.");
    if (!isMcpAccess(o.access)) throw new RpcError("invalid_params", "Unknown access level.");
    const token = newToken();
    const clientId = `${o.kind === "session" ? "s" : "c"}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = Date.now();
    this.db
      .prepare("INSERT INTO ag_mcp_clients(client_id,label,kind,access,token_hash,thread_id,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(clientId, label, o.kind, o.access, hashToken(token), o.threadId ?? null, now);
    if (o.kind === "external") this.onChange?.();
    return { client: this.get(clientId)!, token };
  }

  get(clientId: string): McpClientInfo | undefined {
    const r = this.db.prepare("SELECT * FROM ag_mcp_clients WHERE client_id=?").get(clientId) as Row | undefined;
    return r ? info(r) : undefined;
  }

  /** The live client a token belongs to; null = unknown or revoked. */
  verify(token: string | undefined): McpClientInfo | null {
    if (!token || !token.startsWith(TOKEN_PREFIX) || token.length > 128) return null;
    const r = this.db.prepare("SELECT * FROM ag_mcp_clients WHERE token_hash=?").get(hashToken(token)) as Row | undefined;
    if (!r || r.revoked_at) return null;
    const now = Date.now();
    if (now - (this.lastTouch.get(r.client_id) ?? 0) > 60_000) {
      this.lastTouch.set(r.client_id, now);
      try {
        this.db.prepare("UPDATE ag_mcp_clients SET last_used_at=? WHERE client_id=?").run(now, r.client_id);
      } catch {
        /* a busy DB only costs the "last used" date */
      }
    }
    return info({ ...r, last_used_at: now });
  }

  list(includeRevoked = false): McpClientInfo[] {
    const rows = this.db.prepare(`SELECT * FROM ag_mcp_clients ${includeRevoked ? "" : "WHERE revoked_at IS NULL"} ORDER BY created_at DESC`).all() as Row[];
    return rows.map(info);
  }

  revoke(clientId: string, o: { quiet?: boolean } = {}): boolean {
    const r = this.db.prepare("SELECT kind FROM ag_mcp_clients WHERE client_id=? AND revoked_at IS NULL").get(clientId) as { kind: string } | undefined;
    if (!r) return false;
    this.db.prepare("UPDATE ag_mcp_clients SET revoked_at=? WHERE client_id=?").run(Date.now(), clientId);
    if (r.kind === "session") rmSync(this.sessionTokenFile(clientId), { force: true });
    if (!o.quiet && r.kind === "external") this.onChange?.();
    return true;
  }

  /** Revoke every live session token of a thread (its provider process exited). */
  revokeThread(threadId: string): number {
    let n = 0;
    for (const r of this.db.prepare("SELECT client_id FROM ag_mcp_clients WHERE kind='session' AND thread_id=? AND revoked_at IS NULL").all(threadId) as Array<{ client_id: string }>)
      if (this.revoke(r.client_id)) n++;
    return n;
  }

  // ── session tokens (Melon's own Codex processes) ─────────────────────────────────────────────────────────────────

  sessionTokenFile(clientId: string): string {
    return join(this.dir, "sessions", `${clientId.replace(/[^\w-]/g, "_")}.token`);
  }

  /** A token for one provider process of `threadId`, in a 0600 file (the provider's config names the file, not the
   *  secret). Revoke it with `revoke(clientId)` when the process exits. */
  mintSession(threadId: string, label: string, access: McpAccess): { clientId: string; tokenFile: string } {
    const { client, token } = this.create({ label, kind: "session", access, threadId });
    const file = this.sessionTokenFile(client.clientId);
    writeSecret(file, token);
    return { clientId: client.clientId, tokenFile: file };
  }

  // ── pairing (the bridge's first run) ─────────────────────────────────────────────────────────────────────────────

  tokenFile(slug: string): string {
    return join(this.dir, `${clientSlug(slug)}.token`);
  }

  requestPairing(o: { client?: unknown; label?: unknown; cwd?: unknown; pid?: unknown }): { pairingId: string; expiresAt: number; tokenFile: string } {
    this.expirePairings();
    const slug = clientSlug(o.client);
    // The same client asking again (a second bridge of it, a retry) waits on the same pairing.
    for (const p of this.pairings.values())
      if (p.slug === slug && p.status === "pending") return { pairingId: p.pairingId, expiresAt: p.expiresAt, tokenFile: this.tokenFile(slug) };
    if ([...this.pairings.values()].filter((p) => p.status === "pending").length >= MAX_PENDING_PAIRINGS)
      throw new RpcError("rate_limited", "Too many MCP clients are waiting to be allowed. Answer them in Melon first.");
    const label = (typeof o.label === "string" && o.label.trim() ? o.label.trim() : slug).slice(0, 120);
    const now = Date.now();
    const p: Pairing = {
      pairingId: `p_${randomBytes(16).toString("base64url")}`,
      label,
      ...(typeof o.cwd === "string" && o.cwd ? { cwd: o.cwd.slice(0, 1024) } : {}),
      ...(typeof o.pid === "number" && Number.isInteger(o.pid) ? { pid: o.pid } : {}),
      requestedAt: now,
      expiresAt: now + PAIRING_TTL_MS,
      slug,
      status: "pending",
      waiters: new Set(),
    };
    this.pairings.set(p.pairingId, p);
    this.onPairing?.(publicPairing(p));
    return { pairingId: p.pairingId, expiresAt: p.expiresAt, tokenFile: this.tokenFile(slug) };
  }

  pendingPairings(): McpPairingRequest[] {
    this.expirePairings();
    return [...this.pairings.values()].filter((p) => p.status === "pending").map(publicPairing);
  }

  /** The pairing's state, waiting up to `timeoutMs` (≤ 45 s) while it's pending. */
  pairingStatus(pairingId: string, timeoutMs = 0): Promise<PairingStatus> {
    this.expirePairings();
    const p = this.pairings.get(pairingId);
    if (!p) return Promise.resolve("expired");
    if (p.status !== "pending" || timeoutMs <= 0) return Promise.resolve(p.status);
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        p.waiters.delete(done);
        resolve(p.status);
      };
      const timer = setTimeout(done, Math.min(45_000, Math.max(0, p.expiresAt - Date.now()), timeoutMs));
      p.waiters.add(done);
    });
  }

  answerPairing(pairingId: string, approve: boolean, access: McpAccess = "approval-required"): McpClientInfo | undefined {
    this.expirePairings();
    const p = this.pairings.get(pairingId);
    if (!p || p.status !== "pending") throw new RpcError("not_found", "That request is no longer waiting.");
    let client: McpClientInfo | undefined;
    if (approve) {
      if (!isMcpAccess(access)) throw new RpcError("invalid_params", "Unknown access level.");
      // A token file left from an earlier pairing of the same client is replaced (that client stays listed in
      // Settings until the user removes it).
      const { client: c, token } = this.create({ label: p.label, kind: "external", access });
      try {
        writeSecret(this.tokenFile(p.slug), token);
      } catch (e) {
        this.revoke(c.clientId, { quiet: true });
        throw new RpcError("internal", `Couldn't save the client's token: ${(e as Error).message}`);
      }
      client = c;
    }
    p.status = approve ? "approved" : "denied";
    for (const w of [...p.waiters]) w();
    this.onPairingResolved?.(pairingId, approve);
    this.onChange?.();
    // Kept a while so a bridge polling late still learns the answer.
    setTimeout(() => this.pairings.delete(pairingId), 60_000).unref?.();
    return client;
  }

  private expirePairings(): void {
    const now = Date.now();
    for (const p of this.pairings.values()) {
      if (p.status === "pending" && p.expiresAt <= now) {
        p.status = "expired";
        for (const w of [...p.waiters]) w();
        this.onPairingResolved?.(p.pairingId, false);
      }
      if (p.status !== "pending" && p.expiresAt + 60_000 < now) this.pairings.delete(p.pairingId);
    }
  }

  dispose(): void {
    for (const p of this.pairings.values()) for (const w of [...p.waiters]) w();
  }
}

function publicPairing(p: Pairing): McpPairingRequest {
  return {
    pairingId: p.pairingId,
    label: p.label,
    ...(p.cwd ? { cwd: p.cwd } : {}),
    ...(p.pid ? { pid: p.pid } : {}),
    requestedAt: p.requestedAt,
    expiresAt: p.expiresAt,
  };
}

/** Write a secret to a user-only file (atomically, so a reader never sees half a token). */
function writeSecret(file: string, secret: string): void {
  const dir = join(file, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch (e) {
    logWarn("agents", "could not restrict the MCP token folder", e);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, secret + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  if (!existsSync(file)) throw new Error("the token file wasn't written");
}
