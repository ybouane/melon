/**
 * Composer state that outlives a keystroke: drafts per session (they survive reloads and handoffs; T3
 * `composerDraftStore.ts`), prompt history for ArrowUp (T3 `composerPromptHistory.ts`), and the paste and length limits
 * (T3 `textPaste.ts` `PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES`, `chatAttachment.ts`).
 */
import { keepInUrl, urlParam } from "../../../toolUrl.js";

/** Pasted text this big becomes a `pasted-text.txt` attachment instead of filling the composer. */
export const PASTE_ATTACHMENT_BYTES = 32 * 1024;
/** Longest prompt the composer sends. */
export const PROMPT_MAX_CHARS = 120_000;

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;
export const pasteBecomesAttachment = (text: string): boolean => utf8Bytes(text) >= PASTE_ATTACHMENT_BYTES;
export const promptTooLong = (text: string): boolean => text.length > PROMPT_MAX_CHARS;

// ── Drafts ──────────────────────────────────────────────────────────────────────────────────────

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key(i: number): string | null;
  readonly length: number;
}

const PREFIX = "melon.agent.draft.";
const MAX_DRAFTS = 60;
const MAX_AGE_MS = 30 * 86_400_000;

const store = (): KV | null => {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
};

/** The draft key for a session, or for the new-session composer in a Space. */
export const draftKey = (threadId: string | null | undefined, spaceId: string | undefined): string =>
  threadId ? `${PREFIX}${threadId}` : `${PREFIX}new:${spaceId ?? ""}`;

export function loadDraft(key: string, kv: KV | null = store()): string {
  return loadDraftState(key, kv).text;
}

/** A draft as kept here: the text, and the rev/text this device last synced with the Core (thread drafts). */
export interface LocalDraft {
  text: string;
  rev?: number;
  synced?: string;
}

export function loadDraftState(key: string, kv: KV | null = store()): LocalDraft {
  try {
    const raw = kv?.getItem(key);
    if (!raw) return { text: "" };
    const v = JSON.parse(raw) as { md?: string; rev?: number; synced?: string };
    return {
      text: typeof v.md === "string" ? v.md : "",
      ...(typeof v.rev === "number" ? { rev: v.rev } : {}),
      ...(typeof v.synced === "string" ? { synced: v.synced } : {}),
    };
  } catch {
    return { text: "" };
  }
}

/**
 * Keep the draft at once (every change: a tab switch, a reload or a discarded tab never loses what was typed). `sync`
 * records what the Core has; without it the last recorded sync state is kept.
 */
export function saveDraft(key: string, md: string, kv: KV | null = store(), now = Date.now(), sync?: { rev: number; synced: string }): void {
  if (!kv) return;
  try {
    const meta = sync ?? (() => {
      const cur = loadDraftState(key, kv);
      return cur.rev !== undefined ? { rev: cur.rev, synced: cur.synced ?? "" } : undefined;
    })();
    if (!md.trim() && !meta?.synced) {
      kv.removeItem(key);
      return;
    }
    kv.setItem(key, JSON.stringify({ md, at: now, ...(meta ? { rev: meta.rev, synced: meta.synced } : {}) }));
    pruneDrafts(kv, now);
  } catch {
    /* storage full or blocked: drafts are best effort */
  }
}

export const PLAN_DAY =
  "Plan my day in this Space. Use Melon's melon_today tool to see my open tasks, what's due, the sessions waiting for me and my recent notes. " +
  "Then propose a short plan, in order, with a reason for each step. Don't add or change any task until I say yes.";

/**
 * `?plan=day` (Tasks ▸ Today ▸ Plan My Day): the request goes into the new session's draft, for the person to send. The
 * address only says that it's wanted, never what to write, so no link can put words in someone's composer. What was
 * already being typed stays above it.
 */
export function takePlanRequest(spaceId: string | undefined, kv: KV | null = store()): void {
  if (urlParam("plan") !== "day" || urlParam("run")) return;
  keepInUrl({ plan: null });
  const key = draftKey(null, spaceId);
  const typed = loadDraft(key, kv).trim();
  if (!typed.includes(PLAN_DAY)) saveDraft(key, typed ? `${typed}\n\n${PLAN_DAY}` : PLAN_DAY, kv);
}

export const REPORT_ASK =
  "Here is a problem report from a page I have open. Give it a clear title, a short summary and steps to reproduce, then find the likely cause in this project. Don't change anything until I say yes.";

