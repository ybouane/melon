/**
 * Melon Connect client (optional). Everything here is opt-in: SSH, LAN and Tailscale work without any account.
 *
 *   sign in  : OAuth Authorization Code + PKCE (interactive) or Device Authorization Grant (headless host) against the
 *              OIDC provider the control plane advertises; tokens live in the secret store.
 *   register : prove possession of the ENVIRONMENT key, get a stable hostname + managed-tunnel token.
 *   run      : outbound-only — `cloudflared` carries data-plane traffic to the Core; a small control WebSocket answers
 *              "issue a one-time credential for client key K" requests. No inbound port, and the control plane never
 *              sees application traffic.
 *   connect  : (other device) ask the control plane to broker a credential from the environment, then talk to the
 *              environment's tunnel hostname DIRECTLY.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocket } from "ws";
import { ALL_REMOTE_SCOPES, RpcError, type ConnectStatus } from "@melon/rpc-protocol";
import type { AuthManager } from "./auth.js";
import type { EnvironmentIdentityStore } from "./identity.js";
import { deleteSecret, getSecret, setSecret } from "../secrets-store.js";

export interface ConnectDeps {
  home: string;
  auth: AuthManager;
  identity: EnvironmentIdentityStore;
  /** Control plane base URL (https://connect.example.com). */
  controlPlane?: string;
  fetch?: typeof fetch;
  openUrl?: (url: string) => void;
  cloudflaredBin?: string;
  /** Ensure this Core is serving on loopback `port` and accepts the tunnel `hostname` as its Host. */
  ensureListening?: (port: number, hostname: string) => Promise<void>;
  /** Pair this machine to another environment (supervisor.pairRelay) and return its summary. */
  pairRelay?: (o: {
    environmentId: string;
    fingerprint: string;
    url: string;
    token: string;
    name?: string;
  }) => Promise<unknown>;
  devicePublicKey?: () => string;
  deviceName?: () => string;
  /** Local port the tunnel's ingress points at. */
  localPort?: number;
}

interface Config {
  controlPlane: string;
  hostname?: string;
  registered?: boolean;
  account?: string;
  localPort?: number;
}
interface Tokens {
  access: string;
  refresh?: string;
  expiresAt: number;
  id?: string;
}
interface Discovery {
  client_id: string;
  scopes: string;
  authorization_endpoint: string;
  token_endpoint: string;
  device_authorization_endpoint?: string;
  audience: string;
}

const cfgPath = (home: string): string => join(home, "environment", "connect.json");
const TOK = "melon.connect.tokens";
const TUN = "melon.connect.tunnelToken";

export class ConnectService extends EventEmitter<{ status: [ConnectStatus] }> {
  private cfg: Config | null = null;
  private f: typeof fetch;
  private pending: { userCode: string; verificationUri: string } | null = null;
  private tunnel: ChildProcess | null = null;
  private tunnelState: ConnectStatus["tunnel"] = "stopped";
  private agent: WebSocket | null = null;
  private stopped = true;
  private lastError?: string;
  private timers = new Set<NodeJS.Timeout>();

  constructor(private d: ConnectDeps) {
    super();
    this.f = d.fetch ?? fetch;
    try {
      if (existsSync(cfgPath(d.home))) this.cfg = JSON.parse(readFileSync(cfgPath(d.home), "utf8"));
    } catch {
      this.cfg = null;
    }
    if (!this.cfg && (d.controlPlane || process.env.MELON_CONNECT_URL))
      this.cfg = { controlPlane: (d.controlPlane ?? process.env.MELON_CONNECT_URL)!.replace(/\/$/, "") };
  }

  private save(): void {
    if (!this.cfg) return;
    mkdirSync(join(this.d.home, "environment"), { recursive: true, mode: 0o700 });
    writeFileSync(cfgPath(this.d.home), JSON.stringify(this.cfg), { mode: 0o600 });
  }
  private plane(): string {
    if (!this.cfg?.controlPlane)
      throw new RpcError(
        "unavailable",
        "Melon Connect is not configured (set MELON_CONNECT_URL or pass --control-plane)",
      );
    return this.cfg.controlPlane;
  }
  get hostname(): string | undefined {
    return this.cfg?.hostname;
  }

