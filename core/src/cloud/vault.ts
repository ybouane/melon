/**
 * The vault controller (docs/SYNC-E2E.md): decides, before every sync round, whether this device may sync and with which
 * keyring; creates the vault (first device), asks for / approves / declines the account key, recovers with the 24 words,
 * rotates the key when a device is removed, keeps this device's sealed profile. The cryptography is `secure/vault.ts`
 * (shared byte-for-byte with the Swift package through fixtures/vault-vectors.json); this file is the protocol around it,
 * ported from the macOS client (Cloud/CloudVault.swift).
 */
import { createHash } from "node:crypto";
import type { CloudAccount, RawDevice } from "./account.js";
import { newRecoveryKey, parseRecoveryWords, recoveryWords } from "./bip39.js";
import type { CloudClient } from "./client.js";
import { CloudError } from "./errors.js";
import type { CloudStore } from "./store.js";
import { verifyMessage } from "../remote/crypto.js";
import { canon, displayFingerprint } from "../secure/session.js";
import {
  anchorOf,
  authorityKey,
  cleanProfile,
  continuesAnchor,
  deviceKeyStatement,
  envelopeStatement,
  selfStatement,
  type KeyringAnchor,
  isSealed,
  newKeyring,
  openDeviceProfile,
  openEnvelope,
  openJoinProfile,
  openRecord,
  openRecovery,
  rotate,
  sealDeviceProfile,
  sealEnvelope,
  sealJoinProfile,
  sealRecovery,
  withNewRecovery,
  type DeviceProfile,
  type Keyring,
} from "../secure/vault.js";
import { logWarn } from "../log.js";

/** This device's long-term keys (the Core's device identity, remote/device.ts). */
export interface VaultIdentity {
  id?: string;
  publicKey: string;
  encPublicKey: string;
  sign(m: string | Buffer): string;
  encPrivateKey(): Buffer;
}

/** "changed": the account's sync was set up again elsewhere; nothing syncs until the person accepts the new key. */
export type VaultPhase = "off" | "checking" | "ready" | "setup" | "waiting" | "declined" | "changed" | "failed";

export interface VaultEnvelope {
  epoch: number;
  sealed: string;
  issuer: string;
  sig: string;
}
export interface VaultKeyRequest {
  deviceId: string;
  name: string;
  platform: string | null;
  publicKey: string | null;
  encPublicKey: string | null;
  requestedAt: number;
  /** The requester's profile sealed to THIS device, as sent. */
  profile: string | null;
  /** The three words to compare with the new device's screen. */
  words: string | null;
  expiresAt: number;
  /** The new device runs a build that doesn't sign its encryption key: the approval screen says so. */
  unsigned: boolean;
}
export interface VaultHolder {
  deviceId: string;
  epoch: number;
  issuer: string;
  sig: string;
  sealedHash: string;
}
export interface VaultInfo {
  epoch: number | null;
  envelope: VaultEnvelope | null;
  hasRecovery: boolean;
  requests: Record<string, unknown>[];
  holders: VaultHolder[];
  /** No vault now, but the account had one. */
  hadVault?: boolean;
  /** Whether this device's envelope lets it manage the vault (absent: an older service). */
  trusted?: boolean;
  authority?: string | null;
}

export const REQUEST_TTL_MS = 15 * 60 * 1000;
export const UNNAMED_DEVICE = "A new device";

/** `SYNC-E2E §4`: the first 3 groups of the device's display fingerprint, upper case ("YWD7 K3F7 7ZD2"). */
export const deviceWords = (edPubB64u: string): string => displayFingerprint(edPubB64u).split("-").slice(0, 3).join(" ").toUpperCase();

/** Short stable fingerprint of the sealed bytes, to notice a replaced envelope at the same epoch. */
export const envelopeHash = (sealed: string): string => createHash("sha256").update(Buffer.from(sealed, "utf8")).digest("base64url");

export type Decision = { kind: "create" } | { kind: "ready" } | { kind: "open"; env: VaultEnvelope } | { kind: "request" };

export function decide(v: VaultInfo, stored: Keyring | null, openedEnvelope: string | null | undefined): Decision {
  if (v.epoch == null) return { kind: "create" };
  if (!v.envelope || v.envelope.epoch !== v.epoch) return { kind: "request" };
  if (stored && stored.epoch === v.epoch && envelopeHash(v.envelope.sealed) === openedEnvelope) return { kind: "ready" };
  return { kind: "open", env: v.envelope };
}

/** Whether to (re)send a key request: never after a decline (the person asks again), else when none is pending. */
export function shouldRequest(lastRequestedAt: number | null | undefined, declined: boolean, now = Date.now()): boolean {
  if (declined) return false;
  if (!lastRequestedAt) return true;
  return now - lastRequestedAt > REQUEST_TTL_MS - 30_000;
}

/** §4 existing-data check over one page: true when a record opens, false when sealed records exist and none opened, null for only tombstones. */
export function opensExistingData(k: Keyring, records: Record<string, unknown>[]): boolean | null {
  let sawData = false;
  for (const r of records) {
    if (typeof r.collection !== "string" || typeof r.id !== "string" || !r.data || typeof r.data !== "object") continue;
    sawData = true;
    if (isSealed(r.data) && openRecord(k, r.collection, r.id, r.data) !== null) return true;
  }
  return sawData ? false : null;
}

/** Verified holders (SYNC-E2E §4): who gets the new key on a rotation. */
export function verifiedHolders(holders: VaultHolder[], known: Set<string>, me: string, accountId: string, publicKeys: Record<string, string>, removed?: string | null): Set<string> {
  const trusted = new Set([...known, me]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const h of holders) {
      if (trusted.has(h.deviceId) || !trusted.has(h.issuer) || h.issuer === h.deviceId) continue;
      const pk = publicKeys[h.issuer];
      if (!pk) continue;
      const stmt = `melon-envelope/1\n${canonStatement(accountId, h.deviceId, h.epoch, h.sealedHash, h.issuer)}`;
      if (verifyMessage(pk, stmt, h.sig)) {
        trusted.add(h.deviceId);
        changed = true;
      }
    }
  }
  if (removed) trusted.delete(removed);
  return trusted;
}