/**
 * `?plan=report&report=<id>` (Report a Broken Page ▸ Ask an Agent): the same for a report the Core holds. `read` fetches it;
 * the address only names it. Answers whether the draft changed.
 */
export async function takeReportRequest(spaceId: string | undefined, read: (id: string) => Promise<{ text: string }>, kv: KV | null = store()): Promise<boolean> {
  const id = urlParam("report");
  if (urlParam("plan") !== "report" || !id || urlParam("run")) return false;
  keepInUrl({ plan: null, report: null });
  const { text } = await read(id);
  const key = draftKey(null, spaceId);
  const typed = loadDraft(key, kv).trim();
  saveDraft(key, `${typed ? `${typed}\n\n` : ""}${REPORT_ASK}\n\n${text}`, kv);
  return true;
}

/** Images and files attached in the composer, kept with the draft (best effort: skipped when too big to store). */
export interface DraftAttachment {
  name: string;
  dataUrl: string;
  size?: number;
}
const ATTACH_MAX_CHARS = 2_000_000;

export function saveDraftAttachments(key: string, list: DraftAttachment[], kv: KV | null = store(), now = Date.now()): void {
  if (!kv) return;
  try {
    const k = `${key}:att`;
    const json = JSON.stringify({ list, at: now });
    if (!list.length || json.length > ATTACH_MAX_CHARS) kv.removeItem(k);
    else kv.setItem(k, json);
  } catch {
    /* best effort */
  }
}

export function loadDraftAttachments(key: string, kv: KV | null = store()): DraftAttachment[] {
  try {
    const v = JSON.parse(kv?.getItem(`${key}:att`) ?? "null") as { list?: DraftAttachment[] } | null;
    return Array.isArray(v?.list) ? v.list.filter((a) => typeof a?.name === "string" && typeof a?.dataUrl === "string") : [];
  } catch {
    return [];
  }
}

export const clearDraft = (key: string, kv: KV | null = store()): void => {
  try {
    kv?.removeItem(key);
    kv?.removeItem(`${key}:att`);
  } catch {
    /* ignore */
  }
};

/** Keep the newest drafts, and none older than a month. */
export function pruneDrafts(kv: KV, now = Date.now()): void {
  const all: Array<{ k: string; at: number }> = [];
  for (let i = 0; i < kv.length; i++) {
    const k = kv.key(i);
    if (!k?.startsWith(PREFIX)) continue;
    try {
      all.push({ k, at: (JSON.parse(kv.getItem(k) ?? "{}") as { at?: number }).at ?? 0 });
    } catch {
      all.push({ k, at: 0 });
    }
  }
  all.sort((a, b) => b.at - a.at);
  for (const [i, d] of all.entries()) if (i >= MAX_DRAFTS || now - d.at > MAX_AGE_MS) kv.removeItem(d.k);
}

// ── Prompt history ──────────────────────────────────────────────────────────────────────────────

/**
 * ArrowUp at the start of the composer walks back through the prompts sent in this session (newest first); ArrowDown at
 * the end walks forward, and past the newest gives back what was being typed.
 */
export class PromptHistory {
  private entries: string[] = [];
  private index = -1;
  private stash = "";

  /** Newest first. Duplicates in a row collapse. */
  set(prompts: string[]): void {
    const out: string[] = [];
    for (const p of prompts) if (p.trim() && out[out.length - 1] !== p) out.push(p);
    this.entries = out;
    if (this.index >= out.length) this.index = out.length - 1;
  }

  push(prompt: string): void {
    if (!prompt.trim()) return;
    if (this.entries[0] !== prompt) this.entries.unshift(prompt);
    this.reset();
  }

  reset(): void {
    this.index = -1;
    this.stash = "";
  }

  get browsing(): boolean {
    return this.index >= 0;
  }

  /** The previous (older) prompt, or null when there's none. `current` is kept to come back to. */
  prev(current: string): string | null {
    if (this.index + 1 >= this.entries.length) return null;
    if (this.index < 0) this.stash = current;
    this.index++;
    return this.entries[this.index]!;
  }

  /** The next (newer) prompt; past the newest, the stashed draft. Null when not browsing. */
  next(): string | null {
    if (this.index < 0) return null;
    this.index--;
    return this.index < 0 ? this.stash : this.entries[this.index]!;
  }
}