  setControlPlane(url: string): void {
    this.cfg = { ...(this.cfg ?? { controlPlane: url }), controlPlane: url.replace(/\/$/, "") };
    this.save();
  }

  status(): ConnectStatus {
    const t = this.tokens();
    return {
      signedIn: !!t,
      account: this.cfg?.account,
      userCode: this.pending?.userCode,
      verificationUri: this.pending?.verificationUri,
      registered: !!this.cfg?.registered,
      hostname: this.cfg?.hostname,
      tunnel: this.tunnelState,
      error: this.lastError,
    };
  }
  private emitStatus(): void {
    this.emit("status", this.status());
  }

  // ── discovery + tokens ───────────────────────────────────────────────────────────────────────────
  private disco?: Discovery;
  async discover(): Promise<Discovery> {
    if (this.disco) return this.disco;
    const w = (await (await this.f(`${this.plane()}/.well-known/melon-connect`)).json()) as {
      client_id: string;
      scopes: string;
      audience: string;
      issuer: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      device_authorization_endpoint?: string;
    };
    let { authorization_endpoint: a, token_endpoint: t, device_authorization_endpoint: dv } = w;
    if (!a || !t) {
      const o = (await (await this.f(`${w.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`)).json()) as {
        authorization_endpoint: string;
        token_endpoint: string;
        device_authorization_endpoint?: string;
      };
      a ??= o.authorization_endpoint;
      t ??= o.token_endpoint;
      dv ??= o.device_authorization_endpoint;
    }
    return (this.disco = {
      client_id: w.client_id,
      scopes: w.scopes,
      authorization_endpoint: a!,
      token_endpoint: t!,
      device_authorization_endpoint: dv,
      audience: w.audience,
    });
  }

  private tokens(): Tokens | null {
    try {
      const s = getSecret(this.d.home, TOK);
      return s ? (JSON.parse(s) as Tokens) : null;
    } catch {
      return null;
    }
  }
  private setTokens(t: Tokens | null): void {
    if (t) setSecret(this.d.home, TOK, JSON.stringify(t));
    else deleteSecret(this.d.home, TOK);
  }

  private async storeTokenResponse(
    j: {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      id_token?: string;
      error?: string;
      error_description?: string;
    },
    prev?: Tokens | null,
  ): Promise<void> {
    if (!j.access_token) throw new RpcError("unauthenticated", j.error_description ?? j.error ?? "sign-in failed");
    this.setTokens({
      access: j.access_token,
      refresh: j.refresh_token ?? prev?.refresh,
      id: j.id_token,
      expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000,
    });
    const claims = this.claimsOf(j.id_token ?? j.access_token);
    this.cfg = {
      ...(this.cfg ?? { controlPlane: this.plane() }),
      account: (claims?.email as string | undefined) ?? (claims?.sub as string | undefined),
    };
    this.save();
  }
  private claimsOf(jwt: string): Record<string, unknown> | null {
    try {
      return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
    } catch {
      return null;
    }
  }

