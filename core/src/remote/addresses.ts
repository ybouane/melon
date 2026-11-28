/**
 * Which of this machine's addresses a Melon Server advertises for direct connections, and which peers its direct
 * listener talks to (T3 Code's rules, docs/MELON-REMOTE.md "Direct routes"):
 *
 *  - LAN: private IPv4 (10/8, 172.16/12, 192.168/16) on a real interface — not a container bridge, a VM host-only
 *    adapter or a veth, whose networks no other device shares.
 *  - Tailscale: the tailnet address (100.64/10 on the Tailscale interface) and its MagicDNS name, reachable from every
 *    device on the same tailnet wherever it is.
 *  - IPv6: global addresses (2000::/3), as extra routes: often blocked by home routers, cheap to try.
 *  - A cloud VM's private network is its provider's, which no client shares: there only the tailnet is advertised.
 *
 * Every connection is end-to-end encrypted and only authorized devices get a session, whatever the route; the peer
 * filter keeps a server on the public internet (a cloud VM, a forwarded port) from talking to strangers at all.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { connect as tcpConnect, isIPv4, isIPv6 } from "node:net";
import { networkInterfaces, platform as osPlatform, type NetworkInterfaceInfo } from "node:os";

export type DirectVia = "lan" | "tailnet" | "ipv6" | "mapped";

export interface DirectAddress {
  address: string;
  via: DirectVia;
}

/** Container bridges, VM host-only adapters and veths: networks no other device is on (T3's list). A host bridge such as
 *  `br0` or Proxmox's `vmbr0` carries the LAN address, so it stays. */
const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|podman|cni|flannel|cali|lxcbr|lxdbr|bridge[1-9]\d\d)/;
/** systemd-nspawn's and NixOS containers' host-side veths (Linux only: elsewhere these names are the person's own). */
const LINUX_CONTAINER_INTERFACE = /^(ve-|vb-|vz-)/;
/** Apple's peer-to-peer and low-latency WLAN interfaces carry link-local addresses only, never a route for a client. */
const APPLE_P2P_INTERFACE = /^(awdl|llw|anpi|ap\d)/;

export const isVirtualInterface = (name: string, platform: NodeJS.Platform = osPlatform()): boolean =>
  VIRTUAL_INTERFACE.test(name) || APPLE_P2P_INTERFACE.test(name) || (platform === "linux" && LINUX_CONTAINER_INTERFACE.test(name));

const v4parts = (a: string): number[] | null => {
  const s = a.replace(/^::ffff:/i, "");
  if (!isIPv4(s)) return null;
  return s.split(".").map(Number);
};

/** 100.64.0.0/10: what Tailscale hands out (shared with carrier-grade NAT and some other VPNs). */
export const isTailscaleV4 = (a: string): boolean => {
  const p = v4parts(a);
  return !!p && p[0] === 100 && p[1]! >= 64 && p[1]! <= 127;
};

/** Private IPv4: RFC 1918, or the 100.64/10 shared space (tailnet, CGNAT). Not loopback, not link-local. */
export const isPrivateV4 = (a: string): boolean => {
  const p = v4parts(a);
  if (!p) return false;
  const [x, y] = p as [number, number];
  return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || isTailscaleV4(a);
};

const v6first = (a: string): number | null => {
  if (!isIPv6(a)) return null;
  const head = a.split("%")[0]!.split(":")[0] ?? "";
  return head === "" ? 0 : parseInt(head, 16);
};

/** fd7a:115c:a1e0::/48 — Tailscale's IPv6 range. */
export const isTailnetV6 = (a: string): boolean => /^fd7a:115c:a1e0:/i.test(a);
/** Global unicast (2000::/3). */
export const isGlobalV6 = (a: string): boolean => {
  const f = v6first(a);
  return f !== null && f >= 0x2000 && f <= 0x3fff;
};
/** Unique local (fc00::/7) and link-local (fe80::/10): on this network only. */
export const isLocalV6 = (a: string): boolean => {
  const f = v6first(a);
  return f !== null && ((f & 0xfe00) === 0xfc00 || (f & 0xffc0) === 0xfe80);
};

export const isLoopbackAddr = (a: string): boolean => a === "::1" || /^(::ffff:)?127\./.test(a);

/** The Tailscale interface: named so (Linux, Windows), or a macOS utun holding a tailnet IPv6 (WARP shares 100.64/10). */
export const isTailscaleInterface = (name: string, entries: readonly NetworkInterfaceInfo[]): boolean =>
  /^tailscale/i.test(name) || entries.some((e) => e.family === "IPv6" && isTailnetV6(e.address));

/** How many IPv6 routes to offer at most: macOS lists a stable and several temporary addresses per interface. */
const MAX_V6 = 2;

