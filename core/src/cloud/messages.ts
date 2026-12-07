/**
 * Melon Cloud's announcements for a shell that doesn't fetch them itself (the Windows shell), as the macOS app does in
 * Cloud/CloudMessages.swift: `GET /v1/messages?app=&version=&channel=&locale=` returns an envelope
 * `{kid?, payload, sig}` (base64url) whose payload `{issuedAt, ttl?, messages}` must carry a valid Ed25519 signature
 * from the key pinned in the app (`MELON_CLOUD_PUBKEY`, base64 of the raw 32-byte key; never a key the service hands
 * over), be under 7 days old and not older than the last accepted one. The last good envelope is kept on disk
 * (`<home>/cloud/messages.json`) so announcements show offline. Counters: `POST /v1/messages/<id>/events {event}`.
 */
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CloudClient } from "./client.js";

export interface CloudMessage {
  id: string;
  rev?: number;
  [k: string]: unknown;
}
interface Envelope {
  kid?: string;
  payload: string;
  sig: string;
}
interface Payload {
  issuedAt: number;
  ttl?: number;
  messages: CloudMessage[];
}

/** Older payloads are refused (CloudMessages.maxAge). */
export const MAX_AGE_MS = 7 * 86_400_000;
/** Several windows ask on their own schedules; the service is asked at most this often. */
const MIN_REFETCH_MS = 5 * 60_000;
const EVENTS = new Set(["shown", "clicked", "dismissed"]);

const fromBase64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** The pinned key, from the base64 of its 32 raw bytes; null when absent or malformed. */
export function pinnedKey(b64: string | undefined): KeyObject | null {
  const raw = b64 ? Buffer.from(b64.trim(), "base64") : null;
  if (!raw || raw.length !== 32) return null;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
  } catch {
    return null;
  }
}

/** The payload, if `env` is signed by `key` and fresh (CloudMessages.verify). */
export function verifyEnvelope(env: unknown, key: KeyObject, now = Date.now()): Payload | null {
  const e = env as Partial<Envelope> | null;
  if (!e || typeof e.payload !== "string" || typeof e.sig !== "string") return null;
  const payload = fromBase64url(e.payload);
  const sig = fromBase64url(e.sig);
  try {
    if (!verify(null, payload, key, sig)) return null;
  } catch {
    return null;
  }
  let p: Payload;
  try {
    p = JSON.parse(payload.toString("utf8")) as Payload;
  } catch {
    return null;
  }
  if (typeof p?.issuedAt !== "number" || !Array.isArray(p.messages) || now - p.issuedAt >= MAX_AGE_MS) return null;
  p.messages = p.messages.filter((m) => m && typeof m.id === "string");
  return p;
}

export interface MessagesOptions {
  home: string;
  /** The pinned key's base64 (default: MELON_CLOUD_PUBKEY). */
  publicKey?: () => string | undefined;
  now?: () => number;
}

export class CloudMessages {
  private issuedAt = 0;
  private messages: CloudMessage[] = [];
  private fetchedAt = 0;
  private inflight: Promise<void> | null = null;
  private loaded = false;

  constructor(
    private readonly client: CloudClient,
    private readonly o: MessagesOptions,
  ) {}

  private get file() {
    return join(this.o.home, "cloud", "messages.json");
  }
  private key(): KeyObject | null {
    return pinnedKey(this.o.publicKey ? this.o.publicKey() : process.env.MELON_CLOUD_PUBKEY);
  }
  private now() {
    return this.o.now?.() ?? Date.now();
  }

  /**
   * The current announcements: the cached set, refreshed from the service when it is time. Nothing without the pinned
   * key or the service (unverifiable content is never shown).
   */
  async list(q: { app?: string; version?: string; channel?: string; locale?: string } = {}): Promise<{ messages: CloudMessage[] }> {
    const key = this.key();
    if (!key || !this.client.enabled) return { messages: [] };
    if (!this.loaded) {
      this.loaded = true;
      try {
        const p = verifyEnvelope(JSON.parse(readFileSync(this.file, "utf8")), key, this.now());
        if (p) {
          this.issuedAt = p.issuedAt;
          this.messages = p.messages;
        }
      } catch {
        // No cache yet.
      }
    }
    if (this.now() - this.fetchedAt >= MIN_REFETCH_MS) {
      this.inflight ??= this.refresh(key, q).finally(() => (this.inflight = null));
      await this.inflight;
    }
    return { messages: this.messages };
  }

  private async refresh(key: KeyObject, q: { app?: string; version?: string; channel?: string; locale?: string }) {
    const cfg = this.client.config;
    const params = new URLSearchParams({
      app: q.app || "windows",
      version: q.version || cfg?.build?.version || "",
      channel: q.channel || (/^(dev|beta)$/i.test(process.env.MELON_UPDATE_CHANNEL ?? "") ? "dev" : "stable"),
      locale: q.locale || "en",
    });
    let text: string;
    try {
      ({ text } = await this.client.call("GET", `/v1/messages?${params}`));
    } catch {
      return; // Offline or refused: keep what we have, ask again next time.
    }
    this.fetchedAt = this.now();
    let env: unknown;
    try {
      env = JSON.parse(text);
    } catch {
      return;
    }
    const p = verifyEnvelope(env, key, this.now());
    if (!p || p.issuedAt < this.issuedAt) return;
    this.issuedAt = p.issuedAt;
    this.messages = p.messages;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, text);
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      // The cache is a convenience.
    }
  }

  /** Anonymous aggregate counters (no account, no device): shown, clicked, dismissed. */
  async event(id: string, event: string): Promise<{ ok: boolean }> {
    if (!EVENTS.has(event) || !id || !this.client.enabled) return { ok: false };
    try {
      await this.client.call("POST", `/v1/messages/${encodeURIComponent(id)}/events`, { body: { event } });
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }
}