// `envelopeStatement` hashes the sealed bytes itself; holders carry the hash already, so build the same canon here.
const canonStatement = (accountId: string, deviceId: string, epoch: number, sealedHash: string, issuer: string): string => canon({ accountId, deviceId, epoch, sealedHash, issuer });

/** The devices a rotation seals the new keyring to: remaining devices with an encryption key that are verified holders, always this one. */
export function rotationTargets(devices: RawDevice[], holders: Set<string>, me: string, removed?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of devices) {
    if (typeof d.id !== "string" || d.id === removed || typeof d.encPublicKey !== "string") continue;
    if (d.id === me || holders.has(d.id)) out[d.id] = d.encPublicKey;
  }
  return out;
}

const signedBy = (publicKey: string | null | undefined, message: string, sig: string): boolean => {
  try {
    return !!publicKey && verifyMessage(publicKey, message, sig);
  } catch {
    return false;
  }
};

/** A rotation target without a sealed profile naming its keys: the keys approved earlier, else a valid signature; an older build has neither. */
export function keyStillTrusted(accountId: string, d: RawDevice, pin?: { ed: string; enc: string }): boolean {
  if (pin) return pin.enc === d.encPublicKey && pin.ed === d.publicKey;
  const sig = d.encSig;
  return typeof sig !== "string" || signedBy(d.publicKey, deviceKeyStatement(accountId, d.id, String(d.encPublicKey)), sig);
}

export class VaultFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultFailure";
  }
}

interface Meta {
  accountId: string;
  recoveryConfirmed: boolean;
  /** Devices known locally to hold the key: where a rotation's verified holders start from. */
  holders: string[];
  envelopeHash: string | null;
  requestedAt: number | null;
  declined: boolean;
  needsSelfEnvelope: boolean;
  /** What this device's sealed profile on Melon Cloud was last made from (`epoch|name`). */
  profileStamp: string | null;
  /** The device keys last registered with the account. */
  deviceKeyStamp: string | null;
  /** Other devices' keys as this one approved or sealed to them: a key that changes afterwards gets nothing. */
  pins: Record<string, { ed: string; enc: string }>;
  /** A device was removed and the key hasn't changed since: retried until it has. */
  pendingRotation: { removed: string[]; epoch: number } | null;
  /** Who Melon Cloud listed as holding the current epoch's key: one vanishing from it (and the account) was removed. */
  seenHolders: { epoch: number; ids: string[] } | null;
}
const metaFile = "vault.json";
/** Kept through sign-outs: what this device last held, per account. */
const anchorFile = (accountId: string) => `anchor-${accountId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`;
const freshMeta = (accountId: string): Meta => ({ accountId, recoveryConfirmed: true, holders: [], envelopeHash: null, requestedAt: null, declined: false, needsSelfEnvelope: false, profileStamp: null, deviceKeyStamp: null, pins: {}, pendingRotation: null, seenHolders: null });

/** The keyring offered isn't the one this device held (or a rotation of it). */
class KeyringChanged extends Error {
  constructor(readonly id: string) {
    super("Sync was reset on another device.");
  }
}

export type Gate = { kind: "ready"; keyring: Keyring } | { kind: "legacy" } | { kind: "locked" };

export interface VaultHooks {
  /** The keyring changed. `fresh`: this device now holds the key of an account it didn't sync with under it. */
  keyringChanged(fresh: boolean): void;
  /** Ask for a sync round soon. */
  syncSoon(): void;
  /** Something the UI shows changed. */
  changed(): void;
  /** A device was removed and the key rotated: the account's servers revoke it too (docs/ACCOUNT-ACCESS.md §4). */
  deviceRemoved?(edPub: string | null): Promise<void> | void;
}

export class CloudVault {
  phase: VaultPhase = "off";
  private _keyring: Keyring | null = null;
  /** The account keyring this device holds. Read from the secrets store on first use, so edits made offline after a restart are queued. */
  get keyring(): Keyring | null {
    if (!this._keyring) {
      const a = this.accountId;
      if (a) this._keyring = this.store.keyring(a);
    }
    return this._keyring;
  }
  set keyring(k: Keyring | null) {
    this._keyring = k;
  }
  failure: string | null = null;
  /** Key requests from other devices (on a device holding the key), names opened. */
  requests: VaultKeyRequest[] = [];
  /** A failure that doesn't stop sync (a rotation that didn't go through). */
  notice: string | null = null;
  private meta: Meta | null = null;
  private lastChecked = 0;
  private dirty = true;
  private lastFailure = 0;
  private setupKey: Buffer | null = null;
  private openedProfiles = new Map<string, DeviceProfile | null>();
  hooks: VaultHooks = { keyringChanged() {}, syncSoon() {}, changed() {} };

  constructor(
    private readonly client: CloudClient,
    private readonly account: CloudAccount,
    private readonly store: CloudStore,
    private readonly identity: () => VaultIdentity,
    private readonly self: () => DeviceProfile,
  ) {}

  private get accountId(): string | null {
    return this.account.session?.accountId ?? null;
  }
  private get deviceId(): string | null {
    return this.account.session?.deviceId ?? null;
  }

