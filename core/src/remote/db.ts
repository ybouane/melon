/** SQLite state for the environment (authorized devices, invitations, durable agent sessions + events). */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * Node's built-in SQLite (`node:sqlite`, no native addon: nothing to compile per platform or libc). It needs Node 22.13+
 * (unflagged there); the runtime ships Node 22 LTS. The file format is plain SQLite, so state written earlier by
 * better-sqlite3 opens unchanged. It's loaded lazily so a Core on an older Node still boots (local-only).
 */
type Param = string | number | bigint | null | Uint8Array;
interface NodeStatement {
  run(...p: Param[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...p: Param[]): Record<string, unknown> | undefined;
  all(...p: Param[]): Record<string, unknown>[];
}
interface NodeDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeStatement;
  close(): void;
}

/** A prepared statement (the subset of better-sqlite3's API the Core uses; rows are plain objects). */
export interface Statement {
  run(...p: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get(...p: unknown[]): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  all(...p: unknown[]): any[];
}

export interface Db {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  /** `fn` in one transaction (BEGIN IMMEDIATE … COMMIT, ROLLBACK on a throw). Not reentrant. */
  transaction<T>(fn: () => T): () => T;
  close(): void;
}

let sqlite: { DatabaseSync: new (path: string) => NodeDatabase } | null = null;

/** `node:sqlite` without its one-time ExperimentalWarning on stderr (it's stable enough for this, and pinned). */
function loadSqlite(): { DatabaseSync: new (path: string) => NodeDatabase } {
  if (sqlite) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    const msg = typeof w === "string" ? w : w?.message;
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string } | undefined)?.type ?? (w as Error)?.name;
    if (type === "ExperimentalWarning" && /SQLite/i.test(String(msg))) return;
    return (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite") as typeof sqlite;
  } catch (e) {
    throw new Error(
      process.versions.bun
        ? `Melon Server state needs node:sqlite, which Bun ${process.versions.bun} doesn't provide: ${(e as Error).message}`
        : `Melon Server state needs Node.js 22.13 or newer (node:sqlite); this is ${process.version}: ${(e as Error).message}`,
    );
  } finally {
    process.emitWarning = emit;
  }
  return sqlite!;
}

// better-sqlite3 bound `undefined` as NULL and booleans as 0/1; node:sqlite rejects both.
const bind = (p: unknown[]): Param[] =>
  p.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : (v as Param)));
const plain = <T extends object | undefined>(r: T): T => (r ? ({ ...r } as T) : r);

class SqliteDb implements Db {
  private inTx = false;
  constructor(private readonly db: NodeDatabase) {}
  exec(sql: string): void {
    this.db.exec(sql);
  }
  prepare(sql: string): Statement {
    const st = this.db.prepare(sql);
    return {
      run: (...p) => {
        const r = st.run(...bind(p));
        return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
      },
      get: (...p) => plain(st.get(...bind(p))),
      all: (...p) => st.all(...bind(p)).map(plain),
    };
  }
  transaction<T>(fn: () => T): () => T {
    return () => {
      if (this.inTx) return fn();
      this.db.exec("BEGIN IMMEDIATE");
      this.inTx = true;
      try {
        const r = fn();
        this.db.exec("COMMIT");
        return r;
      } catch (e) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* already rolled back */
        }
        throw e;
      } finally {
        this.inTx = false;
      }
    };
  }
  close(): void {
    this.db.close();
  }
}

/** Open (or create) a SQLite database file with node:sqlite, wrapped in the Core's small API. */
export function openSqlite(path: string): Db {
  const { DatabaseSync } = loadSqlite();
  return new SqliteDb(new DatabaseSync(path));
}

const SCHEMA_VERSION = 5;

export function openDb(home: string, file = "state.db"): Db {
  mkdirSync(join(home, "environment"), { recursive: true, mode: 0o700 });
  const db = openSqlite(join(home, "environment", file));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  // better-sqlite3 waited up to 5 s on a lock held by another connection (the CLI next to a running server).
  db.exec("PRAGMA busy_timeout = 5000");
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
  if (v < 5) {
    // Account access (docs/ACCOUNT-ACCESS.md): every row says why it exists (`basis`): `ssh` = administrative enrollment
    // through the device's own SSH login (real credentials, kept until revoked), `account` = admitted by the account's
    // access key, `grant` = approved by another device or an invitation, `local` = the server's own Mac. Existing rows:
    // SSH-enrolled (pre-approved by `pair --new-device`, never a phone) → `ssh` (`ssh_proven_at` is legacy: servers of
    // the 14-day era expired SSH enrollment; no longer read); everything else keeps working as a `grant`. The server's own device is marked `local` at startup.
    const now = Date.now();
    db.transaction(() => {
      db.exec(`
        ALTER TABLE devices ADD COLUMN basis TEXT;
        ALTER TABLE devices ADD COLUMN account_epoch INTEGER;
        ALTER TABLE devices ADD COLUMN ssh_proven_at INTEGER;
        ALTER TABLE devices ADD COLUMN revoke_reason TEXT;
        CREATE TABLE account_access (
          id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL, access_pub TEXT NOT NULL, spaces TEXT NOT NULL,
          set_by TEXT NOT NULL, set_at INTEGER NOT NULL
        );
      `);
      db.prepare(
        "UPDATE devices SET basis='ssh', ssh_proven_at=? WHERE approved_by='admin-cli' AND lower(COALESCE(platform,'')) NOT IN ('ios','ipados','iphoneos')",
      ).run(now);
      db.exec("UPDATE devices SET basis='grant' WHERE basis IS NULL");
      db.exec("UPDATE devices SET revoke_reason='explicit' WHERE revoked_at IS NOT NULL");
      db.prepare("INSERT INTO meta(key,value) VALUES('schema','5') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
    })();
    v = 5;
  }
  db.prepare("INSERT INTO meta(key,value) VALUES('schema',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    String(Math.max(v, SCHEMA_VERSION)),
  );
}
