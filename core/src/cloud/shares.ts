/**
 * Space access (docs/REMOTE-PROTOCOL.md §8; CloudSync.swift `syncShares` / `promptGrants`) for a shell that doesn't talk
 * to Melon Cloud itself (Windows and Linux). A synced Space this computer owns is registered as a share, so the account's
 * other devices can ask to open it; a share its owner stopped or removed is followed on this computer's copy; requests are
 * listed for the person to answer. What needs the shell (its Spaces, the server's grants) is listed in `status`.
 */
import type { CloudAccount } from "./account.js";
import type { CloudClient } from "./client.js";
import { CloudError } from "./errors.js";
import type { CloudSync } from "./sync.js";
import type { CloudVault } from "./vault.js";
import { logWarn } from "../log.js";

export interface ShareGrant {
  grantId: string;
  spaceId: string;
  spaceName: string;
  deviceName: string;
  platform?: string;
  edPub: string;
  encPub: string;
}
export interface ShareStatus {
  /** Devices asking to open a Space this computer owns. */
  grants: ShareGrant[];
  /** Copies whose owner stopped syncing and left them here: they become this computer's own, with sync off. */
  detach: string[];
  /** Copies whose owner removed the Space everywhere. */
  remove: string[];
  /** Spaces deleted here: the access this computer's server gave to them is taken back. */
  revoke: string[];
}

interface Share {
  spaceId: string;
  ownerDeviceId: string;
  state: "active" | "detached" | "removed";
}
interface Pending {
  id?: string;
  _id?: string;
  spaceId?: string;
  deviceId?: string;
}

/** A refusal that asking again won't change. */
const final = (e: unknown) => e instanceof CloudError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429;

export class CloudShares {
  private grants: ShareGrant[] = [];
  private detach = new Set<string>();
  private remove = new Set<string>();
  private revoke = new Set<string>();
  private purges = new Set<string>();
  private revoked = new Set<string>();

  constructor(
    private readonly client: CloudClient,
    private readonly account: CloudAccount,
    private readonly vault: CloudVault,
    private readonly sync: CloudSync,
    private readonly changed: () => void,
  ) {}

  status(): ShareStatus {
    if (!this.account.session) return { grants: [], detach: [], remove: [], revoke: [] };
    return { grants: this.grants, detach: [...this.detach], remove: [...this.remove], revoke: [...this.revoke] };
  }

  clear(): void {
    this.grants = [];
    for (const s of [this.detach, this.remove, this.revoke, this.purges, this.revoked]) s.clear();
  }