  // ── persistent bookkeeping ──
  private loadMeta(accountId: string): Meta {
    if (this.meta?.accountId === accountId) return this.meta;
    const m = this.store.readJson<Meta>(metaFile);
    this.meta = m && m.accountId === accountId ? { ...freshMeta(accountId), ...m } : freshMeta(accountId);
    return this.meta;
  }
  private updateMeta(f: (m: Meta) => void): void {
    const a = this.accountId;
    if (!a) return;
    const m = this.loadMeta(a);
    f(m);
    this.store.writeJson(metaFile, m);
  }
  get recoveryReminder(): boolean {
    const a = this.accountId;
    return !!a && !this.loadMeta(a).recoveryConfirmed;
  }
  /** Devices known to hold the key. */
  get holders(): string[] {
    const a = this.accountId;
    return a ? [...this.loadMeta(a).holders] : [];
  }
  recheck(): void {
    this.dirty = true;
  }

  // ── continuity ──
  private anchor(accountId: string): KeyringAnchor | null {
    const a = this.store.readJson<KeyringAnchor>(anchorFile(accountId));
    return a && typeof a.idKey === "string" && a.epochs ? a : null;
  }
  private saveAnchor(k: Keyring): void {
    this.store.writeJson(anchorFile(k.accountId), anchorOf(k));
  }
  /** Whether this device ever held this account's key: from then on nothing unsealed is taken. */
  get heldVault(): boolean {
    const a = this.accountId;
    return !!a && !!this.anchor(a);
  }
  /** The offered key that isn't the one held before, and the one the person accepted. */
  private changedKey: string | null = null;
  private acceptedKey: string | null = null;
  /** "Sync was reset on another device": the person accepts the new key. */
  acceptNewKey(): void {
    if (this.phase !== "changed" || !this.changedKey) throw new VaultFailure("There is no new sync key to accept.");
    this.acceptedKey = this.changedKey;
    this.dirty = true;
    this.hooks.syncSoon();
  }

  // ── device keys & profile ──
  /** Register this device's public keys with the account (needed to take part in the vault and Space grants). */
  async ensureDeviceKey(): Promise<void> {
    const account = this.accountId;
    const deviceId = this.deviceId;
    if (!account || !deviceId) return;
    const me = this.identity();
    const stamp = `${account}|${me.publicKey}|${me.encPublicKey}|signed`;
    if (this.loadMeta(account).deviceKeyStamp === stamp) return;
    // Public keys only: Melon Cloud never gets a name or a private key. The signature binds the encryption key to this device.
    const encSig = me.sign(deviceKeyStatement(account, deviceId, me.encPublicKey));
    await this.client.json("PUT", "/v1/account/device-key", { auth: true, body: { publicKey: me.publicKey, encPublicKey: me.encPublicKey, encSig } });
    this.updateMeta((m) => (m.deviceKeyStamp = stamp));
  }

  /** Stores this device's profile sealed with the account key; re-sealed only when the epoch or the name changes. */
  private async publishProfile(k: Keyring): Promise<void> {
    const me = this.deviceId;
    if (!me) return;
    const p = this.self();
    const stamp = `${k.epoch}|${p.name}|keys`;
    if (this.meta?.profileStamp === stamp) return;
    try {
      const ident = this.identity();
      await this.client.json("PUT", "/v1/account/device-profile", { auth: true, body: { profile: sealDeviceProfile(k, me, { ...p, edPub: ident.publicKey, encPub: ident.encPublicKey }) } });
      this.updateMeta((m) => (m.profileStamp = stamp));
    } catch (e) {
      logWarn("cloud", "store the sealed device profile", e);
    }
  }

  /** A device's name and platform from an entry of `GET /v1/account`: its sealed profile, else the plaintext an older build left. */
  profileOf(d: RawDevice): DeviceProfile | null {
    const k = this.keyring ?? (this.accountId ? this.store.keyring(this.accountId) : null);
    if (k && d.profile) {
      const p = openDeviceProfile(k, d.id, d.profile);
      if (p) return p;
    }
    if (typeof d.name === "string" && d.name) return cleanProfile({ name: d.name, platform: d.platform ?? "" });
    return null;
  }

  /** The profile only a key holder could have written for this device, matching the keys the account lists for it (else null). */
  sealedProfileOf(d: RawDevice): DeviceProfile | null {
    const k = this.keyring;
    const p = k && d.profile ? openDeviceProfile(k, d.id, d.profile) : null;
    if (!p) return null;
    if (p.edPub && (p.edPub !== d.publicKey || p.encPub !== d.encPublicKey)) return null;
    return p;
  }

  /** This device's profile sealed to each other device of the account that has an encryption key, for its key request. */
  private async joinProfiles(): Promise<Record<string, string>> {
    const account = this.accountId;
    const me = this.deviceId;
    if (!account || !me) return {};
    const out: Record<string, string> = {};
    const info = await this.account.info().catch(() => null);
    for (const d of info?.devices ?? []) {
      if (d.id === me || typeof d.encPublicKey !== "string") continue;
      const enc = Buffer.from(d.encPublicKey, "base64url");
      if (enc.length !== 32) continue;
      try {
        out[d.id] = sealJoinProfile(enc, account, me, d.id, this.self());
      } catch {
        /* skip a device with a bad key */
      }
    }
    return out;
  }

