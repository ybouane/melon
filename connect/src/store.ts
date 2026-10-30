import type { D1Database, EnvironmentRow, Store } from "./types.js";

export class MemoryStore implements Store {
  envs = new Map<string, EnvironmentRow>();
  nonces = new Map<string, { scope: string; expiresAt: number }>();
  auditLog: { event: string; detail: Record<string, unknown> }[] = [];
  async getEnvironment(id: string) { return this.envs.get(id) ?? null; }
  async listByOwner(owner: string) { return [...this.envs.values()].filter((e) => e.owner === owner && !e.revokedAt); }
  async listAll() { return [...this.envs.values()]; }
  async putEnvironment(row: EnvironmentRow) { this.envs.set(row.id, { ...row }); }
  async deleteEnvironment(id: string) { this.envs.delete(id); }
  async putNonce(nonce: string, scope: string, expiresAt: number) { this.nonces.set(nonce, { scope, expiresAt }); }
  async consumeNonce(nonce: string, scope: string, now: number) {
    const n = this.nonces.get(nonce);
    this.nonces.delete(nonce);
    return !!n && n.scope === scope && n.expiresAt > now;
  }
  async gcNonces(now: number) { for (const [k, v] of this.nonces) if (v.expiresAt <= now) this.nonces.delete(k); }
  async audit(event: string, detail: Record<string, unknown>) { this.auditLog.push({ event, detail }); }
}

export class D1Store implements Store {
  constructor(private db: D1Database) {}
  private row(r: Record<string, unknown> | null): EnvironmentRow | null {
    if (!r) return null;
    return { id: r.id as string, owner: r.owner as string, name: r.name as string, publicKey: r.public_key as string, fingerprint: r.fingerprint as string, hostname: (r.hostname as string) ?? null, tunnelId: (r.tunnel_id as string) ?? null, dnsRecordId: (r.dns_record_id as string) ?? null, localPort: r.local_port as number, createdAt: r.created_at as number, lastSeenAt: r.last_seen_at as number, revokedAt: (r.revoked_at as number) ?? null };
  }
  async getEnvironment(id: string) { return this.row(await this.db.prepare("SELECT * FROM environments WHERE id=?").bind(id).first()); }
  async listByOwner(owner: string) { return ((await this.db.prepare("SELECT * FROM environments WHERE owner=? AND revoked_at IS NULL ORDER BY created_at").bind(owner).all<Record<string, unknown>>()).results ?? []).map((r) => this.row(r)!); }
  async listAll() { return ((await this.db.prepare("SELECT * FROM environments").all<Record<string, unknown>>()).results ?? []).map((r) => this.row(r)!); }
  async putEnvironment(e: EnvironmentRow) {
    await this.db.prepare(
      `INSERT INTO environments(id,owner,name,public_key,fingerprint,hostname,tunnel_id,dns_record_id,local_port,created_at,last_seen_at,revoked_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, public_key=excluded.public_key, fingerprint=excluded.fingerprint, hostname=excluded.hostname,
         tunnel_id=excluded.tunnel_id, dns_record_id=excluded.dns_record_id, local_port=excluded.local_port, last_seen_at=excluded.last_seen_at, revoked_at=excluded.revoked_at`,
    ).bind(e.id, e.owner, e.name, e.publicKey, e.fingerprint, e.hostname, e.tunnelId, e.dnsRecordId, e.localPort, e.createdAt, e.lastSeenAt, e.revokedAt).run();
  }
  async deleteEnvironment(id: string) { await this.db.prepare("DELETE FROM environments WHERE id=?").bind(id).run(); }
  async putNonce(nonce: string, scope: string, expiresAt: number) { await this.db.prepare("INSERT INTO nonces(nonce,scope,expires_at) VALUES(?,?,?)").bind(nonce, scope, expiresAt).run(); }
  async consumeNonce(nonce: string, scope: string, now: number) {
    // DELETE ... RETURNING semantics via changes(): exactly one caller can consume a nonce.
    const r = await this.db.prepare("DELETE FROM nonces WHERE nonce=? AND scope=? AND expires_at>?").bind(nonce, scope, now).run();
    return (r.meta?.changes ?? 0) === 1;
  }
  async gcNonces(now: number) { await this.db.prepare("DELETE FROM nonces WHERE expires_at<=?").bind(now).run(); }
  async audit(event: string, detail: Record<string, unknown>) { await this.db.prepare("INSERT INTO audit(ts,event,detail) VALUES(?,?,?)").bind(Date.now(), event, JSON.stringify(detail)).run(); }
}
