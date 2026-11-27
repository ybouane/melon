/** Route helpers: classify addresses, order routes, and watch the machine's network for changes. */
import { networkInterfaces } from "node:os";
import { EventEmitter } from "node:events";
import type { RouteConfig, RouteKind } from "@melon/rpc-protocol";


/** Classify a URL: loopback, a Cloudflare Quick Tunnel, or a direct LAN/VPN address. */
export function classifyUrl(url: string): RouteKind {
  const h = new URL(url).hostname;
  if (h === "127.0.0.1" || h === "localhost" || h === "::1") return "local";
  if (/\.trycloudflare\.com$/.test(h)) return "tunnel";
  return "direct";
}

/** Preferred order (lower first): direct LAN/VPN, then the Quick Tunnel, then an SSH forward. v1 kinds map onto these. */
export const defaultPriority: Record<RouteKind, number> = { local: 0, direct: 10, lan: 10, vpn: 15, tunnel: 20, ssh: 30, relay: 90 };

/** v1 route kinds as v2 ones (`relay` routes are dropped: the Melon relay is retired). */
export function normalizeRoute(r: RouteConfig): RouteConfig | null {
  if (r.kind === "relay") return null;
  if (r.kind === "lan" || r.kind === "vpn") {
    if (!r.url) return null;
    const u = new URL(r.url);
    if (u.protocol === "https:" || u.protocol === "http:") return null; // a v1 TLS/bearer address: superseded by leases
    return { ...r, kind: "direct" };
  }
  return r;
}

/** A direct route's priority by its network: the local network first, then the tailnet, IPv6, a mapped router port —
 *  all before the tunnel (20). Same order on every client (the iPhone uses it too). */
export const directPriority: Record<"lan" | "tailnet" | "ipv6" | "mapped", number> = { lan: 10, tailnet: 12, ipv6: 14, mapped: 16 };

export const sortRoutes = (r: RouteConfig[]): RouteConfig[] => [...r].sort((a, b) => a.priority - b.priority);

/** A cheap fingerprint of the machine's addresses; a change means "re-probe the routes". */
export function networkSignature(): string {
  const out: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces()))
    for (const i of list ?? []) if (!i.internal) out.push(`${name}:${i.address}`);
  return out.sort().join("|");
}

export class NetworkWatcher extends EventEmitter<{ change: [] }> {
  private sig = networkSignature();
  private t: NodeJS.Timeout;
  constructor(intervalMs = 5000) {
    super();
    this.t = setInterval(() => {
      const s = networkSignature();
      if (s !== this.sig) {
        this.sig = s;
        this.emit("change");
      }
    }, intervalMs);
    this.t.unref?.();
  }
  stop(): void {
    clearInterval(this.t);
  }
}