  // ── gate (before each sync round) ──
  async gate(): Promise<Gate> {
    const account = this.accountId;
    const me = this.deviceId;
    if (!account || !me) {
      this.phase = "off";
      return { kind: "locked" };
    }
    const m = this.loadMeta(account);
    if (this.keyring?.accountId !== account) this.keyring = this.store.keyring(account);
    if (this.keyring && !this.anchor(account)) this.saveAnchor(this.keyring); // held since before anchors
    if (this.keyring && this.phase === "ready" && !this.dirty && Date.now() - this.lastChecked < 30_000) return { kind: "ready", keyring: this.keyring };
    if (this.phase === "failed" && !this.dirty && Date.now() - this.lastFailure < 300_000) return { kind: "locked" };
    if (this.phase === "off") this.phase = "checking";

    const info = parseVaultInfo(await this.client.json("GET", "/v1/vault", { auth: true }));
    this.dirty = false;
    this.lastChecked = Date.now();
    const d = decide(info, this.keyring, m.envelopeHash);
    switch (d.kind) {
      case "create":
        if (this.keyring) this.lostKey();
        this.setPhase("setup");
        // An account that had a vault has nothing readable left that this device should take in.
        return info.hadVault || this.heldVault ? { kind: "locked" } : { kind: "legacy" };
      case "ready":
        this.setPhase("ready");
        await this.updateRequests(info.requests);
        await this.publishProfile(this.keyring!);
        await this.upkeep(info);
        return { kind: "ready", keyring: this.keyring! };
      case "open": {
        try {
          await this.open(d.env, account, me);
        } catch (e) {
          if (e instanceof KeyringChanged) {
            this.changedKey = e.id;
            if (this.keyring) this.lostKey();
            this.setPhase("changed");
            return { kind: "locked" };
          }
          this.fail(e instanceof Error ? e.message : String(e));
        }
        // Only a keyring of the vault's current epoch writes (an older one would seal to a removed device's key).
        const k = this.keyring;
        if (!k || k.epoch !== info.epoch) return { kind: "locked" };
        this.setPhase("ready");
        await this.updateRequests(info.requests);
        await this.publishProfile(k);
        await this.upkeep(info);
        return { kind: "ready", keyring: k };
      }
      case "request": {
        // Recovered with the words, own envelope not stored yet: keep the key and store it now.
        if (m.needsSelfEnvelope && this.keyring && this.keyring.epoch === info.epoch) {
          await this.storeSelfEnvelope(this.keyring);
          this.setPhase("ready");
          await this.updateRequests(info.requests);
          return { kind: "ready", keyring: this.keyring };
        }
        if (this.keyring) this.lostKey();
        if (shouldRequest(m.requestedAt, m.declined)) await this.request();
        else this.setPhase(m.declined ? "declined" : "waiting");
        return { kind: "locked" };
      }
    }
  }

  /** After a round with the key: become trusted, register the authority key, finish a rotation that is owed. */
  private async upkeep(info: VaultInfo): Promise<void> {
    const k = this.keyring;
    const me = this.deviceId;
    if (!k || !me || k.epoch !== info.epoch) return;
    try {
      // Recovered on an older build: the envelope is stored again, now with proof that this device holds the key.
      if (info.trusted === false && info.authority) await this.storeSelfEnvelope(k, me);
      else if (info.trusted === true && !info.authority)
        await this.client.json("PUT", "/v1/vault/authority", { auth: true, body: { epoch: k.epoch, publicKey: authorityKey(k)!.publicKey } });
    } catch (e) {
      logWarn("cloud", "vault upkeep", e);
    }
    // A holder that vanished at this epoch and from the account was removed by someone who couldn't change the key.
    const listed = info.holders.filter((h) => h.epoch === k.epoch).map((h) => h.deviceId);
    const seen = this.meta?.seenHolders;
    const missing = seen?.epoch === k.epoch ? seen.ids.filter((id) => id !== me && !listed.includes(id)) : [];
    let gone: string[] = [];
    if (missing.length) {
      const account = await this.account.info().catch(() => null);
      if (account) gone = missing.filter((id) => !account.devices.some((d) => d.id === id));
      else return; // look again next round
    }
    this.updateMeta((m) => {
      m.seenHolders = { epoch: k.epoch, ids: listed };
      if (gone.length) m.pendingRotation = { removed: [...new Set([...(m.pendingRotation?.removed ?? []), ...gone])], epoch: k.epoch };
    });
    await this.rotateIfOwed();
  }

  private async rotateIfOwed(): Promise<void> {
    const k = this.keyring;
    const owed = this.meta?.pendingRotation;
    if (!k || !owed) return;
    if (k.epoch > owed.epoch) {
      this.updateMeta((m) => (m.pendingRotation = null)); // changed since, by this device or another
      return;
    }
    try {
      await this.rotateTo(rotate(k), owed.removed[0] ?? null);
      this.notice = null;
    } catch (e) {
      logWarn("cloud", "rotate the sync key", e);
      this.notice = `Couldn't change the sync key after signing the device out (Melon will try again): ${e instanceof Error ? e.message : String(e)}`;
    }
    this.hooks.changed();
  }

  private setPhase(p: VaultPhase): void {
    if (this.phase !== p) {
      this.phase = p;
      if (p !== "failed") this.failure = null;
      this.hooks.changed();
    }
  }
  private fail(message: string): void {
    this.failure = message;
    this.phase = "failed";
    this.lastFailure = Date.now();
    logWarn("cloud", `vault: ${message}`);
    this.hooks.changed();
  }

  /** The stored keyring stopped being valid (the vault was reset, or this device was left out of a rotation). */
  private lostKey(): void {
    const a = this.accountId;
    if (!a) return;
    this.keyring = null;
    this.store.forgetKeys(a);
    this.updateMeta((m) => {
      m.envelopeHash = null;
      m.holders = [];
      m.recoveryConfirmed = true;
    });
    this.hooks.keyringChanged(true);
  }

  // ── opening an envelope ──
  private async open(env: VaultEnvelope, account: string, me: string): Promise<void> {
    const ident = this.identity();
    const k = openEnvelope(env.sealed, ident.encPrivateKey(), account, me, env.epoch);
    if (!k || k.accountId !== account || k.epoch !== env.epoch) throw new VaultFailure("The sync key sent to this device couldn't be opened.");
    // The issuer must be a device of the account, and its signature must verify with its registered key (for this
    // device's own envelope, with the key it holds rather than what the cloud lists).
    let issuerKey: string | undefined;
    if (env.issuer === me) issuerKey = ident.publicKey;
    else issuerKey = (await this.account.info()).devices.find((d) => d.id === env.issuer)?.publicKey ?? undefined;
    if (!issuerKey || !verifyMessage(issuerKey, envelopeStatement(account, me, env.epoch, env.sealed, env.issuer), env.sig)) {
      throw new VaultFailure("The sync key sent to this device isn't signed by one of your devices. It wasn't used.");
    }
    await this.adopt(k, { envelopeHash: envelopeHash(env.sealed), issuer: env.issuer });
  }

