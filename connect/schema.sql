-- Melon Connect control plane (Cloudflare D1). Apply with: wrangler d1 execute melon-connect --file=schema.sql
CREATE TABLE IF NOT EXISTS environments (
  id            TEXT PRIMARY KEY,           -- the Core's persistent environmentId
  owner         TEXT NOT NULL,              -- OIDC `sub` of the account that registered it
  name          TEXT NOT NULL,
  public_key    TEXT NOT NULL,              -- environment Ed25519 public key (raw, base64url)
  fingerprint   TEXT NOT NULL,
  hostname      TEXT,                       -- stable tunnel hostname
  tunnel_id     TEXT,
  dns_record_id TEXT,
  local_port    INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  revoked_at    INTEGER
);
CREATE INDEX IF NOT EXISTS environments_owner ON environments(owner);
CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, scope TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL);
