/**
 * The person's own words for the command bar (Settings ▸ Shortcuts ▸ Your own words): `gh` opens an address, `gh melon`
 * fills it in, `t` runs a command, `work` goes to a Space, `sig` copies a text. Also what Quick Ask is told about a page.
 */
export const QUICK_KINDS = ["link", "command", "space", "text"] as const;
export type QuickKind = (typeof QUICK_KINDS)[number];

export interface Quick {
  word: string;
  kind: QuickKind;
  /** An address (`%s` for what follows the word), a tool's kind, a Space's id, or the text itself. */
  value: string;
}

const MAX = 200;
export const QUICK_TEXT_MAX = 5000;

/** A usable word: short, no spaces, and nothing that reads as an address or already means something (`task`, `note`). */
export function quickWord(raw: string): string | null {
  const w = raw.trim().toLowerCase();
  return /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,23}$/u.test(w) && !/^(?:task|todo|remind|note|ask)$/.test(w) ? w : null;
}

/** Only websites: a word must not be a way to run script or open Melon's own pages with parameters. */
export function quickLink(raw: string): string | null {
  const text = raw.trim();
  const url =
    /^[a-z][a-z\d+.-]*:/i.test(text) && !/^[^/]+:\d/.test(text)
      ? text
      : `${/^(?:localhost|127\.0\.0\.1)\b/i.test(text) ? "http" : "https"}://${text}`;
  try {
    // What's typed can fill in a path or a query, never choose the site.
    const u = new URL(url.replaceAll("%s", "melonquery"));
    return /^https?:$/.test(u.protocol) && u.hostname && !u.host.includes("melonquery") && !u.username && !u.password
      ? url
      : null;
  } catch {
    return null;
  }
}

/** The list as stored, with anything that isn't usable left out; the first of two with one word wins. */
export function readQuick(raw: unknown): Quick[] {
  const seen = new Set<string>();
  const out: Quick[] = [];
  for (const x of Array.isArray(raw) ? raw : []) {
    if (!x || typeof x !== "object" || typeof x.word !== "string" || typeof x.value !== "string") continue;
    const word = quickWord(x.word);
    const kind = QUICK_KINDS.find((k) => k === x.kind);
    const value = kind === "link" ? quickLink(x.value) : x.value.slice(0, QUICK_TEXT_MAX);
    if (!word || !kind || !value?.trim() || seen.has(word)) continue;
    seen.add(word);
    out.push({ word, kind, value });
    if (out.length >= MAX) break;
  }
  return out;
}

/** The entry typed text names exactly, with what follows the word. Words after it count only where there's a `%s`. */
export function matchQuick(text: string, list: readonly Quick[]): { quick: Quick; rest: string } | null {
  const x = /^(\S+)(?:\s+([\s\S]+))?$/.exec(text.trim());
  if (!x) return null;
  const quick = list.find((q) => q.word === x[1]!.toLowerCase());
  const rest = x[2]?.trim() ?? "";
  if (!quick || (rest && !(quick.kind === "link" && quick.value.includes("%s")))) return null;
  return { quick, rest };
}

/** The address of a link entry. With nothing to fill in, the site itself rather than an empty search. */
export function quickURL(q: Quick, rest: string): string {
  if (!q.value.includes("%s")) return q.value;
  return rest ? q.value.replaceAll("%s", () => encodeURIComponent(rest)) : new URL(q.value.replaceAll("%s", "")).origin;
}

const SECRET =
  /pass(?:word|wd|code)?|pwd|secret|token|key|auth|session|sid$|sig(?:nature)?|code|state|ticket|jwt|otp|email/i;

/** A page's address for an AI chat: without a sign-in, a fragment or parameters that may be private. */
export function addressToShare(raw: string): string {
  const u = new URL(raw);
  u.username = u.password = u.hash = "";
  const hidden: string[] = [];
  u.searchParams.forEach((value, name) => {
    if (SECRET.test(name) || value.length > 100) hidden.push(name);
  });
  for (const name of hidden) u.searchParams.delete(name);
  return u.href;
}

/** The longest part of a selection that is sent; it travels in an address. */
export const SELECTION_MAX = 1500;

/** A question about the page in front, or about the text selected on it. Nothing else of the page is sent. */
export function askAbout(question: string, page: { title: string; url: string }, selection?: string): string {
  const q = question.trim() || (selection ? "Explain this." : "What is this page about?");
  const cut = selection && selection.length > SELECTION_MAX ? `${selection.slice(0, SELECTION_MAX)}…` : selection;
  return cut ? `${q}\n\n"""\n${cut}\n"""` : `${q}\n\n${page.title.slice(0, 200)}\n${addressToShare(page.url)}`;
}
