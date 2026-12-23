/**
 * Notes cloud sync (docs/NOTES.md §2, §4; melon-cloud PROTOCOL.md §4): this Core's own pull cursor over the opt-in
 * `notes` / `noteops` collections, uploads of its queued records sealed with the current notes key, `WS /v1/sync/live`
 * (pull on `changed`), and a pull every 60 s. Given by the shell in `remote.cloudSession` (`notesKeys`, `notesSpaces`,
 * `deviceId`); without a session or a notes key nothing leaves the Mac and local changes stay queued.
 */
import WebSocket from "ws";
import { cloudBuildHeaders } from "../remote/cloud.js";
import { openWithKeys, sealWithKey } from "../secure/vault.js";
import { logWarn } from "../log.js";
import type { InRecord, NotesStore, OutRecord, PushResult } from "./store.js";

export interface NotesCloudSession {
  url: string;
  accessToken: string;
  /** `{"<epoch>": b64u(NK[epoch])}`. */
  notesKeys?: Record<string, string>;
  notesSpaces?: string[];
  deviceId?: string;
}

export interface NotesSyncOptions {
  fetch?: typeof fetch;
  /** Build-proof headers (default: the official build's HMAC, `cloudBuildHeaders`). */
  headers?: (method: string, url: string) => Record<string, string>;
  /** Push debounce (default 250 ms). */
  debounceMs?: number;
  /** Periodic pull (default 60 s). */
  pollMs?: number;
}

const COLLECTIONS = new Set(["notes", "noteops"]);
const MAX_BACKOFF = 60_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`Melon Cloud: HTTP ${status}${code ? ` (${code})` : ""}`);
  }
}

interface CloudRecord {
  collection: string;
  id: string;
  data: unknown | null;
  hlc: string;
}

export class NotesSync {
  private base: string | null = null;
  private token = "";
  private keys = new Map<number, Buffer>();
  /** Set on a 401 / 4401: nothing more until the shell hands a new token. */
  private authFailed = false;
  private ws: WebSocket | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pushTimer: NodeJS.Timeout | null = null;
  private pullTimer: NodeJS.Timeout | null = null;
  private liveTimer: NodeJS.Timeout | null = null;
  private pushing: Promise<void> | null = null;
  private pulling: Promise<void> | null = null;
  private pushAgain = false;
  private pullAgain = false;
  private pushFails = 0;
  private pullFails = 0;
  private liveFails = 0;
  private warnedBuild = false;
  private lastError = "";
  private readonly f: typeof fetch;
  private readonly headers: (method: string, url: string) => Record<string, string>;
  private readonly debounceMs: number;
  private readonly pollMs: number;

  constructor(
    private readonly store: NotesStore,
    o: NotesSyncOptions = {},
  ) {
    this.f = o.fetch ?? fetch;
    this.headers = o.headers ?? cloudBuildHeaders;
    this.debounceMs = o.debounceMs ?? 250;
    this.pollMs = o.pollMs ?? 60_000;
  }

  get active(): boolean {
    return !!this.base && this.keys.size > 0 && !this.authFailed;
  }

