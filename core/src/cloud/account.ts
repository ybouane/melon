/**
 * The Melon account (docs/MELON-CLOUD.md): sign in with an emailed 6-digit code, refresh tokens, list / sign out devices,
 * delete the account, approve a headless host. The session is persisted in the secrets store (store.ts), never in env.
 */
import type { CloudClient } from "./client.js";
import { CloudError } from "./errors.js";
import type { CloudSession, CloudStore } from "./store.js";

export type AccountPhase = "signedOut" | "awaitingCode" | "signedIn";

export interface AccountDevice {
  id: string;
  name: string;
  platform: string;
  /** Day granularity (UTC start of day, ms): the service keeps only the day a device last used its session. */
  lastSeenAt: number;
  current: boolean;
  publicKey: string | null;
  encPublicKey: string | null;
}

/** An entry of `GET /v1/account`'s device list as sent. */
export interface RawDevice {
  id: string;
  profile?: unknown;
  createdAt?: number;
  lastSeenAt?: number;
  publicKey?: string | null;
  encPublicKey?: string | null;
  /** The device's signature over its encryption key (deviceKeyStatement). */
  encSig?: string | null;
  current?: boolean;
  name?: string;
  platform?: string;
}

export interface AccountInfo {
  account: { id: string; email: string; createdAt?: number };
  devices: RawDevice[];
}

export class CloudAccount {
  private _session: CloudSession | null;
  private challenge: { id: string; email: string } | null = null;
  private refreshing: Promise<string> | null = null;
  /** Called after sign-in, sign-out and token changes. */
  onChange: (() => void) | null = null;
  /** Called when the account's session ended (sign-out, revoked, deleted) with the account it belonged to. */
  onSignedOut: ((accountId: string) => void) | null = null;
  /** Called after a successful sign-in. */
  onSignedIn: (() => void) | null = null;

  constructor(
    private readonly client: CloudClient,
    private readonly store: CloudStore,
  ) {
    this._session = client.enabled ? store.session() : null;
    client.tokenProvider = (force) => this.accessToken(force);
  }

  get session(): CloudSession | null {
    return this._session;
  }
  get phase(): AccountPhase {
    return this._session ? "signedIn" : this.challenge ? "awaitingCode" : "signedOut";
  }
  get pendingEmail(): string | null {
    return this.challenge?.email ?? null;
  }

  /** Re-read the stored session (the configuration may have appeared after construction). */
  reload(): void {
    this._session = this.client.enabled ? this.store.session() : null;
  }

  // ── sign in ──
  async start(emailRaw: string): Promise<{ email: string }> {
    const email = String(emailRaw ?? "").trim().toLowerCase();
    if (!email.includes("@") || !email.includes(".")) throw new CloudError(400, "invalid_email", "Enter a valid email address.");
    const r = await this.client.json<{ challengeId?: string }>("POST", "/v1/auth/start", { body: { email } });
    if (typeof r.challengeId !== "string") throw new CloudError(0, "bad_response", "Melon Cloud sent an unexpected answer.");
    this.challenge = { id: r.challengeId, email };
    this.onChange?.();
    return { email };
  }

  async verify(codeRaw: string): Promise<CloudSession> {
    if (!this.challenge) throw new CloudError(400, "no_challenge", "Ask for a sign-in code first.");
    const digits = String(codeRaw ?? "").replace(/\D/g, "");
    if (digits.length !== 6) throw new CloudError(400, "invalid_code", "The code has 6 digits.");
    // No device name or platform: Melon Cloud never sees them (they travel sealed with the account key, SYNC-E2E §3a).
    let r: Record<string, unknown>;
    try {
      r = await this.client.json("POST", "/v1/auth/verify", { body: { challengeId: this.challenge.id, code: digits } });
    } catch (e) {
      // The challenge is gone on too many attempts or when it expired: ask again.
      if (e instanceof CloudError && (e.cloudCode === "too_many_attempts" || e.cloudCode === "challenge_expired")) this.challenge = null;
      throw e;
    }
    const s = this.adopt(r, this.challenge.email);
    this.challenge = null;
    this.onChange?.();
    this.onSignedIn?.();
    return s;
  }

