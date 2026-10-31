/** Route helpers: classify addresses, order routes, and watch the machine's network for changes. */
import { networkInterfaces } from "node:os";
import { EventEmitter } from "node:events";
import type { RouteConfig, RouteKind } from "@melon/rpc-protocol";

const privateV4 = (h: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(h);
const cgnat = (h: string): boolean => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h); // Tailscale / CGNAT 100.64.0.0/10

/** Classify a direct URL: LAN (RFC1918), VPN (Tailscale CGNAT / *.ts.net / ZeroTier), else relay (public hostname). */
export function classifyUrl(url: string): RouteKind {
  const h = new URL(url).hostname;
  if (h === "127.0.0.1" || h === "localhost" || h === "::1") return "local";
  if (/\.ts\.net$/.test(h) || cgnat(h) || /^fd7a:115c:a1e0:/i.test(h)) return "vpn";
  if (privateV4(h) || /\.local$/.test(h)) return "lan";
  return "relay";
}

export const defaultPriority: Record<RouteKind, number> = { local: 0, lan: 10, vpn: 20, ssh: 30, relay: 40 };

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
