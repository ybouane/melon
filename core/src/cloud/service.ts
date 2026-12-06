/**
 * The Melon Cloud client of the Core (docs/CLOUD-CORE.md): composes the HTTP client, the account, the vault and the sync
 * engine. With no cloud configured (`resolveCloudConfig()` is null: every self-build) nothing here touches the network.
 */
import { platform as osPlatform, hostname } from "node:os";
import { CloudAccount, type AccountDevice } from "./account.js";
import { CloudClient, type CloudClientOptions } from "./client.js";
import { CloudError } from "./errors.js";
import type { SyncHost } from "./host.js";
import { CloudStore } from "./store.js";
import { CloudSync, type SyncOptions, type SyncStatus } from "./sync.js";
import { CloudVault, type VaultIdentity, type VaultKeyRequest, type VaultPhase } from "./vault.js";
import type { DeviceProfile } from "../secure/vault.js";

export interface CloudServiceOptions {
  /** The Core's data folder (`config.home`). */
  home: string;
  host: SyncHost;
  /** This device's keys (the Core's device identity). Called lazily, after sign-in. */
  identity: () => VaultIdentity;
  client?: CloudClientOptions;
  /** This device's name and platform as the account's other devices show them (default: host name and OS). */
  profile?: () => DeviceProfile;
  sync?: SyncOptions;
  /** A removed device's account-access keys are revoked on its servers (docs/ACCOUNT-ACCESS.md §4). */
  deviceRemoved?: (edPub: string) => Promise<void> | void;
}

const PLATFORMS: Record<string, string> = { darwin: "mac", win32: "windows", linux: "linux" };
export const defaultPlatform = (): string => PLATFORMS[osPlatform()] ?? osPlatform().replace(/[^a-z0-9._-]/g, "").slice(0, 32);

export interface CloudStatus {
  /** False in a self-build: every cloud feature is off and nothing touches the network. */
  configured: boolean;
  signedIn: boolean;
  phase: "signedOut" | "awaitingCode" | "signedIn";
  email: string | null;
  accountId: string | null;
  deviceId: string | null;
  pendingEmail: string | null;
  vault: VaultState | null;
  sync: SyncStatus;
}
export interface VaultState {
  phase: VaultPhase;
  epoch: number | null;
  holdsKey: boolean;
  /** The three words this device shows while it waits for approval. */
  myWords: string | null;
  recoveryReminder: boolean;
  requests: VaultKeyRequest[];
  failure: string | null;
  notice: string | null;
}

export class CloudService {
  readonly store: CloudStore;
  readonly client: CloudClient;
  readonly account: CloudAccount;
  readonly vault: CloudVault;
  readonly sync: CloudSync;
  private readonly profile: () => DeviceProfile;

  constructor(readonly o: CloudServiceOptions) {
    this.store = new CloudStore(o.home);
    this.client = new CloudClient(o.client);
    this.account = new CloudAccount(this.client, this.store);
    this.profile = o.profile ?? (() => ({ name: hostname() || "Melon", platform: defaultPlatform() }));
    this.vault = new CloudVault(this.client, this.account, this.store, o.identity, this.profile);
    this.sync = new CloudSync(this.client, this.account, this.vault, this.store, o.host, o.sync);
    this.vault.hooks = {
      keyringChanged: (fresh) => this.sync.keyringChanged(fresh),
      syncSoon: () => this.sync.syncSoon(),
      changed: () => o.host.statusChanged?.(),
      deviceRemoved: (edPub) => o.deviceRemoved?.(edPub ?? ""),
    };
    this.account.onSignedIn = () => this.sync.accountChanged();
    this.account.onSignedOut = (accountId) => {
      this.vault.accountChanged(accountId);
      this.sync.accountChanged();
    };
    this.account.onChange = () => o.host.statusChanged?.();
  }

  get enabled(): boolean {
    return this.client.enabled;
  }

  /** Start syncing when there is a stored session. */
  start(): void {
    this.account.reload();
    if (this.enabled && this.account.session) this.sync.accountChanged();
  }

  dispose(): void {
    this.sync.dispose();
  }

  status(): CloudStatus {
    const s = this.account.session;
    return {
      configured: this.enabled,
      signedIn: !!s,
      phase: this.account.phase,
      email: s?.email ?? null,
      accountId: s?.accountId ?? null,
      deviceId: s?.deviceId ?? null,
      pendingEmail: this.account.pendingEmail,
      vault: s ? this.vaultState() : null,
      sync: this.sync.getStatus(),
    };
  }

  vaultState(): VaultState {
    const v = this.vault;
    return {
      phase: v.phase,
      epoch: v.keyring?.epoch ?? null,
      holdsKey: !!v.keyring,
      myWords: v.phase === "waiting" || v.phase === "declined" ? v.myWords : null,
      recoveryReminder: v.recoveryReminder,
      requests: v.requests,
      failure: v.failure,
      notice: v.notice,
    };
  }

  /** Whether a method needs a configured cloud: every call but `status` fails clearly instead of reaching for the network. */
  need(): void {
    if (!this.enabled) throw CloudError.notConfigured();
  }

  async devices(): Promise<AccountDevice[]> {
    this.need();
    const info = await this.account.info();
    return info.devices.map((d) => {
      const p = this.vault.profileOf(d);
      const current = d.current === true || d.id === this.account.session?.deviceId;
      return {
        id: d.id,
        name: p?.name ?? (current ? this.profile().name : "Device"),
        platform: p?.platform || (current ? this.profile().platform : ""),
        lastSeenAt: typeof d.lastSeenAt === "number" ? d.lastSeenAt : 0,
        current,
        publicKey: d.publicKey ?? null,
        encPublicKey: d.encPublicKey ?? null,
      };
    });
  }

  /** Signs another device out; the sync key moves to a new epoch the removed device doesn't have. */
  async removeDevice(id: string): Promise<void> {
    this.need();
    if (id === this.account.session?.deviceId) return this.account.signOut();
    // Its device key, read before it's gone: its access to the account's servers is revoked there too.
    const publicKey = (await this.account.info().catch(() => null))?.devices.find((d) => d.id === id)?.publicKey ?? null;
    await this.account.removeDevice(id);
    await this.vault.deviceRemoved(id, publicKey);
  }

  async deleteAccount(confirm?: string): Promise<void> {
    this.need();
    await this.account.deleteAccount(confirm);
  }
}