  /** Takes a keyring that was just opened: the existing-data check, then the secrets store. */
  private async adopt(k: Keyring, o: { envelopeHash: string | null; issuer: string | null; checked?: boolean; needsSelfEnvelope?: boolean; recovered?: boolean }): Promise<void> {
    const prev = this.keyring;
    // A rotation of the keyring this device already trusts needs no check: same account, same id key, every old epoch.
    const rotation = !!prev && prev.accountId === k.accountId && prev.idKey === k.idKey && Object.entries(prev.keys).every(([e, v]) => k.keys[e] === v);
    const anchor = this.anchor(k.accountId);
    const continues = !!anchor && continuesAnchor(anchor, k);
    // Another keyring than the one held before is taken only when the person says so, or typed its recovery words.
    const id = anchorOf(k).idKey;
    if (anchor && !continues && !o.recovered && this.acceptedKey !== id) throw new KeyringChanged(id);
    if (!rotation && !continues && !o.checked && !(await this.opensExistingData(k))) throw OPENS_NOTHING;
    if (!this.store.saveKeyring(k)) throw new VaultFailure("Melon couldn't save the sync key.");
    this.saveAnchor(k);
    this.keyring = k;
    this.acceptedKey = this.changedKey = null;
    this.updateMeta((m) => {
      m.envelopeHash = o.envelopeHash;
      m.requestedAt = null;
      m.declined = false;
      m.needsSelfEnvelope = o.needsSelfEnvelope ?? false;
      const h = new Set(m.holders);
      const me = this.deviceId;
      if (me) h.add(me);
      if (o.issuer) h.add(o.issuer);
      m.holders = [...h].sort();
    });
    this.setPhase("ready");
    this.hooks.keyringChanged(!rotation);
  }

  /** §4: when the account has any non-tombstone record, at least one must open with this keyring. */
  private async opensExistingData(k: Keyring): Promise<boolean> {
    let cursor = 0;
    for (let i = 0; i < 10; i++) {
      const r = await this.client.json<{ reset?: boolean; records?: Record<string, unknown>[]; more?: boolean; cursor?: number }>("GET", `/v1/sync/pull?cursor=${cursor}&limit=200`, { auth: true });
      if (r.reset) return true; // nothing readable to check against
      const ok = opensExistingData(k, r.records ?? []);
      if (ok !== null) return ok;
      if (!r.more || typeof r.cursor !== "number") return true;
      cursor = r.cursor;
    }
    return false;
  }

  // ── asking for the key ──
  private async request(): Promise<void> {
    await this.ensureDeviceKey();
    try {
      const profiles = await this.joinProfiles();
      await this.client.json("POST", "/v1/vault/request", { auth: true, body: Object.keys(profiles).length ? { profiles } : {} });
      this.updateMeta((m) => {
        m.requestedAt = Date.now();
        m.declined = false;
      });
      this.setPhase("waiting");
    } catch (e) {
      if (e instanceof CloudError && e.status === 404) {
        this.dirty = true; // the vault went away meanwhile
        this.setPhase("checking");
        return;
      }
      throw e;
    }
  }

  /** The person asks again after a decline. */
  askAgain(): void {
    this.updateMeta((m) => {
      m.declined = false;
      m.requestedAt = null;
    });
    this.dirty = true;
    this.hooks.syncSoon();
  }

  /** This device's three words while it waits for approval. */
  get myWords(): string | null {
    try {
      return deviceWords(this.identity().publicKey);
    } catch {
      return null;
    }
  }
  /** Seconds-from-now the pending request stops being valid; the sync loop asks again before. */
  get requestExpiresAt(): number | null {
    const t = this.meta?.requestedAt;
    return t ? t + REQUEST_TTL_MS : null;
  }

  // ── recovery ──
  /** Opens the account keyring with the 24 recovery words, then stores this device's own envelope. */
  async recover(words: string): Promise<void> {
    const account = this.accountId;
    const me = this.deviceId;
    if (!account || !me) throw new VaultFailure("Sign in first.");
    const r = parseRecoveryWords(words);
    await this.ensureDeviceKey();
    let res: { recovery?: { e: number; c: string } };
    try {
      res = await this.client.json("GET", "/v1/vault/recovery", { auth: true });
    } catch (e) {
      if (e instanceof CloudError && e.status === 404) throw new VaultFailure("Your account has no recovery key.");
      throw e;
    }
    if (!res.recovery || typeof res.recovery.c !== "string") throw new VaultFailure("Melon Cloud sent an unexpected answer.");
    const k = openRecovery(res.recovery, r, account);
    if (!k) throw new VaultFailure("These words aren't the recovery key of this account.");
    if (!(await this.opensExistingData(k))) throw OPENS_NOTHING;
    // This device's own envelope first, so the next round finds it (without it, it would ask the other devices again).
    const hash = await this.storeSelfEnvelope(k, me);
    await this.adopt(k, { envelopeHash: hash, issuer: null, checked: true, needsSelfEnvelope: hash === null, recovered: true });
    this.hooks.syncSoon();
  }

