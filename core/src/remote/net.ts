/** Network facts shared by the server (direct endpoints) and the client (route ordering). */
import { networkInterfaces } from "node:os";

/** Non-internal IPv4 addresses of this machine (LAN, Tailscale). */
export const lanAddresses = (): string[] => {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? []) if (!i.internal && i.family === "IPv4") out.push(i.address);
  return out;
};

/** 100.64.0.0/10 (CGNAT) is what Tailscale hands out. */
export const isTailscaleIp = (ip: string): boolean => {
  const m = /^100\.(\d+)\./.exec(ip);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
};
