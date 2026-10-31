/** Self-signed TLS for direct LAN/VPN exposure. Clients PIN the certificate's SHA-256 fingerprint (delivered in
 *  the pairing URL and /v1/identity signed over by the environment), so no public CA is needed and a network
 *  attacker cannot substitute a different certificate without detection. */
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { generate } from "selfsigned";
import { sha256hex } from "./crypto.js";

export interface TlsMaterial {
  key: string;
  cert: string;
  fingerprint: string;
}

export const lanAddresses = (): string[] => {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? []) if (!i.internal && i.family === "IPv4") out.push(i.address);
  return out;
};

const fp = (certPem: string): string => sha256hex(new X509Certificate(certPem).raw);

/** Load the persisted cert, regenerating if absent, near expiry, or missing a currently-held address (SAN). */
export async function loadOrCreateTls(home: string, hostnames: string[] = []): Promise<TlsMaterial> {
  const dir = join(home, "environment", "tls");
  const kf = join(dir, "key.pem");
  const cf = join(dir, "cert.pem");
  const ips = [...new Set(["127.0.0.1", ...lanAddresses()])];
  if (existsSync(kf) && existsSync(cf)) {
    try {
      const cert = readFileSync(cf, "utf8");
      const x = new X509Certificate(cert);
      const soon = Date.now() + 14 * 86400_000;
      const covers =
        ips.every((ip) => x.subjectAltName?.includes(ip)) && hostnames.every((h) => x.subjectAltName?.includes(h));
      if (new Date(x.validTo).getTime() > soon && covers)
        return { key: readFileSync(kf, "utf8"), cert, fingerprint: fp(cert) };
    } catch {
      /* regenerate */
    }
  }
  const altNames = [
    { type: 2, value: "localhost" },
    ...hostnames.map((h) => ({ type: 2, value: h })),
    ...ips.map((ip) => ({ type: 7, ip })),
  ];
  const pems = await generate([{ name: "commonName", value: "Melon Core" }], {
    keySize: 2048,
    algorithm: "sha256",
    days: 825,
    extensions: [{ name: "subjectAltName", altNames }],
  } as never);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(kf, pems.private, { mode: 0o600 });
  writeFileSync(cf, pems.cert, { mode: 0o644 });
  return { key: pems.private, cert: pems.cert, fingerprint: fp(pems.cert) };
}
