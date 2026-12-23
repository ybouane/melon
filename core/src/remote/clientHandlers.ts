import type { Handlers } from "../modules/module.js";
/** Client-side `remote.*` handlers contributed by the EnvironmentSupervisor. */
export interface RemoteClientHandlers {
  handlers: Handlers;
  /** The app's Melon Cloud session for discovery (null = none). */
  setCloud?(c: { base: string; token: string; discoveryKey?: Buffer | null } | null): void;
  /** The remote server running a Space (null = this machine runs it). */
  serverForSpace?(spaceId: string): Promise<{ client: { call<T>(m: string, p: unknown, o?: { deadlineMs?: number }): Promise<T> }; envId: string; serverId: string; edPub: string; name: string; remoteSpaceId: string } | null>;
  queueRevocation?(envId: string, r: { spaceId: string; edPub?: string }): void;
  pendingRevocations?(): { environmentId: string; name: string; spaceId: string; edPub?: string; at: number }[];
  /** Account access (docs/ACCOUNT-ACCESS.md): the per-server access key seeds from the shell (null = none). */
  setAccountAccess?(a: { epoch: number; keys: Record<string, string> } | null): void;
  /** This machine's own Melon Server, whose account access this device applies directly. */
  attachLocalServer?(s: { serverId: string; authority: import("./authority.js").DeviceAuthority; ensureReachable?: () => Promise<void> } | null): void;
  /** A device was removed from the account: revoke its key on every server this device manages. */
  accountDeviceRemoved?(edPub: string): Promise<unknown>;
  /** This device's identity (signs grants it issues). */
  readonly deviceIdentity?: { id: string; publicKey: string; encPublicKey: string; sign(m: string | Buffer): string; encPrivateKey?: () => Buffer };
  dispose(): void | Promise<void>;
}
