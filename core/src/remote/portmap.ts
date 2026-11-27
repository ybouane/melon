/**
 * Router port mapping (docs/MELON-REMOTE.md "Direct routes"), off unless the person turns it on: asks the home router to
 * forward a public port to this server's direct port, so devices anywhere connect straight to it. NAT-PMP first (Apple
 * and many other routers), then UPnP IGD. A router behind carrier-grade NAT hands out an address that isn't public: the
 * mapping is useless there and is reported as such, never advertised. Mappings are leased for an hour and renewed.
 */
import { createSocket } from "node:dgram";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { platform } from "node:os";
import { isPrivateV4 } from "./addresses.js";

export interface PortMapping {
  /** The router's public address and the port it forwards to us. */
  externalIp: string;
  externalPort: number;
  protocol: "nat-pmp" | "upnp";
}

export type PortMapState =
  | { state: "off" }
  | { state: "mapping" }
  | { state: "mapped"; mapping: PortMapping; since: number }
  | { state: "failed"; reason: string; at: number };

const LEASE_S = 3600;

/** The default gateway (IPv4). macOS: `route -n get default`; Linux: /proc/net/route. */
export async function defaultGateway(): Promise<string | null> {
  if (platform() === "linux") {
    try {
      for (const line of readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f[1] === "00000000" && f[2] && f[2] !== "00000000") {
          const h = f[2];
          return [6, 4, 2, 0].map((i) => parseInt(h.slice(i, i + 2), 16)).join(".");
        }
      }
    } catch {
      /* none */
    }
    return null;
  }
  return new Promise((resolve) =>
    execFile("/sbin/route", ["-n", "get", "default"], { timeout: 2000 }, (err, out) => {
      const m = !err && /gateway:\s*(\d+\.\d+\.\d+\.\d+)/.exec(String(out));
      resolve(m ? m[1]! : null);
    }),
  );
}

// ── NAT-PMP (RFC 6886) ──────────────────────────────────────────────────────────────────────────────────────────

function natPmp(gateway: string, msg: Buffer, expectOp: number, timeoutMs = 2500): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = createSocket("udp4");
    let tries = 0;
    let timer: NodeJS.Timeout;
    const done = (e: Error | null, b?: Buffer): void => {
      clearTimeout(timer);
      s.close();
      e ? reject(e) : resolve(b!);
    };
    s.on("error", (e) => done(e));
    s.on("message", (b, rinfo) => {
      if (rinfo.address !== gateway || b.length < 8 || b[1] !== expectOp) return;
      const result = b.readUInt16BE(2);
      if (result !== 0) return done(new Error(`NAT-PMP result ${result}`));
      done(null, b);
    });
    // RFC 6886 retransmits at 250 ms, doubling.
    const send = (): void => {
      s.send(msg, 5351, gateway);
      timer = setTimeout(() => (++tries < 4 ? send() : done(new Error("no NAT-PMP answer"))), 250 * 2 ** tries);
    };
    s.bind(0, () => send());
    void timeoutMs;
  });
}

async function natPmpMap(gateway: string, port: number, lifetime: number): Promise<PortMapping> {
  const ext = await natPmp(gateway, Buffer.from([0, 0]), 128);
  const externalIp = `${ext[8]}.${ext[9]}.${ext[10]}.${ext[11]}`;
  const req = Buffer.alloc(12);
  req[0] = 0;
  req[1] = 2; // TCP
  req.writeUInt16BE(port, 4);
  req.writeUInt16BE(lifetime ? port : 0, 6);
  req.writeUInt32BE(lifetime, 8);
  const r = await natPmp(gateway, req, 130);
  return { externalIp, externalPort: r.readUInt16BE(10), protocol: "nat-pmp" };
}

// ── UPnP IGD ────────────────────────────────────────────────────────────────────────────────────────────────

const SERVICES = ["urn:schemas-upnp-org:service:WANIPConnection:2", "urn:schemas-upnp-org:service:WANIPConnection:1", "urn:schemas-upnp-org:service:WANPPPConnection:1"];

function ssdpLocation(timeoutMs = 2500): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = createSocket({ type: "udp4", reuseAddr: true });
    const msg = Buffer.from(
      "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n",
    );
    const t = setTimeout(() => {
      s.close();
      reject(new Error("no UPnP gateway answered"));
    }, timeoutMs);
    s.on("error", (e) => {
      clearTimeout(t);
      s.close();
      reject(e);
    });
    s.on("message", (b) => {
      const m = /^location:\s*(\S+)/im.exec(b.toString());
      if (!m) return;
      clearTimeout(t);
      s.close();
      resolve(m[1]!);
    });
    s.bind(0, () => s.send(msg, 1900, "239.255.255.250"));
  });
}

function httpText(url: string, body?: { action: string; xml: string }, timeoutMs = 3000): Promise<{ text: string; localAddress?: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      {
        method: body ? "POST" : "GET",
        timeout: timeoutMs,
        headers: body ? { "Content-Type": 'text/xml; charset="utf-8"', SOAPAction: `"${body.action}"` } : {},
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text.length < 1 << 18 ? (text += c) : undefined));
        res.on("end", () => (res.statusCode && res.statusCode < 300 ? resolve({ text, localAddress: req.socket?.localAddress }) : reject(new Error(`HTTP ${res.statusCode}`))));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(body ? body.xml : undefined);
  });
}