  cancelSignIn(): void {
    this.challenge = null;
    this.onChange?.();
  }

  async signOut(): Promise<void> {
    if (this._session) await this.client.call("POST", "/v1/auth/logout", { auth: true }).catch(() => undefined);
    this.clearSession();
  }

  /** A signed-in Melon approves a headless host (device flow) with the code that host shows. */
  async approveDevice(userCode: string): Promise<void> {
    const code = String(userCode ?? "").trim().toUpperCase();
    if (!code) throw new CloudError(400, "invalid_params", "Enter the code the other device shows.");
    await this.client.call("POST", "/v1/auth/device/approve", { auth: true, body: { userCode: code } });
  }

  // ── account + devices ──
  async info(): Promise<AccountInfo> {
    const r = await this.client.json<Partial<AccountInfo>>("GET", "/v1/account", { auth: true });
    if (!r.account || typeof r.account.id !== "string") throw new CloudError(0, "bad_response", "Melon Cloud sent an unexpected answer.");
    return { account: r.account, devices: Array.isArray(r.devices) ? r.devices : [] };
  }

  async removeDevice(id: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new CloudError(400, "invalid_params", "That isn't a device id.");
    await this.client.call("DELETE", `/v1/account/devices/${encodeURIComponent(id)}`, { auth: true });
  }

  async deleteAccount(confirmEmail?: string): Promise<void> {
    const email = this._session?.email;
    if (!email) throw CloudError.signedOut();
    if (confirmEmail !== undefined && confirmEmail.trim().toLowerCase() !== email.toLowerCase()) {
      throw new CloudError(400, "confirm_mismatch", "That isn't your account's email.");
    }
    await this.client.call("DELETE", "/v1/account", { auth: true, body: { confirm: email } });
    this.clearSession();
  }

  // ── tokens ──
  /** A valid access token, refreshed (once, shared by concurrent callers) when it's about to expire or was rejected. */
  async accessToken(forceRefresh: boolean): Promise<string> {
    const s = this._session;
    if (!s) throw CloudError.signedOut();
    if (!forceRefresh && s.expiresAt - Date.now() > 60_000) return s.accessToken;
    if (this.refreshing) return this.refreshing;
    const p = (async () => {
      try {
        const r = await this.client.json("POST", "/v1/auth/refresh", { body: { refreshToken: s.refreshToken } });
        return this.adopt(r, s.email).accessToken;
      } catch (e) {
        if (e instanceof CloudError && (e.status === 401 || e.status === 403) && !e.isBuildRefusal) this.clearSession(); // revoked elsewhere, or a reused refresh token
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    this.refreshing = p;
    return p;
  }

  private adopt(r: Record<string, unknown>, fallbackEmail: string): CloudSession {
    const account = r.account as { id?: unknown; email?: unknown } | undefined;
    if (typeof r.accessToken !== "string" || typeof r.refreshToken !== "string" || typeof account?.id !== "string" || typeof r.deviceId !== "string") {
      throw new CloudError(0, "bad_response", "Melon Cloud sent an unexpected answer.");
    }
    const s: CloudSession = {
      accessToken: r.accessToken,
      refreshToken: r.refreshToken,
      expiresAt: Date.now() + (typeof r.expiresIn === "number" ? r.expiresIn : 3600) * 1000,
      accountId: account.id,
      email: typeof account.email === "string" ? account.email : (this._session?.email ?? fallbackEmail),
      deviceId: r.deviceId,
    };
    this._session = s;
    this.store.saveSession(s);
    return s;
  }

  /** The session ended (signed out, revoked, deleted): forget it and tell the owner of the keys. */
  clearSession(): void {
    const prev = this._session;
    this._session = null;
    this.store.saveSession(null);
    if (prev) this.onSignedOut?.(prev.accountId);
    this.onChange?.();
  }
}
