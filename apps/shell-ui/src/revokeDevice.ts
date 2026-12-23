/** Revoking one device that may connect to this computer (Connections). */

export interface RevocableDevice {
  deviceId: string;
  publicKey?: string;
  /** How it was let in (`account`: through the Melon account). */
  basis?: string;
}

/**
 * Revoke it here; one that came in through the Melon account is signed out of the account too (as the Mac does), since
 * it still holds the account's key and would be let back in.
 */
export async function revokeDevice(run: <T>(method: string, params: object) => Promise<T | undefined>, d: RevocableDevice): Promise<void> {
  await run("devices.revoke", { deviceId: d.deviceId });
  if (d.basis !== "account" || !d.publicKey) return;
  const r = await run<{ devices: { id: string; current?: boolean; publicKey?: string | null }[] }>("cloud.devices", {});
  const account = r?.devices.find((x) => x.publicKey === d.publicKey && !x.current);
  if (account) await run("cloud.removeDevice", { id: account.id });
}
