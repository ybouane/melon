/**
 * Anonymous usage statistics and the automatic crash reports' switch, for a shell that doesn't keep them itself (the
 * Windows shell), as the macOS app does (Cloud/Telemetry.swift, Diagnostics.autoSend):
 *
 * - Off unless the person turns them on (first-run guide or Settings ▸ Privacy), and only in a build configured for
 *   Melon Cloud (`available`). Events go to Melon Cloud (`POST /v1/telemetry`, the build-signed call), which keeps them
 *   as anonymous daily counts. An event names a feature and carries small enumerated values or counts, never a URL, a
 *   title, a search, a file name or anything typed.
 * - The installation id is random, not the account, and a new one is made each time statistics are turned back on.
 * - Queued in memory (at most 200), sent 25 at a time when 20 are waiting or 30 s after the first; a batch that can't
 *   reach the service (offline) is kept for the next try, any other failure drops it.
 *
 * The choices are kept in `<home>/cloud/telemetry.json`: `{enabled, autoSend, clientId?}`.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CloudClient } from "./client.js";
import { CloudError } from "./errors.js";

type Value = string | number | boolean;
type Params = Record<string, Value>;
interface Stored {
  enabled?: boolean;
  autoSend?: boolean;
  clientId?: string;
}

const MAX_QUEUED = 200;
const MAX_PARAMS = 18;
const BATCH = 25;
const FLUSH_AT = 20;
const FLUSH_AFTER_MS = 30_000;

export interface TelemetryOptions {
  home: string;
  /** Tests: shorter wait before a flush. */
  flushAfterMs?: number;
}

export interface TelemetryState {
  /** Statistics and reports can go somewhere: an official build. */
  available: boolean;
  /** Share anonymous usage statistics. */
  enabled: boolean;
  /** Send crash and error reports automatically. */
  autoSend: boolean;
}

/** An event's name: snake_case, short. */
const NAME = /^[a-z][a-z0-9_]{0,39}$/;

/** The values an event may carry: short strings, finite numbers, booleans (Telemetry.track). */
export function cleanParams(p: unknown): Params {
  const out: Params = {};
  if (!p || typeof p !== "object") return out;
  for (const [k, v] of Object.entries(p as Record<string, unknown>).slice(0, MAX_PARAMS)) {
    if (!NAME.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 100);
    else if (typeof v === "boolean") out[k] = v;
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

export class CloudTelemetry {
  private stored: Stored;
  private queue: { name: string; params: Params }[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sending = false;

  constructor(
    private readonly client: CloudClient,
    private readonly o: TelemetryOptions,
  ) {
    this.stored = this.read();
  }

  private get file() {
    return join(this.o.home, "cloud", "telemetry.json");
  }
  private read(): Stored {
    try {
      const j = JSON.parse(readFileSync(this.file, "utf8")) as Stored;
      return {
        enabled: j.enabled === true,
        autoSend: j.autoSend === true,
        ...(typeof j.clientId === "string" && j.clientId ? { clientId: j.clientId } : {}),
      };
    } catch {
      return {};
    }
  }
  private save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.stored));
      renameSync(tmp, this.file);
    } catch {
      // Not kept: the choice lasts until the Core restarts.
    }
  }

  get available(): boolean {
    return this.client.enabled;
  }
  state(): TelemetryState {
    return { available: this.available, enabled: this.stored.enabled === true, autoSend: this.stored.autoSend === true };
  }

  /** Change either switch; turning statistics on counts it, turning them off forgets the queue and the id. */
  set(p: { enabled?: unknown; autoSend?: unknown }): TelemetryState {
    if (typeof p.autoSend === "boolean" && p.autoSend !== this.stored.autoSend) {
      this.stored.autoSend = p.autoSend;
      this.save();
    }
    if (typeof p.enabled === "boolean" && p.enabled !== (this.stored.enabled === true)) {
      this.stored.enabled = p.enabled;
      if (!p.enabled) {
        this.queue = [];
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        delete this.stored.clientId;
      }
      this.save();
      if (p.enabled) this.track("telemetry_on");
    }
    return this.state();
  }

  private clientId(): string {
    if (!this.stored.clientId) {
      this.stored.clientId = randomUUID().toLowerCase();
      this.save();
    }
    return this.stored.clientId;
  }

  /** Queue an event (nothing unless statistics are on in an official build). */
  track(name: string, params?: unknown): void {
    if (!this.stored.enabled || !this.available || !NAME.test(name)) return;
    this.queue.push({ name, params: cleanParams(params) });
    if (this.queue.length > MAX_QUEUED) this.queue.splice(0, this.queue.length - MAX_QUEUED);
    if (this.queue.length >= FLUSH_AT) void this.flush();
    else this.schedule();
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.o.flushAfterMs ?? FLUSH_AFTER_MS);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.stored.enabled || !this.available || this.sending || this.queue.length === 0) return;
    const batch = this.queue.splice(0, BATCH);
    this.sending = true;
    try {
      await this.client.call("POST", "/v1/telemetry", { body: { clientId: this.clientId(), events: batch } });
    } catch (e) {
      // Offline: kept for the next try. Anything else drops the batch.
      if (e instanceof CloudError && e.status === 0 && e.cloudCode === "offline" && this.stored.enabled) {
        this.queue.unshift(...batch);
        if (this.queue.length > MAX_QUEUED) this.queue.splice(MAX_QUEUED);
      }
    } finally {
      this.sending = false;
      if (this.queue.length) this.schedule();
    }
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