  async run(): Promise<void> {
    const me = this.account.session?.deviceId;
    if (!me) return;
    for (const [spaceId, mode] of Object.entries(this.sync.shareOps())) {
      try {
        await this.client.json("DELETE", `/v1/shares/${spaceId}`, { auth: true, body: { mode } });
      } catch (e) {
        if (!final(e)) throw e;
      }
      this.sync.shareDone(spaceId);
    }
    const r = await this.client.json<{ shares?: Share[]; purges?: { spaceId?: string }[]; pending?: Pending[] }>("GET", "/v1/shares", { auth: true });
    const view = this.sync.spacesView();
    if (!view) return;
    const shares = new Map((r.shares ?? []).map((s) => [s.spaceId, s]));
    const owned = (spaceId: string) => {
      const d = view.live.get(spaceId);
      // No folder: nothing runs it, so there's nothing to let anyone into.
      return !!d && d.ownerDeviceId === me && (d.environment as { kind?: unknown } | undefined)?.kind !== "none";
    };

    this.detach.clear();
    this.remove.clear();
    for (const [spaceId, d] of view.live) {
      const share = shares.get(spaceId);
      if (share && share.ownerDeviceId !== me) {
        if (d.ownerDeviceId === me) continue; // moved here since: the share stays with the device that registered it
        if (share.state === "detached") this.detach.add(spaceId);
        else if (share.state === "removed") this.remove.add(spaceId);
      } else if (owned(spaceId) && share?.state !== "active") {
        try {
          await this.client.json("PUT", `/v1/shares/${spaceId}`, { auth: true, body: {} });
        } catch (e) {
          if (!final(e)) throw e; // another device registered it first: it stays theirs
        }
      }
    }

    // Shares of Spaces deleted here: gone everywhere, and what was granted is taken back.
    for (const share of shares.values()) {
      if (share.ownerDeviceId !== me || share.state !== "active" || view.live.has(share.spaceId) || !view.deleted(share.spaceId)) continue;
      try {
        await this.client.json("DELETE", `/v1/shares/${share.spaceId}`, { auth: true, body: { mode: "remove" } });
        if (!this.revoked.has(share.spaceId)) this.revoke.add(share.spaceId);
      } catch (e) {
        if (!final(e)) throw e;
      }
    }

    for (const p of r.purges ?? []) {
      if (!p.spaceId) continue;
      this.purges.add(p.spaceId);
      this.remove.add(p.spaceId);
    }

    const pending = (r.pending ?? []).filter((g) => {
      const s = g.spaceId ? shares.get(g.spaceId) : undefined;
      return !!s && s.state === "active" && s.ownerDeviceId === me && owned(s.spaceId);
    });
    const grants: ShareGrant[] = [];
    if (pending.length) {
      const devices = (await this.account.info()).devices;
      for (const g of pending) {
        const dev = devices.find((d) => d.id === g.deviceId);
        const encPub = (dev as { encPublicKey?: unknown } | undefined)?.encPublicKey;
        const grantId = g.id ?? g._id;
        if (!dev || !grantId || !dev.publicKey || typeof encPub !== "string") {
          logWarn("cloud", "a device asking for access has no keys registered yet", new Error(String(grantId)));
          continue;
        }
        // Once the account has a vault, only a device that proved it holds the sync key is offered for approval: its
        // profile is sealed with it, so a sign-in alone (or the service) can't make one.
        const vaulted = !!this.vault.keyring || this.vault.heldVault;
        const profile = vaulted ? this.vault.sealedProfileOf(dev) : this.vault.profileOf(dev);
        if (vaulted && !profile) {
          logWarn("cloud", "a device asking for access hasn't shown it holds the sync key; not offered for approval", new Error(String(grantId)));
          continue;
        }
        grants.push({
          grantId,
          spaceId: g.spaceId!,
          spaceName: String(view.live.get(g.spaceId!)?.name ?? "a Space"),
          deviceName: profile?.name || "Melon device",
          ...(profile?.platform ? { platform: profile.platform } : {}),
          edPub: dev.publicKey,
          encPub,
        });
      }
    }
    const before = JSON.stringify(this.grants);
    this.grants = grants;
    if (before !== JSON.stringify(grants) || this.detach.size || this.remove.size || this.revoke.size) this.changed();
  }

  /** The grant the server sealed to the requesting device (`remote.issueGrant`), handed to it through the account. */
  async issue(grantId: string, sealed: string): Promise<void> {
    await this.client.json("POST", `/v1/grants/${grantId}/issue`, { auth: true, body: { sealed } });
    this.grants = this.grants.filter((g) => g.grantId !== grantId);
    this.changed();
  }

  async decline(grantId: string): Promise<void> {
    await this.client.json("POST", `/v1/grants/${grantId}/revoke`, { auth: true, body: {} });
    this.grants = this.grants.filter((g) => g.grantId !== grantId);
    this.changed();
  }

  /** The shell did what `status` asked for this Space. */
  async done(spaceId: string): Promise<void> {
    if (this.detach.delete(spaceId) || this.remove.has(spaceId)) await this.sync.stopSpace(spaceId, "detachHere");
    this.remove.delete(spaceId);
    if (this.revoke.delete(spaceId)) this.revoked.add(spaceId);
    if (this.purges.delete(spaceId)) await this.client.json("POST", `/v1/purges/${spaceId}/ack`, { auth: true, body: {} }).catch((e) => logWarn("cloud", "acknowledge a removed Space", e));
  }
}
