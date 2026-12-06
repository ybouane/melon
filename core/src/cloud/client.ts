/**
 * JSON over HTTPS to Melon Cloud (docs/MELON-CLOUD.md; the service contract is its PROTOCOL.md). Every request carries
 * the build proof (X-Melon-Version / -Timestamp / -Signature = hex HMAC-SHA256(key, "<version>\n<ts>\n<METHOD>\n<path>")).
 * Signed-in calls carry the account's access token and refresh it once on a 401. A `clock_skew` refusal teaches the client
 * the service's clock (from the response `Date` header) and the call is repeated once with a corrected timestamp.
 */
import { createHmac } from "node:crypto";
import WebSocket from "ws";
import { resolveCloudConfig, type CloudConfig } from "./config.js";
import { CloudError } from "./errors.js";

export interface CallOptions {
  body?: unknown;
  /** Send the account's bearer token (refreshed once on a 401). */
  auth?: boolean;
}

export interface CloudClientOptions {
  /** Where the service is; default = environment / shell-handed configuration. Null = every call fails `not_configured`. */
  config?: () => CloudConfig | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class CloudClient {
  /** Supplies (and refreshes) the bearer token; set by `CloudAccount`. */
  tokenProvider: ((forceRefresh: boolean) => Promise<string>) | null = null;
  /** Service clock minus ours (ms), learnt from a `clock_skew` refusal. */
  clockOffsetMs = 0;
  private readonly cfg: () => CloudConfig | null;
  private readonly f: typeof fetch;
  private readonly timeoutMs: number;

  constructor(o: CloudClientOptions = {}) {
    this.cfg = o.config ?? (() => resolveCloudConfig());
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.timeoutMs = o.timeoutMs ?? 20_000;
  }

  get config(): CloudConfig | null {
    return this.cfg();
  }
  get enabled(): boolean {
    return this.cfg() !== null;
  }

  /** The raw response body (empty for a 204). */
  async call(method: string, path: string, o: CallOptions = {}): Promise<{ status: number; text: string }> {
    let refreshed = false;
    let skewRetried = false;
    for (;;) {
      try {
        return await this.send(method, path, o, refreshed);
      } catch (e) {
        if (e instanceof CloudError && e.status === 401 && o.auth && !refreshed && !e.isBuildRefusal && e.cloudCode !== "signed_out") {
          refreshed = true;
          continue;
        }
        if (e instanceof CloudError && e.cloudCode === "clock_skew" && !skewRetried && this.clockOffsetMs !== 0) {
          skewRetried = true;
          continue;
        }
        throw e;
      }
    }
  }

  async json<T = Record<string, unknown>>(method: string, path: string, o: CallOptions = {}): Promise<T> {
    const { text } = await this.call(method, path, o);
    if (!text) return {} as T;
    try {
      const v = JSON.parse(text) as unknown;
      return (v && typeof v === "object" ? v : {}) as T;
    } catch {
      return {} as T;
    }
  }

  private async send(method: string, path: string, o: CallOptions, refreshed: boolean): Promise<{ status: number; text: string }> {
    const cfg = this.cfg();
    if (!cfg) throw CloudError.notConfigured();
    const url = new URL(path, cfg.baseUrl + "/");
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": `${cfg.appName} (cloud client)`,
      ...this.buildHeaders(cfg, method, url),
    };
    let payload: string | undefined;
    if (o.body !== undefined) {
      payload = JSON.stringify(o.body);
      headers["content-type"] = "application/json";
    }
    if (o.auth) {
      if (!this.tokenProvider) throw CloudError.signedOut();
      headers.authorization = `Bearer ${await this.tokenProvider(refreshed)}`;
    }
    let res: Response, text: string;
    try {
      res = await this.f(url, { method, headers, body: payload, signal: AbortSignal.timeout(this.timeoutMs), redirect: "error" });
      text = await res.text();
    } catch (e) {
      if (e instanceof CloudError) throw e;
      throw CloudError.offline();
    }
    if (res.status >= 200 && res.status < 300) return { status: res.status, text };
    let err: { code?: string; message?: string } | undefined;
    try {
      err = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error;
    } catch {
      err = undefined;
    }
    const code = typeof err?.code === "string" ? err.code : `http_${res.status}`;
    if (code === "clock_skew") {
      const server = Date.parse(res.headers.get("date") ?? "");
      if (Number.isFinite(server)) this.clockOffsetMs = server - Date.now();
    }
    const ra = Number(res.headers.get("retry-after"));
    throw new CloudError(res.status, code, err?.message ?? `Melon Cloud: HTTP ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
  }

  /** The build proof for one request (empty with no build key: a local melon-cloud that allows unsigned clients). */
  buildHeaders(cfg: CloudConfig, method: string, url: URL): Record<string, string> {
    if (!cfg.build) return {};
    const ts = String(Math.floor((Date.now() + this.clockOffsetMs) / 1000));
    const sig = createHmac("sha256", cfg.build.key).update(`${cfg.build.version}\n${ts}\n${method.toUpperCase()}\n${url.pathname}`).digest("hex");
    return { "x-melon-version": cfg.build.version, "x-melon-timestamp": ts, "x-melon-signature": sig };
  }

  /** A WebSocket to `path` authorised with the access token (not yet awaited for `open`). */
  async webSocket(path: string): Promise<WebSocket> {
    const cfg = this.cfg();
    if (!cfg) throw CloudError.notConfigured();
    if (!this.tokenProvider) throw CloudError.signedOut();
    const url = new URL(path, cfg.baseUrl + "/");
    const token = await this.tokenProvider(false);
    const wsUrl = new URL(url);
    wsUrl.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}`, ...this.buildHeaders(cfg, "GET", url) }, handshakeTimeout: 15_000 });
  }
}