  /** `PUT /v1/vault/self`: the keyring sealed to this device, signed by it. Returns the stored envelope's hash. */
  private async storeSelfEnvelope(k: Keyring, me?: string): Promise<string | null> {
    const id = me ?? this.deviceId;
    if (!id) return null;
    try {
      const env = this.sealedEnvelope(k, id, null);
      // Proof that this device holds the account key, not only a sign-in.
      const proof = authorityKey(k)!.sign(selfStatement(k.accountId, id, k.epoch, env.sealed));
      await this.client.json("PUT", "/v1/vault/self", { auth: true, body: { ...env.body, proof } });
      const hash = envelopeHash(env.sealed);
      if (this.keyring) this.updateMeta((m) => {
        m.envelopeHash = hash;
        m.needsSelfEnvelope = false;
      });
      return hash;
    } catch (e) {
      logWarn("cloud", "store this device's envelope", e); // retried on the next round
      return null;
    }
  }

  /** Everything is lost (no other device, no recovery key): delete the synced data and start over as the first device. */
  async resetSync(email: string): Promise<void> {
    try {
      await this.client.call("DELETE", "/v1/vault", { auth: true, body: { confirm: email } });
    } catch (e) {
      if (e instanceof CloudError && e.cloudCode === "confirm_mismatch") throw new VaultFailure("That isn't your account's email.");
      throw e;
    }
    // This person reset it: the next key is expected to be a new one.
    const a = this.accountId;
    if (a) this.store.removeJson(anchorFile(a));
    this.resetLocal();
  }

  private resetLocal(): void {
    if (this.keyring) this.lostKey();
    else this.hooks.keyringChanged(true);
    const a = this.accountId;
    if (a) this.updateMeta((m) => Object.assign(m, freshMeta(a)));
    this.setupKey = null;
    this.dirty = true;
    this.setPhase("checking");
    this.hooks.syncSoon();
  }

  // ── setting up the vault (first device) ──
  /** The recovery words of the vault about to be created (made once, kept until `createVault`). */
  prepareSetup(): { words: string[] } {
    if (this.phase !== "setup") throw new VaultFailure("This account already has a sync key.");
    this.setupKey ??= newRecoveryKey();
    return { words: recoveryWords(this.setupKey) };
  }

  /** Creates the vault with the prepared recovery key. `saved`: the person confirmed they saved the words. */
  async createVault(saved: boolean): Promise<{ words: string[] }> {
    const account = this.accountId;
    const me = this.deviceId;
    if (!account || !me) throw new VaultFailure("Sign in first.");
    if (this.phase !== "setup") throw new VaultFailure("This account already has a sync key.");
    const r = (this.setupKey ??= newRecoveryKey());
    await this.ensureDeviceKey();
    const k = newKeyring(account, r);
    const env = this.sealedEnvelope(k, me, null);
    try {
      await this.client.json("POST", "/v1/vault/init", {
        auth: true,
        body: { epoch: 1, envelope: { sealed: env.sealed, issuer: me, sig: env.sig }, recovery: sealRecovery(k), authority: authorityKey(k)!.publicKey },
      });
    } catch (e) {
      if (e instanceof CloudError && e.cloudCode === "vault_exists") {
        // Another device set it up first: ask it for the key instead.
        this.setupKey = null;
        this.dirty = true;
        this.setPhase("checking");
        this.hooks.syncSoon();
        throw new VaultFailure("Another device set up sync first. This device will ask it for the key.");
      }
      throw e;
    }
    if (!this.store.saveKeyring(k)) throw new VaultFailure("Melon couldn't save the sync key.");
    if (!saved) this.store.savePendingRecoveryKey(account, r);
    this.saveAnchor(k);
    this.keyring = k;
    this.setupKey = null;
    this.updateMeta((m) => {
      m.envelopeHash = envelopeHash(env.sealed);
      m.holders = [me];
      m.recoveryConfirmed = saved;
      m.requestedAt = null;
      m.declined = false;
    });
    this.setPhase("ready");
    this.hooks.keyringChanged(true);
    this.hooks.syncSoon();
    return { words: recoveryWords(r) };
  }

  // ── recovery key reminder / new recovery key ──
  /** The recovery words not yet confirmed as saved (null when confirmed, or unavailable). */
  pendingRecoveryWords(): string[] | null {
    const a = this.accountId;
    const r = a ? this.store.pendingRecoveryKey(a) : null;
    return r ? recoveryWords(r) : null;
  }
  confirmRecoverySaved(): void {
    const a = this.accountId;
    if (!a) return;
    this.store.deletePendingRecoveryKey(a);
    this.updateMeta((m) => (m.recoveryConfirmed = true));
    this.hooks.changed();
  }
  private newRecovery: Buffer | null = null;
  /** A new recovery key to replace the old one: shown first, then `commitNewRecoveryKey`. */
  prepareNewRecoveryKey(): { words: string[] } {
    if (!this.keyring) throw new VaultFailure("This device doesn't hold the sync key.");
    this.newRecovery ??= newRecoveryKey();
    return { words: recoveryWords(this.newRecovery) };
  }
  /** A rotation whose keyring names the new recovery key. */
  async commitNewRecoveryKey(): Promise<void> {
    const k = this.keyring;
    const r = this.newRecovery;
    const a = this.accountId;
    if (!k || !r || !a) throw new VaultFailure("Show the new recovery key first.");
    await this.rotateTo(withNewRecovery(k, r), null);
    this.newRecovery = null;
    this.store.deletePendingRecoveryKey(a);
    this.updateMeta((m) => (m.recoveryConfirmed = true));
  }

  // ── rotation ──
  /** This device signed another device out: a new account key for everyone else. */
  async deviceRemoved(id: string, publicKey?: string | null): Promise<void> {
    const k = this.keyring;
    if (!k) return;
    this.updateMeta((m) => {
      m.holders = m.holders.filter((x) => x !== id);
      delete m.pins[id];
      m.pendingRotation = { removed: [...new Set([...(m.pendingRotation?.removed ?? []), id])], epoch: k.epoch };
    });
    await this.rotateIfOwed();
    if (publicKey) await Promise.resolve(this.hooks.deviceRemoved?.(publicKey)).catch((e) => logWarn("cloud", "revoke the removed device on its servers", e));
  }

