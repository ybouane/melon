/**
 * Composer state that outlives a keystroke: drafts per session (they survive reloads and handoffs; T3
 * `composerDraftStore.ts`), prompt history for ArrowUp (T3 `composerPromptHistory.ts`), and the paste and length limits
 * (T3 `textPaste.ts` `PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES`, `chatAttachment.ts`).
 */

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
  try {
    const raw = kv?.getItem(key);
    if (!raw) return "";
    const v = JSON.parse(raw) as { md?: string; at?: number };
    return typeof v.md === "string" ? v.md : "";
  } catch {
    return "";
  }
}

export function saveDraft(key: string, md: string, kv: KV | null = store(), now = Date.now()): void {
  if (!kv) return;
  try {
    if (!md.trim()) {
      kv.removeItem(key);
      return;
    }
    kv.setItem(key, JSON.stringify({ md, at: now }));
    pruneDrafts(kv, now);
  } catch {
    /* storage full or blocked: drafts are best effort */
  }
}

export const clearDraft = (key: string, kv: KV | null = store()): void => {
  try {
    kv?.removeItem(key);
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
