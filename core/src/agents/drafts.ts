/**
 * Composer drafts per thread, shared by every device on this Core, and the last-used model/effort per provider (the
 * default for new threads).
 *
 * Drafts are compare-and-set on `rev`, so a device never overwrites text it hasn't seen:
 *  - `set(threadId, text, baseRev)` succeeds when `baseRev` is the current rev, or when it is 0 ("I saw no draft") and
 *    there is no draft text now. Otherwise it returns `{conflict, current}` and changes nothing.
 *  - Empty text clears the draft; the row stays with its rev, so a stale save after a clear still conflicts.
 *  - A sent prompt clears it (`clear`, rev + 1).
 * Every change is published as `agent.draft` to the thread's subscribers. Drafts are not thread events: they don't
 * move the thread's seq or its replay window.
 */
import type { AgentDefaults, AgentDraft, ProviderDefaults, SetDraftResult } from "@melon/types";
import type { EventBus } from "../bus.js";
import type { Db } from "../remote/db.js";

/** Longest draft kept (the composer's own limit is 120 000 characters). */
export const DRAFT_MAX_CHARS = 200_000;

export const DRAFTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS ag_drafts (
    thread_id TEXT PRIMARY KEY, text TEXT NOT NULL, rev INTEGER NOT NULL, device_id TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ag_prefs (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
`;

const DEFAULTS_KEY = "defaults";

interface Row {
  text: string;
  rev: number;
  device_id: string;
  updated_at: number;
}

export class DraftStore {
  constructor(
    private db: Db,
    private bus: EventBus,
  ) {
    db.exec(DRAFTS_SCHEMA);
  }

  private row(threadId: string): Row | undefined {
    return this.db.prepare("SELECT text, rev, device_id, updated_at FROM ag_drafts WHERE thread_id=?").get(threadId) as Row | undefined;
  }

  /** The draft, or null when there is no draft text. */
  get(threadId: string): AgentDraft | null {
    const r = this.row(threadId);
    return r && r.text ? toDraft(r) : null;
  }

  /** The current rev (0 = never had a draft). */
  rev(threadId: string): number {
    return this.row(threadId)?.rev ?? 0;
  }

  set(threadId: string, text: string, baseRev: number, deviceId: string, now = Date.now()): SetDraftResult {
    const r = this.row(threadId);
    const rev = r?.rev ?? 0;
    const ok = baseRev === rev || (baseRev === 0 && !r?.text);
    if (!ok) return { conflict: true, current: r ? toDraft(r) : null };
    // Nothing to change: no new rev, no event.
    if (r && r.text === text) return { rev };
    if (!r && !text) return { rev: 0 };
    const next = rev + 1;
    this.write(threadId, text, next, deviceId, now);
    return { rev: next };
  }

  /** A prompt was sent: the draft is gone (rev + 1). No-op when there was no draft text. */
  clear(threadId: string, deviceId = "core", now = Date.now()): void {
    const r = this.row(threadId);
    if (!r?.text) return;
    this.write(threadId, "", r.rev + 1, deviceId, now);
  }

  remove(threadId: string): void {
    this.db.prepare("DELETE FROM ag_drafts WHERE thread_id=?").run(threadId);
  }

  private write(threadId: string, text: string, rev: number, deviceId: string, now: number): void {
    this.db
      .prepare(
        "INSERT INTO ag_drafts(thread_id,text,rev,device_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET text=excluded.text, rev=excluded.rev, device_id=excluded.device_id, updated_at=excluded.updated_at",
      )
      .run(threadId, text, rev, deviceId, now);
    this.bus.emit("agent.draft", { threadId, text, rev, deviceId, updatedAt: now });
  }

  // ── last-used model/effort per provider ───────────────────────────────────────────────────────────────────────

  defaults(): AgentDefaults {
    const r = this.db.prepare("SELECT value_json FROM ag_prefs WHERE key=?").get(DEFAULTS_KEY) as { value_json: string } | undefined;
    if (!r) return {};
    try {
      const v = JSON.parse(r.value_json) as AgentDefaults;
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }

  /** Remember what a provider was last used with; `agent.defaults` when that changed. */
  noteDefaults(provider: string, used: ProviderDefaults): boolean {
    if (!provider || provider === "mock") return false;
    const all = this.defaults() as Record<string, ProviderDefaults>;
    const cur = all[provider] ?? {};
    const next: ProviderDefaults = { ...cur };
    if (typeof used.model === "string" && used.model) next.model = used.model;
    if (typeof used.effort === "string" && used.effort) next.effort = used.effort;
    if (next.model === cur.model && next.effort === cur.effort) return false;
    all[provider] = next;
    this.db
      .prepare("INSERT INTO ag_prefs(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json")
      .run(DEFAULTS_KEY, JSON.stringify(all));
    this.bus.emit("agent.defaults", { defaults: all as AgentDefaults });
    return true;
  }
}

const toDraft = (r: Row): AgentDraft => ({ text: r.text, rev: r.rev, deviceId: r.device_id, updatedAt: r.updated_at });