/** The addresses to advertise, best first (LAN, tailnet, IPv6). Pure: tests pass their own interfaces. */
export function directAddresses(o: {
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  platform?: NodeJS.Platform;
  onCloudVm?: boolean;
  ipv6?: boolean;
}): DirectAddress[] {
  const ifaces = o.interfaces ?? networkInterfaces();
  const platform = o.platform ?? osPlatform();
  const lan: DirectAddress[] = [];
  const tail: DirectAddress[] = [];
  const v6: DirectAddress[] = [];
  for (const [name, list = []] of Object.entries(ifaces)) {
    if (isVirtualInterface(name, platform)) continue;
    const tailscale = isTailscaleInterface(name, list);
    for (const e of list) {
      if (e.internal) continue;
      if (e.family === "IPv4" && isPrivateV4(e.address)) {
        if (tailscale) tail.push({ address: e.address, via: "tailnet" });
        else if (!o.onCloudVm && !isTailscaleV4(e.address)) lan.push({ address: e.address, via: "lan" });
      } else if (o.ipv6 !== false && e.family === "IPv6" && !tailscale && isGlobalV6(e.address) && !o.onCloudVm) {
        v6.push({ address: e.address, via: "ipv6" });
      }
    }
  }
  const seen = new Set<string>();
  return [...lan, ...tail, ...v6.slice(0, MAX_V6)].filter((a) => (seen.has(a.address) ? false : (seen.add(a.address), true)));
}

/** A URL for one address: IPv6 in brackets. */
export const directUrl = (address: string, port: number): string => (isIPv6(address) ? `ws://[${address}]:${port}` : `ws://${address}:${port}`);

/**
 * May the direct listener talk to this peer? Loopback, private IPv4 (LAN, tailnet) and IPv6 on this network or the
 * tailnet always; a global IPv6 peer only when this server offers IPv6 routes; any public peer only with router port
 * mapping on (the person opened the port to the internet on purpose). Everything else is dropped before a byte is read.
 */
export function acceptsPeer(addr: string | undefined, o: { ipv6: boolean; mapped: boolean }): boolean {
  if (!addr) return false;
  if (o.mapped) return true;
  const a = addr.replace(/^::ffff:/i, "");
  if (isLoopbackAddr(a) || isPrivateV4(a)) return true;
  if (isIPv6(a)) return isTailnetV6(a) || isLocalV6(a) || (o.ipv6 && isGlobalV6(a));
  return false;
}

// ── cloud VM ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * AWS, GCP, Azure, DigitalOcean, Hetzner, Linode, Vultr, OVH and Oracle all serve instance metadata at this link-local
 * address; a home or office machine has nothing there. A plain TCP connect (no HTTP) so a proxy can't answer for it.
 */
export function probeCloudVm(timeoutMs = 400): Promise<boolean> {
  if (process.env.MELON_CLOUD_VM === "1") return Promise.resolve(true);
  if (process.env.MELON_CLOUD_VM === "0" || osPlatform() === "darwin") return Promise.resolve(false); // Macs aren't cloud VMs here
  return new Promise((resolve) => {
    const s = tcpConnect({ host: "169.254.169.254", port: 80, timeout: timeoutMs });
    let done = false;
    const settle = (v: boolean): void => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(v);
    };
    s.once("connect", () => settle(true));
    s.once("timeout", () => settle(false));
    s.once("error", () => settle(false));
  });
}

// ── Tailscale ───────────────────────────────────────────────────────────────────────────────────────────────

// The standalone CLI first; the Mac app's own executable last (run with no app open, it starts Tailscale).
const TAILSCALE_BINS = ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/usr/bin/tailscale", "/usr/sbin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

/** Whether this machine is on its tailnet right now (an interface holds a tailnet address). */
export function onTailnet(ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): boolean {
  return Object.entries(ifaces).some(([name, list]) => !!list && isTailscaleInterface(name, list));
}

export interface TailscaleInfo {
  /** `mac.tailnet-abc.ts.net` (no trailing dot); null when MagicDNS is off. */
  dnsName: string | null;
  running: boolean;
}

/** Parse `tailscale status --json` (pure, for tests). */
export function parseTailscaleStatus(json: string): TailscaleInfo | null {
  try {
    const s = JSON.parse(json) as { BackendState?: unknown; Self?: { DNSName?: unknown } };
    const raw = typeof s.Self?.DNSName === "string" ? s.Self.DNSName.trim().replace(/\.$/, "") : "";
    // `tailscale down` keeps the last netmap's name: only a running backend's name is reachable.
    const running = s.BackendState === undefined ? true : s.BackendState === "Running";
    return { dnsName: raw && /^[a-z0-9.-]+$/i.test(raw) ? raw.toLowerCase() : null, running };
  } catch {
    return null;
  }
}

/** This machine's Tailscale status, when Tailscale is installed (its CLI answers within `timeoutMs`); else null. */
export async function tailscaleStatus(timeoutMs = 3000): Promise<TailscaleInfo | null> {
  if (process.env.MELON_TAILSCALE_STATUS !== undefined) return parseTailscaleStatus(process.env.MELON_TAILSCALE_STATUS);
  if (process.env.NODE_TEST_CONTEXT) return null; // tests never ask the machine's real Tailscale
  // Only a Tailscale that is already up is asked. On a Mac the CLI is the Tailscale app itself: running it while the
  // app is closed or disconnected starts the app, which then connects on its own (the person saw Tailscale turn on).
  if (!onTailnet()) return null;
  const bin = TAILSCALE_BINS.find((b) => existsSync(b)) ?? "tailscale";
  return new Promise((resolve) => {
    execFile(bin, ["status", "--json", "--peers=false"], { timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout) => {
      resolve(err ? null : parseTailscaleStatus(String(stdout)));
    });
  });
}