const soap = (service: string, action: string, args: Record<string, string | number>): string =>
  `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${service}">${Object.entries(args)
    .map(([k, v]) => `<${k}>${v}</${k}>`)
    .join("")}</u:${action}></s:Body></s:Envelope>`;

/** The WAN service and its control URL in the gateway's description (pure, for tests). */
export function igdControl(descXml: string, location: string): { service: string; controlUrl: string } | null {
  for (const service of SERVICES) {
    const i = descXml.indexOf(`<serviceType>${service}</serviceType>`);
    if (i < 0) continue;
    const m = /<controlURL>\s*([^<\s]+)\s*<\/controlURL>/.exec(descXml.slice(i));
    if (m) return { service, controlUrl: new URL(m[1]!, location).toString() };
  }
  return null;
}

async function upnpMap(port: number, lifetime: number): Promise<PortMapping> {
  const location = await ssdpLocation();
  const desc = await httpText(location);
  const ctl = igdControl(desc.text, location);
  if (!ctl || !desc.localAddress) throw new Error("the UPnP gateway has no WAN connection service");
  const client = desc.localAddress.replace(/^::ffff:/, "");
  if (lifetime === 0) {
    await httpText(ctl.controlUrl, { action: `${ctl.service}#DeletePortMapping`, xml: soap(ctl.service, "DeletePortMapping", { NewRemoteHost: "", NewExternalPort: port, NewProtocol: "TCP" }) });
    return { externalIp: "", externalPort: port, protocol: "upnp" };
  }
  await httpText(ctl.controlUrl, {
    action: `${ctl.service}#AddPortMapping`,
    xml: soap(ctl.service, "AddPortMapping", {
      NewRemoteHost: "",
      NewExternalPort: port,
      NewProtocol: "TCP",
      NewInternalPort: port,
      NewInternalClient: client,
      NewEnabled: 1,
      NewPortMappingDescription: "Melon",
      NewLeaseDuration: lifetime,
    }),
  });
  const ip = await httpText(ctl.controlUrl, { action: `${ctl.service}#GetExternalIPAddress`, xml: soap(ctl.service, "GetExternalIPAddress", {}) });
  const externalIp = /<NewExternalIPAddress>\s*([^<\s]+)\s*</.exec(ip.text)?.[1] ?? "";
  return { externalIp, externalPort: port, protocol: "upnp" };
}

// ── the mapper ──────────────────────────────────────────────────────────────────────────────────────────────

/** Keeps one TCP port mapped while on: maps, renews at half the lease, re-maps on a network change, unmaps on stop. */
export class PortMapper {
  status: PortMapState = { state: "off" };
  private timer: NodeJS.Timeout | null = null;
  private port = 0;
  private on = false;

  constructor(private readonly onChange: (s: PortMapState) => void) {}

  start(port: number): void {
    if (this.on && this.port === port) return;
    this.on = true;
    this.port = port;
    void this.map();
  }

  /** The network changed: map again (the router, or our address on it, may be new). */
  refresh(): void {
    if (this.on) void this.map();
  }

  async stop(): Promise<void> {
    if (!this.on) return;
    this.on = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const was = this.status;
    this.set({ state: "off" });
    if (was.state === "mapped") {
      const gw = await defaultGateway();
      await (was.mapping.protocol === "nat-pmp" && gw ? natPmpMap(gw, this.port, 0) : upnpMap(was.mapping.externalPort, 0)).catch(() => undefined);
    }
  }

  private set(s: PortMapState): void {
    this.status = s;
    this.onChange(s);
  }

  private async map(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    if (this.status.state !== "mapped") this.set({ state: "mapping" });
    const errors: string[] = [];
    let got: PortMapping | null = null;
    const gw = await defaultGateway();
    if (gw) got = await natPmpMap(gw, this.port, LEASE_S).catch((e: Error) => (errors.push(`NAT-PMP: ${e.message}`), null));
    if (!got) got = await upnpMap(this.port, LEASE_S).catch((e: Error) => (errors.push(`UPnP: ${e.message}`), null));
    if (!this.on) return;
    if (got && (!got.externalIp || got.externalIp === "0.0.0.0" || isPrivateV4(got.externalIp))) {
      this.set({ state: "failed", reason: `the router's own address (${got.externalIp || "none"}) isn't public: this network is behind another router or carrier NAT`, at: Date.now() });
    } else if (got) {
      this.set({ state: "mapped", mapping: got, since: Date.now() });
    } else {
      this.set({ state: "failed", reason: errors.join("; ") || "no router answered", at: Date.now() });
    }
    // Renew at half the lease; after a failure, try again in 10 minutes (the router may come back or allow it later).
    this.timer = setTimeout(() => void this.map(), got ? (LEASE_S / 2) * 1000 : 10 * 60_000);
    this.timer.unref?.();
  }
}
