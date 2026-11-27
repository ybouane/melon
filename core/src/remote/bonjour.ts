/**
 * Bonjour on the local network (docs/MELON-REMOTE.md "Direct routes"): a Melon Server with direct access on announces
 * `_melon._tcp` on its direct port, so a device on the same network finds it even when its cached address is stale or
 * Melon Cloud is down. The announcement carries no name and no key, only `sid`: a hash of the server id that a paired
 * device can compute and a stranger can't turn back into anything. What a device finds is only an address to try: the
 * Noise handshake against the pinned key authenticates the server, as on every route.
 *
 * The system's own responder does the work (macOS `dns-sd`, Linux `avahi-publish-service` / `avahi-browse` when Avahi is
 * installed), so Melon never competes with it for port 5353.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { platform } from "node:os";

export const BONJOUR_TYPE = "_melon._tcp";

/** The announced id: the first 16 hex characters of SHA-256("melon-bonjour/1\n" + serverId). */
export const bonjourSid = (serverId: string): string =>
  createHash("sha256").update(`melon-bonjour/1\n${serverId}`, "utf8").digest("hex").slice(0, 16);

const DNS_SD = "/usr/bin/dns-sd";
const AVAHI_PUBLISH = ["/usr/bin/avahi-publish-service", "/usr/bin/avahi-publish"];
const AVAHI_BROWSE = "/usr/bin/avahi-browse";

/** Announce this server while the returned handle lives. Null when the system has no Bonjour responder to ask. */
/** Off when asked, and under the test runner unless a test turns it on (tests must not announce on the real network). */
export const bonjourEnabled = (): boolean =>
  process.env.MELON_BONJOUR === "1" || (process.env.MELON_BONJOUR !== "0" && !process.env.NODE_TEST_CONTEXT);

export function advertise(serverId: string, port: number, log?: (m: string) => void): { stop(): void } | null {
  if (!bonjourEnabled()) return null;
  const sid = bonjourSid(serverId);
  // A per-run instance name: unique on the network, and nothing that names the person or the machine.
  const name = `Melon ${sid.slice(0, 6)}${randomBytes(2).toString("hex")}`;
  let cmd: string | null = null;
  let args: string[] = [];
  if (platform() === "darwin" && existsSync(DNS_SD)) {
    cmd = DNS_SD;
    args = ["-R", name, BONJOUR_TYPE, "local.", String(port), "v=1", `sid=${sid}`];
  } else {
    const avahi = AVAHI_PUBLISH.find((b) => existsSync(b));
    if (avahi) {
      cmd = avahi;
      args = avahi.endsWith("-service") ? [name, BONJOUR_TYPE, String(port), "v=1", `sid=${sid}`] : ["-s", name, BONJOUR_TYPE, String(port), "v=1", `sid=${sid}`];
    }
  }
  if (!cmd) return null;
  let child: ChildProcess | null = null;
  let stopped = false;
  let restarts = 0;
  const start = (): void => {
    if (stopped) return;
    // Through a shell that ends the announcement when its stdin closes: if this process dies (even killed), the pipe
    // closes and nothing goes on announcing a server that isn't there.
    const q = (a: string) => `'${a.replace(/'/g, "'\\''")}'`;
    child = spawn("/bin/sh", ["-c", `${[cmd!, ...args].map(q).join(" ")} >/dev/null 2>&1 & p=$!; cat >/dev/null; kill $p`], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => undefined);
    child.on("exit", () => {
      child = null;
      // The responder restarted (or the network came back): announce again, a few times at most.
      if (!stopped && restarts++ < 20) setTimeout(start, 5000 * Math.min(restarts, 6)).unref?.();
    });
  };
  start();
  log?.(`announcing ${BONJOUR_TYPE} on port ${port}`);
  return {
    stop() {
      stopped = true;
      child?.stdin?.end();
      child = null;
    },
  };
}

export interface BonjourFind {
  sid: string;
  /** A resolved address (IPv4 preferred) and the port. */
  address: string;
  port: number;
}

/** Parse `dns-sd -L` output: "… can be reached at host.local.:43118 (interface 4)" and a TXT line "v=1 sid=…". */
export function parseDnsSdLookup(out: string): { host: string; port: number; sid: string | null } | null {
  const m = /can be reached at (\S+?)\.?:(\d+)/.exec(out);
  if (!m) return null;
  const sid = /\bsid=([0-9a-f]{16})\b/.exec(out)?.[1] ?? null;
  return { host: m[1]!, port: Number(m[2]), sid };
}

/** Parse `avahi-browse -rtp` lines: `=;eth0;IPv4;Melon abc;_melon._tcp;local;host.local;192.168.1.5;43118;"v=1" "sid=…"`. */
export function parseAvahiBrowse(out: string): BonjourFind[] {
  const found: BonjourFind[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("=")) continue;
    const f = line.split(";");
    if (f[4] !== BONJOUR_TYPE || !f[7] || !f[8]) continue;
    const sid = /sid=([0-9a-f]{16})/.exec(f.slice(9).join(";"))?.[1];
    if (sid) found.push({ sid, address: f[7], port: Number(f[8]) });
  }
  return found;
}

const run = (cmd: string, args: string[], ms: number): Promise<string> =>
  new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    c.stdout.setEncoding("utf8");
    c.stdout.on("data", (d: string) => (out.length < 1 << 16 ? (out += d) : undefined));
    const t = setTimeout(() => c.kill(), ms);
    c.on("error", () => undefined);
    c.on("close", () => {
      clearTimeout(t);
      resolve(out);
    });
  });

/**
 * Look for Melon Servers on the local network for `windowMs` (dns-sd browses until stopped). Each find is resolved to an
 * address; finds whose sid no paired server has are dropped by the caller. Empty without a Bonjour browser.
 */
export async function browse(windowMs = 2500): Promise<BonjourFind[]> {
  if (!bonjourEnabled()) return [];
  if (platform() === "darwin" && existsSync(DNS_SD)) {
    const listing = await run(DNS_SD, ["-B", BONJOUR_TYPE, "local."], windowMs);
    const names = new Set<string>();
    for (const line of listing.split("\n")) {
      // "Timestamp  A/R Flags if Domain  Service Type  Instance Name"
      const m = /\s(Add)\s+\d+\s+\d+\s+local\.\s+_melon\._tcp\.\s+(.+)$/.exec(line);
      if (m) names.add(m[2]!.trim());
    }
    const out: BonjourFind[] = [];
    await Promise.all(
      [...names].slice(0, 16).map(async (n) => {
        const r = parseDnsSdLookup(await run(DNS_SD, ["-L", n, BONJOUR_TYPE, "local."], 1500));
        if (!r?.sid) return;
        const addr = await lookup(r.host, { family: 4 }).catch(() => lookup(r.host).catch(() => null));
        if (addr) out.push({ sid: r.sid, address: addr.address, port: r.port });
      }),
    );
    return out;
  }
  if (existsSync(AVAHI_BROWSE)) return parseAvahiBrowse(await run(AVAHI_BROWSE, ["-rtp", "-k", BONJOUR_TYPE], windowMs + 1500));
  return [];
}

let cache: { at: number; finds: Promise<BonjourFind[]> } | null = null;
/** One browse shared by every link, at most once a minute (a network change clears it: `forgetBrowse`). */
export function browseCached(maxAgeMs = 60_000): Promise<BonjourFind[]> {
  if (!cache || Date.now() - cache.at > maxAgeMs) cache = { at: Date.now(), finds: browse().catch(() => []) };
  return cache.finds;
}
export const forgetBrowse = (): void => {
  cache = null;
};