  async accessToken(): Promise<string> {
    const t = this.tokens();
    if (!t) throw new RpcError("unauthenticated", "not signed in to Melon Connect");
    if (t.expiresAt - Date.now() > 60_000) return t.access;
    if (!t.refresh) {
      this.setTokens(null);
      throw new RpcError("unauthenticated", "Melon Connect session expired; sign in again");
    }
    const d = await this.discover();
    const r = await this.f(d.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh, client_id: d.client_id }),
    });
    await this.storeTokenResponse((await r.json()) as never, t);
    return this.tokens()!.access;
  }

  /** Device Authorization Grant (RFC 8628) — for headless hosts. Resolves when the user has approved on another device. */
  async signInDevice(onPrompt?: (p: { userCode: string; verificationUri: string }) => void): Promise<void> {
    const d = await this.discover();
    if (!d.device_authorization_endpoint)
      throw new RpcError("unavailable", "this identity provider does not offer the device grant");
    const a = (await (
      await this.f(d.device_authorization_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: d.client_id, scope: d.scopes, audience: d.audience }),
      })
    ).json()) as {
      device_code: string;
      user_code: string;
      verification_uri: string;
      verification_uri_complete?: string;
      interval?: number;
      expires_in?: number;
    };
    this.pending = { userCode: a.user_code, verificationUri: a.verification_uri_complete ?? a.verification_uri };
    onPrompt?.(this.pending);
    this.emitStatus();
    let interval = (a.interval ?? 5) * 1000;
    const deadline = Date.now() + (a.expires_in ?? 600) * 1000;
    try {
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, interval));
        const r = await this.f(d.token_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: a.device_code,
            client_id: d.client_id,
          }),
        });
        const j = (await r.json()) as { access_token?: string; error?: string; error_description?: string };
        if (j.access_token) {
          await this.storeTokenResponse(j);
          return;
        }
        if (j.error === "slow_down") interval += 5000;
        else if (j.error && j.error !== "authorization_pending")
          throw new RpcError("unauthenticated", j.error_description ?? j.error);
      }
      throw new RpcError("deadline_exceeded", "the sign-in code expired; try again");
    } finally {
      this.pending = null;
      this.emitStatus();
    }
  }

  /** Authorization Code + PKCE (S256) with a loopback redirect — for interactive desktops. */
  async signInPkce(): Promise<void> {
    const d = await this.discover();
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const { code, redirect } = await new Promise<{ code: string; redirect: string }>((resolve, reject) => {
      const srv = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        if (u.pathname !== "/callback") {
          res.writeHead(404).end();
          return;
        }
        const ok = u.searchParams.get("state") === state && u.searchParams.get("code"); // state check defeats CSRF / code injection
        res
          .writeHead(ok ? 200 : 400, { "content-type": "text/plain" })
          .end(ok ? "Signed in to Melon. You can close this tab." : "Sign-in failed.");
        srv.close();
        ok
          ? resolve({
              code: u.searchParams.get("code")!,
              redirect: `http://127.0.0.1:${(srv.address() as { port?: number } | null)?.port ?? port}/callback`,
            })
          : reject(new RpcError("unauthenticated", u.searchParams.get("error") ?? "state mismatch"));
      });
      let port = 0;
      srv.listen(0, "127.0.0.1", () => {
        port = (srv.address() as { port: number }).port;
        const url = new URL(d.authorization_endpoint);
        url.search = new URLSearchParams({
          response_type: "code",
          client_id: d.client_id,
          redirect_uri: `http://127.0.0.1:${port}/callback`,
          scope: d.scopes,
          audience: d.audience,
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
        }).toString();
        this.pending = { userCode: "", verificationUri: url.toString() };
        this.emitStatus();
        (this.d.openUrl ?? defaultOpen)(url.toString());
        const t = setTimeout(() => {
          srv.close();
          reject(new RpcError("deadline_exceeded", "sign-in timed out"));
        }, 5 * 60_000);
        t.unref?.();
      });
    }).finally(() => {
      this.pending = null;
      this.emitStatus();
    });
    const r = await this.f(d.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirect,
        client_id: d.client_id,
        code_verifier: verifier,
      }),
    });
    await this.storeTokenResponse((await r.json()) as never);
  }

  async signOut(): Promise<void> {
    await this.stop();
    this.setTokens(null);
    if (this.cfg) {
      this.cfg = { controlPlane: this.cfg.controlPlane };
      this.save();
    }
    deleteSecret(this.d.home, TUN);
    this.emitStatus();
  }

  // ── authenticated control-plane calls ────────────────────────────────────────────────────────────
  private async api<T>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (auth) headers.authorization = `Bearer ${await this.accessToken()}`;
    const r = await this.f(`${this.plane()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
    if (!r.ok)
      throw new RpcError(
        r.status === 401
          ? "unauthenticated"
          : r.status === 404
            ? "not_found"
            : r.status === 503
              ? "unavailable"
              : r.status === 429
                ? "rate_limited"
                : "internal",
        j.error?.message ?? `control plane HTTP ${r.status}`,
      );
    return j;
  }

  // ── environment side ─────────────────────────────────────────────────────────────────────────────
  async register(): Promise<ConnectStatus> {
    const id = this.d.identity.file.environmentId;
    const sub = (this.claimsOf(await this.accessToken())?.sub as string) ?? "";
    const ch = await this.api<{ nonce: string }>("POST", "/v1/environments/challenge", {});
    const port = this.d.localPort ?? this.cfg?.localPort ?? 43117;
    const res = await this.api<{ hostname: string; tunnelToken: string }>("POST", "/v1/environments", {
      environmentId: id,
      name: this.d.identity.file.name,
      publicKey: this.d.identity.file.publicKey,
      nonce: ch.nonce,
      localPort: port,
      signature: this.d.identity.sign(`melon-register|${id}|${ch.nonce}|${sub}`), // bound to this account + a single-use nonce
    });
    setSecret(this.d.home, TUN, res.tunnelToken);
    this.cfg = { ...this.cfg!, hostname: res.hostname, registered: true, localPort: port };
    this.save();
    await this.d.ensureListening?.(port, res.hostname);
    this.emitStatus();
    return this.status();
  }

  /** Recover the tunnel with only the environment key (headless host whose user token has expired). */
  private recovering: Promise<void> | null = null;
  private recover(): Promise<void> {
    return (this.recovering ??= this.doRecover().finally(() => {
      this.recovering = null;
    })); // single-flight
  }
  private async doRecover(): Promise<void> {
    const id = this.d.identity.file.environmentId;
    const ch = (await (
      await this.f(`${this.plane()}/v1/environments/${id}/recover-challenge`, { method: "POST" })
    ).json()) as { nonce: string };
    const r = await this.f(`${this.plane()}/v1/environments/${id}/recover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nonce: ch.nonce,
        signature: this.d.identity.sign(`melon-recover|${id}|${ch.nonce}`),
        localPort: this.cfg?.localPort,
      }),
    });
    const j = (await r.json()) as { hostname?: string; tunnelToken?: string };
    if (!r.ok || !j.tunnelToken) throw new RpcError("unavailable", "tunnel recovery failed");
    setSecret(this.d.home, TUN, j.tunnelToken);
    if (j.hostname && this.cfg) {
      this.cfg.hostname = j.hostname;
      this.save();
    }
  }

  /** Start the outbound pieces: cloudflared (data plane) + the control WebSocket (credential brokering). */
  async start(): Promise<void> {
    if (!this.cfg?.registered) throw new RpcError("invalid_params", "register this environment first");
    this.stopped = false;
    this.startAgent(0);
    this.startCloudflared(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.agent?.close();
    this.agent = null;
    this.tunnel?.kill();
    this.tunnel = null;
    this.tunnelState = "stopped";
    this.emitStatus();
  }

  private later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }

  private startCloudflared(attempt: number): void {
    if (this.stopped) return;
    const token = getSecret(this.d.home, TUN);
    if (!token) {
      void this.recover().then(
        () => this.startCloudflared(attempt + 1),
        (e) => {
          this.lastError = (e as Error).message;
          this.later(() => this.startCloudflared(attempt + 1), 15_000);
        },
      );
      return;
    }
    this.tunnelState = "starting";
    this.emitStatus();
    const p = spawn(this.d.cloudflaredBin ?? "cloudflared", ["tunnel", "--no-autoupdate", "run", "--token", token], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.tunnel = p;
    let sawAuthFail = false;
    const onLine = (b: Buffer): void => {
      const s = b.toString();
      if (/Registered tunnel connection/i.test(s)) {
        this.tunnelState = "running";
        this.lastError = undefined;
        this.emitStatus();
      }
      if (/Unauthorized|tunnel.*(not found|deleted)|invalid.*token/i.test(s)) sawAuthFail = true;
    };
    p.stdout?.on("data", onLine);
    p.stderr?.on("data", onLine);
    p.on("error", (e) => {
      this.tunnelState = "error";
      this.lastError = `cannot run cloudflared: ${e.message} (install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)`;
      this.emitStatus();
    });
    p.on("close", () => {
      const stale = this.tunnel !== p; // a previous child's exit after stop()+start() must not spawn a duplicate
      if (this.tunnel === p) this.tunnel = null;
      if (this.stopped || stale) return;
      this.tunnelState = "error";
      this.emitStatus();
      if (sawAuthFail) deleteSecret(this.d.home, TUN); // the tunnel was deleted/rotated: re-provision via recover
      this.later(() => this.startCloudflared(attempt + 1), Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)));
    });
  }

  private startAgent(attempt: number): void {
    if (this.stopped || !this.cfg?.registered) return;
    const id = this.d.identity.file.environmentId;
    const url = `${this.plane().replace(/^http/, "ws")}/v1/environments/${id}/control`;
    const ws = new WebSocket(url);
    this.agent = ws;
    let ping: NodeJS.Timeout | undefined;
    ws.on("message", (raw) => {
      let m: { t: string; nonce?: string; id?: string; clientPublicKey?: string; sub?: string; deviceName?: string };
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m.t === "challenge" && m.nonce) {
        ws.send(
          JSON.stringify({
            t: "auth",
            environmentId: id,
            nonce: m.nonce,
            signature: this.d.identity.sign(`melon-control|${id}|${m.nonce}`),
          }),
        );
      } else if (m.t === "ready") {
        attempt = 0;
        ping = setInterval(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ t: "ping" })), 30_000);
        ping.unref?.();
      } else if (m.t === "bootstrap.request" && m.id && m.clientPublicKey) {
        try {
          // A one-time credential bound to THIS client key, valid 60s, issued by the environment itself.
          const { token, expiresAt } = this.d.auth.createPairingToken({
            ttlSec: 60,
            bindDevicePublicKey: m.clientPublicKey,
            scopes: ALL_REMOTE_SCOPES,
            label: `connect:${(m.sub ?? "").slice(0, 24)}:${m.deviceName ?? ""}`,
          });
          ws.send(JSON.stringify({ t: "bootstrap.response", id: m.id, token, expiresAt }));
        } catch (e) {
          ws.send(JSON.stringify({ t: "bootstrap.error", id: m.id, message: (e as Error).message }));
        }
      }
    });
    const retry = (): void => {
      if (ping) clearInterval(ping);
      if (this.agent === ws) this.agent = null;
      if (!this.stopped)
        this.later(() => this.startAgent(attempt + 1), Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)));
    };
    ws.on("close", retry);
    ws.on("error", () => {
      /* close follows */
    });
  }

  // ── client side ──────────────────────────────────────────────────────────────────────────────────
  async environments(): Promise<{ environmentId: string; name: string; online: boolean; hostname: string }[]> {
    return (
      await this.api<{ environments: { environmentId: string; name: string; online: boolean; hostname: string }[] }>(
        "GET",
        "/v1/environments",
      )
    ).environments;
  }

  /** Broker a credential for `environmentId` and pair this device to its tunnel hostname. */
  async connectTo(environmentId: string): Promise<unknown> {
    if (!this.d.pairRelay || !this.d.devicePublicKey) throw new RpcError("internal", "no supervisor attached");
    const r = await this.api<{ environmentId: string; name: string; url: string; fingerprint: string; token: string }>(
      "POST",
      `/v1/environments/${environmentId}/connect`,
      { clientPublicKey: this.d.devicePublicKey(), deviceName: this.d.deviceName?.() ?? "device" },
    );
    return this.d.pairRelay({
      environmentId: r.environmentId,
      fingerprint: r.fingerprint,
      url: r.url,
      token: r.token,
      name: r.name,
    });
  }

  /** Sign-in kicked off from the UI: returns as soon as the prompt (code / URL) is known; completion is observed via status. */
  beginSignIn(mode: "device" | "pkce"): Promise<ConnectStatus> {
    this.lastError = undefined;
    const run = mode === "device" ? this.signInDevice() : this.signInPkce();
    run.then(
      () => this.emitStatus(),
      (e) => {
        this.lastError = (e as Error).message;
        this.emitStatus();
      },
    );
    return new Promise((resolve) => {
      const t = setInterval(() => {
        if (this.pending || this.lastError) {
          clearInterval(t);
          resolve(this.status());
        }
      }, 50);
      setTimeout(() => {
        clearInterval(t);
        resolve(this.status());
      }, 3000).unref?.();
    });
  }

  async unregister(): Promise<void> {
    await this.api("DELETE", `/v1/environments/${this.d.identity.file.environmentId}`);
    await this.stop();
    if (this.cfg) {
      this.cfg = { controlPlane: this.cfg.controlPlane, account: this.cfg.account };
      this.save();
    }
    deleteSecret(this.d.home, TUN);
    this.emitStatus();
  }
}

function defaultOpen(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd as string, args as string[], { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref();
  } catch {
    /* the URL is shown to the user as well */
  }
}