  /** The shell's cloud session (re-sent on token refresh, keyring or synced-Space changes). null = signed out. */
  setSession(s: NotesCloudSession | null): void {
    const keys = new Map<number, Buffer>();
    for (const [e, k] of Object.entries(s?.notesKeys ?? {})) {
      const key = Buffer.from(String(k), "base64url");
      if (/^\d+$/.test(e) && key.length === 32) keys.set(Number(e), key);
    }
    let base: string | null = null;
    try {
      base = s?.url && s.accessToken ? new URL(s.url).origin : null;
    } catch {
      base = null;
    }
    if (!s || !base || !keys.size) {
      // Signed out, locked or no notes key: notes stay local; what changes is queued for later.
      this.stop();
      return;
    }
    const restartLive = base !== this.base || s.accessToken !== this.token || !this.ws;
    const wasActive = this.active;
    this.base = base;
    if (s.accessToken !== this.token) this.authFailed = false;
    this.token = s.accessToken;
    this.keys = keys;
    if (s.deviceId) this.store.setDevice(s.deviceId);
    this.store.setSyncedSpaces(Array.isArray(s.notesSpaces) ? s.notesSpaces.filter((x) => typeof x === "string") : []);
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => void this.pull(), this.pollMs);
      this.pollTimer.unref?.();
    }
    if (restartLive) this.connectLive();
    if (!wasActive || restartLive) void this.pull();
    this.schedulePush();
  }

  stop(): void {
    this.base = null;
    this.keys = new Map();
    for (const t of [this.pollTimer, this.pushTimer, this.pullTimer, this.liveTimer]) if (t) clearTimeout(t);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = this.pushTimer = this.pullTimer = this.liveTimer = null;
    this.store.synced = new Set();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  /** A local change was queued: push within ~debounce (not pushed back by further changes, so typing still syncs). */
  schedulePush(delay = this.debounceMs): void {
    if (!this.active || this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      void this.push();
    }, delay);
    this.pushTimer.unref?.();
  }
  private schedulePull(delay: number): void {
    if (!this.active || this.pullTimer) return;
    this.pullTimer = setTimeout(() => {
      this.pullTimer = null;
      void this.pull();
    }, delay);
    this.pullTimer.unref?.();
  }

  /** Wait until nothing is in flight (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 50 && (this.pushing || this.pulling || this.pushTimer || this.pullTimer); i++) {
      await Promise.all([this.pushing, this.pulling]);
      if (this.pushTimer || this.pullTimer) await new Promise((r) => setTimeout(r, this.debounceMs + 10));
    }
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────────────────────────────

  private buildHeaders(method: string, url: string): Record<string, string> {
    try {
      return this.headers(method, url);
    } catch (e) {
      if (!this.warnedBuild) logWarn("notes", "no Melon Cloud build proof: notes sync requests go unsigned", e);
      this.warnedBuild = true;
      return {};
    }
  }
  private async api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const url = `${this.base}${path}`;
    const r = await this.f(url, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...this.buildHeaders(method, url),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) {
      const j = (await r.json().catch(() => ({}))) as { error?: { code?: string } };
      throw new HttpError(r.status, j?.error?.code);
    }
    return (await r.json()) as T;
  }
  private failed(what: string, e: unknown, fails: number): number {
    if (e instanceof HttpError && e.status === 401) {
      this.authFailed = true;
      logWarn("notes", `${what}: Melon Cloud refused the session; waiting for a new one`);
      return 0;
    }
    const msg = `${what}: ${(e as Error)?.message ?? String(e)}`;
    if (msg !== this.lastError) logWarn("notes", msg);
    this.lastError = msg;
    return Math.min(MAX_BACKOFF, 1000 * 2 ** Math.min(fails, 6));
  }

  // ── records ────────────────────────────────────────────────────────────────────────────────────────

  /** A cloud record opened with the notes keys; undefined when it doesn't open (ignored, reported once). */
  private open(r: CloudRecord): InRecord | undefined {
    if (r.data === null) return { collection: r.collection, id: r.id, data: null, hlc: r.hlc };
    const data = openWithKeys(this.keys, r.collection, r.id, r.data);
    if (data === null) {
      this.store.reportUnopened(r.collection, r.id);
      return undefined;
    }
    return { collection: r.collection, id: r.id, data, hlc: r.hlc };
  }

  pull(): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.pulling) {
      this.pullAgain = true;
      return this.pulling;
    }
    this.pulling = (async () => {
      try {
        let resets = 0;
        for (let page = 0; page < 10_000 && this.active; page++) {
          const r = await this.api<{ reset?: boolean; records?: CloudRecord[]; cursor?: number; more?: boolean }>(
            "GET",
            `/v1/sync/pull?cursor=${this.store.cursor}&limit=1000&include=notes,noteops`,
          );
          if (r.reset) {
            if (++resets > 2) throw new Error("Melon Cloud keeps answering reset");
            this.store.beginReset();
            continue;
          }
          const recs: InRecord[] = [];
          for (const x of r.records ?? []) {
            if (!x || !COLLECTIONS.has(x.collection) || typeof x.id !== "string" || typeof x.hlc !== "string") continue;
            const o = this.open(x);
            if (o) recs.push(o);
          }
          this.store.applyPulled(recs, typeof r.cursor === "number" ? r.cursor : this.store.cursor);
          if (!r.more) break;
        }
        if (this.active && this.store.resetPending) this.store.finishReset();
        this.pullFails = 0;
      } catch (e) {
        const wait = this.failed("pulling notes", e, this.pullFails++);
        if (wait) this.schedulePull(wait);
      }
    })().finally(() => {
      this.pulling = null;
      if (this.pullAgain) {
        this.pullAgain = false;
        void this.pull();
      }
    });
    return this.pulling;
  }

  push(): Promise<void> {
    if (!this.active) return Promise.resolve();
    if (this.pushing) {
      this.pushAgain = true;
      return this.pushing;
    }
    this.pushing = (async () => {
      try {
        for (let round = 0; round < 1000 && this.active; round++) {
          const batch = this.store.collectOutgoing(500);
          if (!batch.length) break;
          // Writers always seal with the current epoch: the highest key given.
          const epoch = Math.max(...this.keys.keys());
          const key = this.keys.get(epoch)!;
          const ops = batch.map((r: OutRecord) => ({
            collection: r.collection,
            id: r.id,
            hlc: r.hlc,
            data: r.data === null ? null : sealWithKey(key, epoch, r.collection, r.id, r.data),
          }));
          let res: { results?: { collection: string; id: string; accepted: boolean; error?: string; current?: CloudRecord | null }[] };
          try {
            res = await this.api("POST", "/v1/sync/push", { ops });
          } catch (e) {
            this.store.release(batch);
            throw e;
          }
          const results: PushResult[] = (res.results ?? []).map((x) => ({
            collection: x.collection,
            id: x.id,
            accepted: !!x.accepted,
            error: x.error,
            current: x.accepted || !x.current ? undefined : (this.open(x.current) ?? null),
          }));
          this.store.ack(batch, results);
          // Refused for now (clock, quota): the next change or poll tries again.
          if (!results.length || results.some((x) => x.error === "clock_skew" || x.error === "quota_exceeded")) break;
        }
        this.pushFails = 0;
      } catch (e) {
        const wait = this.failed("pushing notes", e, this.pushFails++);
        if (wait) setTimeout(() => this.schedulePush(0), wait).unref?.();
      }
    })().finally(() => {
      this.pushing = null;
      if (this.pushAgain) {
        this.pushAgain = false;
        this.schedulePush();
      }
    });
    return this.pushing;
  }

  // ── live ───────────────────────────────────────────────────────────────────────────────────────────

  private connectLive(): void {
    const old = this.ws;
    this.ws = null;
    try {
      old?.close();
    } catch {
      /* gone */
    }
    if (this.liveTimer) clearTimeout(this.liveTimer);
    this.liveTimer = null;
    if (!this.active) return;
    const httpUrl = `${this.base}/v1/sync/live`;
    const ws = new WebSocket(httpUrl.replace(/^http/, "ws"), {
      headers: { authorization: `Bearer ${this.token}`, ...this.buildHeaders("GET", httpUrl) },
      handshakeTimeout: 20_000,
    });
    this.ws = ws;
    ws.on("open", () => {
      this.liveFails = 0;
      void this.pull(); // anything written while we weren't listening
    });
    ws.on("message", (raw) => {
      try {
        if ((JSON.parse(String(raw)) as { type?: string })?.type === "changed") this.schedulePull(30);
      } catch {
        /* not JSON: ignore */
      }
    });
    ws.on("error", () => {
      /* "close" follows */
    });
    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 401) this.authFailed = true;
      ws.terminate();
    });
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (code === 4401) this.authFailed = true;
      if (!this.active) return;
      const wait = Math.min(MAX_BACKOFF, 1000 * 2 ** Math.min(this.liveFails++, 6));
      this.liveTimer = setTimeout(() => {
        this.liveTimer = null;
        if (this.active && !this.ws) this.connectLive();
      }, wait);
      this.liveTimer.unref?.();
    });
  }
}