  private async rotateTo(next: Keyring, removed: string | null): Promise<void> {
    const me = this.deviceId;
    const current = this.keyring;
    if (!me || !current || next.epoch !== current.epoch + 1) return;
    const acct = await this.account.info();
    const info = parseVaultInfo(await this.client.json("GET", "/v1/vault", { auth: true }));
    const pins = this.loadMeta(current.accountId).pins;
    const keys: Record<string, string> = {};
    for (const d of acct.devices) if (typeof d.publicKey === "string") keys[d.id] = pins[d.id]?.ed ?? d.publicKey;
    const holders = info.holders.filter((h) => h.epoch === info.epoch);
    // Keys written inside a profile sealed with the current key: only a holder of it can have said so.
    const sealedKeys = new Map<string, DeviceProfile>();
    for (const d of acct.devices) {
      if ((d.profile as { e?: unknown } | null)?.e !== current.epoch) continue;
      const p = openDeviceProfile(current, d.id, d.profile);
      if (p?.edPub && p.encPub) sealedKeys.set(d.id, p);
    }
    // A device that recovered with the words signed its own envelope: its sealed profile shows it holds the key.
    const known = new Set(this.meta?.holders ?? []);
    for (const h of holders) if (h.issuer === h.deviceId && sealedKeys.has(h.deviceId)) known.add(h.deviceId);
    const verified = verifiedHolders(holders, known, me, current.accountId, keys, removed);
    const targets = rotationTargets(acct.devices, verified, me, removed);
    for (const d of acct.devices) {
      if (d.id === me || !(d.id in targets)) continue;
      const sealed = sealedKeys.get(d.id);
      if (sealed) targets[d.id] = sealed.encPub!;
      else if (!keyStillTrusted(current.accountId, d, pins[d.id])) {
        delete targets[d.id];
        logWarn("cloud", "a device's key changed since it was approved; it has to ask for the sync key again", new Error(d.id));
      }
    }
    const envelopes: Record<string, { sealed: string; issuer: string; sig: string }> = {};
    let mine: { sealed: string; sig: string } | null = null;
    for (const [id, enc] of Object.entries(targets)) {
      const e = this.sealedEnvelope(next, id, id === me ? null : enc);
      envelopes[id] = { sealed: e.sealed, issuer: me, sig: e.sig };
      if (id === me) mine = e;
    }
    if (!mine) {
      const e = this.sealedEnvelope(next, me, null);
      envelopes[me] = { sealed: e.sealed, issuer: me, sig: e.sig };
      mine = e;
    }
    try {
      await this.client.json("POST", "/v1/vault/rotate", { auth: true, body: { epoch: next.epoch, envelopes, recovery: sealRecovery(next), authority: authorityKey(next)!.publicKey } });
    } catch (e) {
      if (e instanceof CloudError && e.cloudCode === "stale_epoch") {
        this.dirty = true;
        this.hooks.syncSoon();
        throw new VaultFailure("Your sync key changed on another device meanwhile. Try again in a moment.");
      }
      throw e;
    }
    if (!this.store.saveKeyring(next)) throw new VaultFailure("Melon couldn't save the sync key.");
    this.saveAnchor(next);
    this.keyring = next;
    const hash = envelopeHash(mine.sealed);
    this.updateMeta((m) => {
      m.envelopeHash = hash;
      m.holders = Object.keys(targets).sort();
      m.pendingRotation = null;
      for (const d of acct.devices)
        if (d.id !== me && d.id in targets && typeof d.publicKey === "string") m.pins[d.id] = { ed: sealedKeys.get(d.id)?.edPub ?? d.publicKey, enc: targets[d.id]! };
      m.profileStamp = null; // re-seal this device's profile under the new epoch
    });
    this.hooks.keyringChanged(false);
    this.hooks.syncSoon();
  }

  /** The keyring sealed to a device (this one when `encPublicKey` is null) and signed by this device. */
  private sealedEnvelope(k: Keyring, target: string, encPublicKey: string | null): { sealed: string; sig: string; body: VaultEnvelope } {
    const me = this.deviceId;
    if (!me) throw new VaultFailure("Sign in first.");
    const ident = this.identity();
    const raw = Buffer.from(encPublicKey ?? ident.encPublicKey, "base64url");
    if (raw.length !== 32) throw new VaultFailure("That device has no valid encryption key.");
    const sealed = sealEnvelope(k, target, raw);
    const sig = ident.sign(envelopeStatement(k.accountId, target, k.epoch, sealed, me));
    return { sealed, sig, body: { epoch: k.epoch, sealed, issuer: me, sig } };
  }

  // ── approving other devices ──
  /** Opens each request's sealed profile (this device's X25519 key) and keeps the live ones. */
  private async updateRequests(list: Record<string, unknown>[]): Promise<void> {
    const account = this.accountId;
    const me = this.deviceId;
    if (!account || !me) return;
    const now = Date.now();
    const out: VaultKeyRequest[] = [];
    for (const d of list) {
      if (typeof d.deviceId !== "string" || d.deviceId === me) continue;
      const requestedAt = typeof d.requestedAt === "number" ? d.requestedAt : 0;
      if (requestedAt + REQUEST_TTL_MS <= now) continue;
      const profile = typeof d.profile === "string" ? d.profile : null;
      let name = typeof d.name === "string" && d.name ? d.name : UNNAMED_DEVICE;
      let platform = typeof d.platform === "string" ? d.platform : null;
      if (profile) {
        const key = `${d.deviceId}@${requestedAt}`;
        if (!this.openedProfiles.has(key)) this.openedProfiles.set(key, openJoinProfile(profile, this.identity().encPrivateKey(), account, d.deviceId, me));
        const p = this.openedProfiles.get(key);
        if (p) {
          name = p.name;
          platform = p.platform || null;
        }
      }
      const publicKey = typeof d.publicKey === "string" ? d.publicKey : null;
      const encPublicKey = typeof d.encPublicKey === "string" ? d.encPublicKey : null;
      const encSig = typeof d.encSig === "string" ? d.encSig : null;
      // The words the person compares come from `publicKey`; its signature is what ties the encryption key to them.
      if (encSig && !signedBy(publicKey, deviceKeyStatement(account, d.deviceId, encPublicKey ?? ""), encSig)) {
        logWarn("cloud", "a key request whose encryption key isn't signed by its device; ignored", new Error(d.deviceId));
        continue;
      }
      out.push({
        deviceId: d.deviceId,
        name,
        platform,
        publicKey,
        encPublicKey,
        unsigned: !encSig,
        requestedAt,
        profile,
        words: publicKey ? deviceWords(publicKey) : null,
        expiresAt: requestedAt + REQUEST_TTL_MS,
      });
    }
    this.requests = out;
    this.hooks.changed();
  }

