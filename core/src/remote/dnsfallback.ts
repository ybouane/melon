/**
 * DNS for Cloudflare Quick Tunnel host names. A `*.trycloudflare.com` name exists only seconds after the tunnel starts;
 * a lookup that comes too early gets NXDOMAIN, which the system resolver then caches (negative caching) for minutes — so a
 * freshly rotated tunnel looks unreachable. Public resolvers cache it too (1.1.1.1 was seen flapping). So when the system
 * resolver says such a name doesn't exist, ask the zone's AUTHORITATIVE servers (no caching; the record shows up there
 * ~3 s after the tunnel registers), then the public resolvers. Each fallback query uses a FRESH resolver: c-ares keeps a
 * per-channel answer cache, so a reused resolver would replay its first NXDOMAIN forever. DNS is never trusted for
 * identity: the Noise handshake pins the server's key either way.
 */
import { lookup as sysLookup, Resolver, type LookupAddress, type LookupOneOptions } from "node:dns";

const TUNNEL_HOST = /\.trycloudflare\.com$/i;
const fresh = (servers: string[]): Resolver => {
  const r = new Resolver({ timeout: 4000, tries: 2 });
  r.setServers(servers);
  return r;
};
const publicResolver = (): Resolver => fresh(["1.1.1.1", "1.0.0.1"]);

/** trycloudflare.com's own name servers (addresses looked up once, refreshed hourly). */
let authIps: { ips: string[]; at: number } | null = null;
async function authoritativeResolver(): Promise<Resolver | null> {
  if (!authIps || Date.now() - authIps.at > 3600_000) {
    const base = new Resolver({ timeout: 4000, tries: 2 });
    try {
      const ns = await new Promise<string[]>((res, rej) => base.resolveNs("trycloudflare.com", (e, v) => (e ? rej(e) : res(v))));
      const ips = (await Promise.all(ns.slice(0, 3).map((n) => new Promise<string[]>((res) => base.resolve4(n, (e, v) => res(e ? [] : v)))))).flat();
      if (ips.length) authIps = { ips, at: Date.now() };
    } catch {
      /* keep what we had */
    }
  }
  return authIps ? fresh(authIps.ips) : null;
}

const resolveWith = (r: Resolver, host: string): Promise<{ address: string; family: 4 | 6 }[]> =>
  new Promise((res) =>
    r.resolve4(host, (e4, v4) => {
      if (!e4 && v4.length) return res(v4.map((a) => ({ address: a, family: 4 as const })));
      r.resolve6(host, (e6, v6) => res(!e6 && v6.length ? v6.map((a) => ({ address: a, family: 6 as const })) : []));
    }),
  );

type Cb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A `dns.lookup`-compatible function (for `http.request` / `ws` options). */
export function tunnelAwareLookup(host: string, opts: LookupOneOptions | number | Cb, cb?: Cb): void {
  const callback = (typeof opts === "function" ? opts : cb) as Cb;
  const options = (typeof opts === "object" ? opts : {}) as LookupOneOptions & { all?: boolean };
  sysLookup(host, options as never, ((err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => {
    if (!err || !TUNNEL_HOST.test(host) || (err.code !== "ENOTFOUND" && err.code !== "EAI_AGAIN")) return callback(err, address, family);
    void (async () => {
      const auth = await authoritativeResolver();
      let found = auth ? await resolveWith(auth, host) : [];
      if (!found.length) found = await resolveWith(publicResolver(), host);
      if (!found.length) return callback(err, address, family);
      if (options.all) return callback(null, found);
      callback(null, found[0]!.address, found[0]!.family);
    })();
  }) as never);
}
