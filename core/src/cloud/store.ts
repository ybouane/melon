/**
 * What the cloud client keeps on this device. Secrets (the session tokens, the account keyring, a recovery key not yet
 * confirmed as saved) live in the Core's secrets store (AES-GCM under the OS-keychain master key; secrets-store.ts), never
 * in plain files or the environment. Non-secret state (the sync state with its outbox, the vault bookkeeping) is JSON under
 * `<home>/cloud/`, written atomically, so offline edits survive a restart.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteSecret, getSecret, setSecret } from "../secrets-store.js";
import type { Keyring } from "../secure/vault.js";
import { logWarn } from "../log.js";

export interface CloudSession {
  accessToken: string;
  refreshToken: string;
  /** ms since the epoch. */
  expiresAt: number;
  accountId: string;
  email: string;
  deviceId: string;
}

const SESSION = "melon.cloud.session";
const keyringName = (accountId: string) => `melon.cloud.keyring.${accountId}`;
const recoveryName = (accountId: string) => `melon.cloud.recovery.${accountId}`;

export class CloudStore {
  readonly dir: string;
  constructor(readonly home: string) {
    this.dir = join(home, "cloud");
  }

  // ── secrets ──
  session(): CloudSession | null {
    const raw = getSecret(this.home, SESSION);
    if (!raw) return null;
    try {
      const s = JSON.parse(raw) as CloudSession;
      return s && typeof s.accessToken === "string" && typeof s.refreshToken === "string" && typeof s.accountId === "string" && typeof s.deviceId === "string" ? s : null;
    } catch {
      return null;
    }
  }
  saveSession(s: CloudSession | null): void {
    try {
      if (s) setSecret(this.home, SESSION, JSON.stringify(s));
      else deleteSecret(this.home, SESSION);
    } catch (e) {
      logWarn("cloud", "couldn't store the session", e);
    }
  }

  keyring(accountId: string): Keyring | null {
    const raw = getSecret(this.home, keyringName(accountId));
    if (!raw) return null;
    try {
      const k = JSON.parse(raw) as Keyring;
      return k?.v === 1 && k.accountId === accountId && Number.isSafeInteger(k.epoch) && k.keys && typeof k.idKey === "string" ? k : null;
    } catch {
      return null;
    }
  }
  /** False when the keyring couldn't be stored (the caller must not go on as if it had been). */
  saveKeyring(k: Keyring): boolean {
    try {
      setSecret(this.home, keyringName(k.accountId), JSON.stringify(k));
      return true;
    } catch (e) {
      logWarn("cloud", "couldn't store the account key", e);
      return false;
    }
  }
  pendingRecoveryKey(accountId: string): Buffer | null {
    const raw = getSecret(this.home, recoveryName(accountId));
    const b = raw ? Buffer.from(raw, "base64url") : null;
    return b && b.length === 32 ? b : null;
  }
  savePendingRecoveryKey(accountId: string, r: Buffer): void {
    setSecret(this.home, recoveryName(accountId), r.toString("base64url"));
  }
  deletePendingRecoveryKey(accountId: string): void {
    deleteSecret(this.home, recoveryName(accountId));
  }
  /** Signed out (or sync reset): the keyring and any pending recovery key go. */
  forgetKeys(accountId: string): void {
    deleteSecret(this.home, keyringName(accountId));
    deleteSecret(this.home, recoveryName(accountId));
  }

  // ── plain JSON state ──
  readJson<T>(name: string): T | null {
    try {
      return JSON.parse(readFileSync(join(this.dir, name), "utf8")) as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") logWarn("cloud", `couldn't read ${name}`, e);
      return null;
    }
  }
  writeJson(name: string, v: unknown): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = join(this.dir, name);
    writeFileSync(`${f}.tmp`, JSON.stringify(v), { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
    try {
      chmodSync(f, 0o600);
    } catch {
      /* best effort where there are no POSIX permissions */
    }
  }
  removeJson(name: string): void {
    rmSync(join(this.dir, name), { force: true });
  }
}