  /** On Approve: seal the keyring to the request's `encPublicKey`, sign, upload the envelope for that device. */
  async approve(deviceId: string): Promise<void> {
    const k = this.keyring;
    const r = this.requests.find((x) => x.deviceId === deviceId);
    if (!k || !r?.encPublicKey) throw new VaultFailure("That request expired or was answered on another device.");
    const env = this.sealedEnvelope(k, r.deviceId, r.encPublicKey);
    try {
      await this.client.json("PUT", `/v1/vault/envelopes/${encodeURIComponent(r.deviceId)}`, { auth: true, body: env.body });
    } catch (e) {
      if (e instanceof CloudError && e.status === 404) {
        this.requests = this.requests.filter((x) => x.deviceId !== deviceId);
        throw new VaultFailure("That request expired or was answered on another device.");
      }
      if (e instanceof CloudError && e.cloudCode === "stale_epoch") {
        this.dirty = true;
        this.hooks.syncSoon();
        throw new VaultFailure("Your sync key just changed. Try again in a moment.");
      }
      throw e;
    }
    this.updateMeta((m) => {
      if (!m.holders.includes(deviceId)) m.holders.push(deviceId);
      if (r.publicKey && r.encPublicKey) m.pins[deviceId] = { ed: r.publicKey, enc: r.encPublicKey };
    });
    this.requests = this.requests.filter((x) => x.deviceId !== deviceId);
    this.hooks.changed();
  }

  async decline(deviceId: string): Promise<void> {
    await this.client.call("DELETE", `/v1/vault/requests/${encodeURIComponent(deviceId)}`, { auth: true });
    this.requests = this.requests.filter((x) => x.deviceId !== deviceId);
    this.hooks.changed();
  }

  // ── live frames ──
  /** A `vault-*` frame from `/v1/sync/live`. Returns whether it was one. */
  handleFrame(d: Record<string, unknown>): boolean {
    const type = typeof d.type === "string" ? d.type : "";
    if (!type.startsWith("vault-")) return false;
    switch (type) {
      case "vault-request":
      case "vault-envelope":
      case "vault-rotated":
        this.dirty = true;
        break;
      case "vault-declined":
        this.updateMeta((m) => (m.declined = true));
        this.setPhase("declined");
        break;
      case "vault-resolved":
        if (typeof d.deviceId === "string") {
          this.requests = this.requests.filter((x) => x.deviceId !== d.deviceId);
          if (d.approved === true) {
            const id = d.deviceId;
            this.updateMeta((m) => {
              if (!m.holders.includes(id)) m.holders.push(id);
            });
          }
          this.hooks.changed();
        }
        break;
      case "vault-reset":
        this.resetLocal();
        return true;
      default:
        break;
    }
    this.hooks.syncSoon();
    return true;
  }

  /** Sign-in changed or sync went off. */
  accountChanged(signedOutOf: string | null): void {
    if (signedOutOf) {
      this.store.forgetKeys(signedOutOf);
      if (this.meta?.accountId === signedOutOf || !this.meta) this.store.removeJson(metaFile);
      this.meta = null;
    }
    this.keyring = null;
    this.phase = "off";
    this.failure = null;
    this.requests = [];
    this.dirty = true;
    this.setupKey = null;
    this.newRecovery = null;
    this.changedKey = this.acceptedKey = null;
    this.openedProfiles.clear();
    this.hooks.changed();
  }
}

const OPENS_NOTHING = new VaultFailure("The sync key this device received doesn't open your synced data, so it wasn't used. Try again, or use your recovery key.");

function parseVaultInfo(d: Record<string, unknown>): VaultInfo {
  const env = d.envelope as Partial<VaultEnvelope> | null | undefined;
  return {
    epoch: typeof d.epoch === "number" ? d.epoch : null,
    envelope: env && typeof env.epoch === "number" && typeof env.sealed === "string" && typeof env.issuer === "string" && typeof env.sig === "string" ? (env as VaultEnvelope) : null,
    hasRecovery: d.hasRecovery === true,
    requests: Array.isArray(d.requests) ? (d.requests as Record<string, unknown>[]) : [],
    holders: (Array.isArray(d.holders) ? (d.holders as Record<string, unknown>[]) : []).filter(
      (h): h is Record<string, unknown> & VaultHolder => typeof h.deviceId === "string" && typeof h.epoch === "number" && typeof h.issuer === "string" && typeof h.sig === "string" && typeof h.sealedHash === "string",
    ),
    hadVault: d.hadVault === true,
    trusted: typeof d.trusted === "boolean" ? d.trusted : undefined,
    authority: typeof (d.authority as { publicKey?: unknown } | null | undefined)?.publicKey === "string" ? (d.authority as { publicKey: string }).publicKey : null,
  };
}
