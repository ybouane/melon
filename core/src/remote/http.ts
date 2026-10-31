/** Minimal JSON-over-HTTP(S) helper with TLS certificate PINNING (for self-signed LAN/VPN Cores) and hard timeouts. */
import { request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { RpcError, type RpcErrorCode } from "@melon/rpc-protocol";
import { sha256hex } from "./crypto.js";

/**
 * An https Agent that PINS the server certificate by SHA-256 fingerprint. Node skips `checkServerIdentity` when
 * the chain already failed verification (always true for a self-signed cert), so pinning through that hook is
 * silently ineffective. Instead we complete the handshake ourselves, compare the peer certificate's fingerprint,
 * and only then hand the socket to the HTTP/WebSocket client — before a single request byte is written.
 */
export function pinnedAgent(pinSha256: string): HttpsAgent {
  const agent = new HttpsAgent({ keepAlive: false });
  (agent as any).createConnection = (opts: any, cb: (err: Error | null, s?: unknown) => void) => {
    const sock = tlsConnect({
      ...opts,
      rejectUnauthorized: false,
      servername: /^[\d.:]+$/.test(opts.host ?? "") ? undefined : opts.host,
    });
    sock.once("secureConnect", () => {
      const cert = sock.getPeerCertificate();
      const fp = cert?.raw ? sha256hex(cert.raw) : "";
      if (fp === pinSha256) cb(null, sock);
      else {
        sock.destroy();
        cb(new Error(`TLS certificate fingerprint mismatch (got ${fp.slice(0, 12)}…)`));
      }
    });
    sock.once("error", (e) => cb(e));
    return undefined;
  };
  return agent;
}

export interface HttpOptions {
  method?: "GET" | "POST";
  body?: unknown;
  token?: string;
  timeoutMs?: number;
  /** SHA-256 hex of the server certificate. Required for https unless the cert chains to a public CA (`ca: true`). */
  pinSha256?: string;
  /** Verify against system CAs (Cloudflare tunnel / relay hostnames). */
  publicCa?: boolean;
  signal?: AbortSignal;
}

export interface HttpResult {
  status: number;
  json: any;
  tlsFingerprint?: string;
}

export function httpJson(url: string, o: HttpOptions = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === "https:";
    const payload = o.body === undefined ? undefined : Buffer.from(JSON.stringify(o.body));
    const headers: Record<string, string | number> = { accept: "application/json" };
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = payload.length;
    }
    if (o.token) headers["authorization"] = `Bearer ${o.token}`;
    let seenFp: string | undefined;
    const opts: any = {
      method: o.method ?? "GET",
      hostname: u.hostname.replace(/^\[|\]$/g, ""),
      port: u.port || (secure ? 443 : 80),
      path: u.pathname + u.search,
      headers,
      signal: o.signal,
    };
    if (secure && !o.publicCa) {
      if (!o.pinSha256)
        return reject(new RpcError("unavailable", "https route requires a pinned certificate fingerprint"));
      opts.agent = pinnedAgent(o.pinSha256); // identity is established by the pin, not a CA
      seenFp = o.pinSha256;
    }
    const req = (secure ? httpsRequest : httpRequest)(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        let json: any = null;
        try {
          json = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
        } catch {
          /* non-JSON */
        }
        resolve({ status: res.statusCode ?? 0, json, tlsFingerprint: seenFp });
      });
    });
    const t = setTimeout(
      () => req.destroy(new RpcError("deadline_exceeded", `request to ${u.host} timed out`)),
      o.timeoutMs ?? 10_000,
    );
    req.on("close", () => clearTimeout(t));
    req.on("error", (e) => reject(e instanceof RpcError ? e : new RpcError("unavailable", `${u.host}: ${e.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

/** Unwrap a `{ok,result}|{ok:false,error}` envelope or throw the typed error. */
export function unwrap<T>(r: HttpResult): T {
  if (r.json && r.json.ok === true) return r.json.result as T;
  const e = r.json?.error;
  if (e?.code) throw new RpcError(e.code as RpcErrorCode, e.message ?? "error", e.details);
  throw new RpcError(r.status === 401 ? "unauthenticated" : "unavailable", `HTTP ${r.status}`);
}
