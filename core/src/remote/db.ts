/** SQLite state for the environment (authorized devices, invitations, durable agent sessions + events). */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// better-sqlite3 is an optional native dependency; load it lazily so a Core without it still boots (local-only).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = any;

const SCHEMA_VERSION = 4;

export function openDb(home: string, file = "state.db"): Db {
  mkdirSync(join(home, "environment"), { recursive: true, mode: 0o700 });
  const require = createRequire(import.meta.url);
  let Database: new (path: string) => Db;
  try {
    Database = require("better-sqlite3");
  } catch (e) {
    throw new Error(
      `better-sqlite3 is required for Melon Remote state but could not be loaded: ${(e as Error).message}`,
    );
  }
  const db = new Database(join(home, "environment", file));
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const row = db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
  let v = row ? Number(row.value) : 0;
  if (v < 1) {
    db.exec(`
      CREATE TABLE devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER
      );
      CREATE TABLE pairing_tokens (
        hash TEXT PRIMARY KEY, scopes TEXT NOT NULL, bind_key TEXT, label TEXT,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER
      );
    `);
    v = 1;
  }
  if (v < 2) {
    db.exec(`
      CREATE TABLE agent_sessions (
        run_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, adapter TEXT NOT NULL, model TEXT NOT NULL,
        provider_session TEXT, state TEXT NOT NULL, run_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, interrupted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE agent_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, ts INTEGER NOT NULL, event_json TEXT NOT NULL
      );
      CREATE INDEX agent_events_run ON agent_events(run_id, seq);
    `);
    v = 2;
  }
  if (v < 3) {
    // Melon Mobile: Space-restricted devices. NULL = unrestricted, so every existing pairing keeps working.
    db.exec(`
      ALTER TABLE devices ADD COLUMN spaces TEXT;
      ALTER TABLE pairing_tokens ADD COLUMN spaces TEXT;
    `);
    v = 3;
  }
  if (v < 4) {
    // Protocol v2: devices carry their Noise static and HPKE keys and the id they chose; invitations replace bearer
    // pairing tokens (stored hashed, single use, with an approval step unless created by an administrator); bearer
    // sessions are gone (a session is a live Noise channel, never a stored credential). Existing devices keep working:
    // they are matched by their Ed25519 key, marked `legacy` until they connect over v2.
    // One transaction (with the version bump): an upgrade interrupted halfway leaves the v3 schema intact.
    db.transaction(() => {
    db.exec(`
      ALTER TABLE devices ADD COLUMN client_id TEXT;
      ALTER TABLE devices ADD COLUMN static_key TEXT;
      ALTER TABLE devices ADD COLUMN enc_key TEXT;
      ALTER TABLE devices ADD COLUMN platform TEXT;
      ALTER TABLE devices ADD COLUMN approved_by TEXT;
      UPDATE devices SET approved_by='legacy' WHERE approved_by IS NULL;
      CREATE TABLE invitations (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, scopes TEXT NOT NULL, spaces TEXT,
        pre_approved INTEGER NOT NULL DEFAULT 0, bound_key TEXT, label TEXT, created_by TEXT,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT,
        failures INTEGER NOT NULL DEFAULT 0
      );
      DROP TABLE IF EXISTS sessions;
      DROP TABLE IF EXISTS pairing_tokens;
    `);
    db.prepare("INSERT INTO meta(key,value) VALUES('schema','4') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
    })();
    v = 4;
  }
  db.prepare("INSERT INTO meta(key,value) VALUES('schema',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    String(Math.max(v, SCHEMA_VERSION)),
  );
}
