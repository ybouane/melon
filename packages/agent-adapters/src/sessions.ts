/**
 * Sessions started outside Melon — `claude` or `codex` in a terminal, the Codex app — found on disk so a Space can pick
 * them up (T3 Code's model). Nothing is copied or moved: the provider's own files stay the source of truth, a Melon
 * session links to the native session id, and the next turn resumes that same session, so it stays visible to
 * `claude --resume` / `codex resume` as well. Only the readable part of the history (what you and the agent said) is
 * read into Melon, capped, so the session opens with its context on screen.
 *
 * Where they live:
 *   Claude  <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<cwd slug>/<session uuid>.jsonl
 *   Codex   <CODEX_HOME or ~/.codex>/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl (+ session_index.jsonl names)
 */
import { statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { isZstd, readLines } from "./native/tail.js";

export type NativeProvider = "claude" | "codex";

export interface NativeMessage {
  role: "user" | "assistant" | "system";
  text: string;
  at?: number;
}

export interface NativeSession {
  provider: NativeProvider;
  /** Claude's session UUID or Codex's thread id: what a resume passes back to the provider. */
  sessionId: string;
  path: string;
  cwd: string;
  title: string;
  model?: string;
  startedAt: number;
  updatedAt: number;
  /** Messages you and the agent wrote (tool calls aren't counted). */
  messageCount: number;
  /** A very long session: the count covers only its start and its latest part. */
  partial?: boolean;
  /** The app that ran it, as the provider recorded it (Claude's `entrypoint`, Codex's `originator`). */
  source?: string;
  /** The first thing you asked, one line (search matches it when a title replaced it). */
  firstPrompt?: string;
}

/** The app a session came from, in words: Claude Code in a terminal, the Codex app, VS Code, another app on the SDK. */
export function sourceLabel(provider: NativeProvider, source?: string): string {
  const s = (source ?? "").toLowerCase();
  if (provider === "claude") {
    if (!s || s === "cli") return "Claude Code";
    if (s.includes("desktop")) return "Claude app";
    if (s.includes("vscode")) return "VS Code";
    if (s.includes("jetbrains")) return "JetBrains";
    if (s === "sdk-cli") return "claude -p";
    if (s.startsWith("sdk")) return "Agent SDK app";
    return source!;
  }
  if (!s || s === "codex_cli_rs" || s === "cli") return "Codex CLI";
  if (s.includes("desktop")) return "Codex app";
  if (s.includes("vscode")) return "VS Code";
  if (s.includes("exec")) return "codex exec";
  if (s === "melon") return "Melon";
  if (s.includes("t3")) return "T3 Code";
  return source!;
}

/** How far back a scan looks, and how much of a long session is read in. */
export const RECENT_MS = 30 * 24 * 3600_000;
export const MAX_MESSAGES = 200;
/** A long-running session can reach hundreds of MB: past this, only its start and its latest part are read. */
const BIG_FILE_BYTES = 32 * 1024 * 1024;
const HEAD_BYTES = 4 * 1024 * 1024;
const TAIL_BYTES = 24 * 1024 * 1024;

/** How much of a file is read: all of it up to `big` bytes, else its first `head` and last `tail` bytes. */
export interface ReadWindow {
  big: number;
  head: number;
  tail: number;
}
const FULL: ReadWindow = { big: BIG_FILE_BYTES, head: HEAD_BYTES, tail: TAIL_BYTES };
/** Listing every session on the machine only needs who, where, when and a title: the first and last few hundred KB. */
export const LIGHT: ReadWindow = { big: 512 * 1024, head: 256 * 1024, tail: 256 * 1024 };

export const claudeHome = (env: NodeJS.ProcessEnv = process.env) => env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
export const codexHome = (env: NodeJS.ProcessEnv = process.env) => env.CODEX_HOME || join(homedir(), ".codex");

/** True when `cwd` is `root` or inside it. */
export function within(cwd: string, root: string): boolean {
  const r = root.replace(/\/+$/, "");
  return cwd === r || cwd.startsWith(r + sep);
}

/** Claude names a project's folder after its cwd with every character that isn't a letter or digit turned into "-". */
export const claudeSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/** The records of a file (a `.jsonl.zst` decompressed), from `start` (a window that starts mid-file skips its partial
 *  first line) to `end`. */
async function* lines(path: string, start = 0, end?: number): AsyncGenerator<Record<string, unknown>> {
  for await (const l of readLines(path, { from: start, ...(end !== undefined ? { to: end } : {}), skipFirst: start > 0, acceptUnterminated: end === undefined })) {
    try {
      const o = JSON.parse(l.text) as unknown;
      if (o && typeof o === "object") yield o as Record<string, unknown>;
    } catch {
      // a torn last line while the provider is still writing
    }
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const time = (v: unknown): number | undefined => {
  const t = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** Drop the context blocks providers wrap around what you typed (<system-reminder>, <environment_context>, …). */
function stripWrappers(text: string): string {
  let t = text.replace(/<(system-reminder|environment_context|user_instructions|heartbeat|recommended_[a-z_]+|permissions[a-z_ ]*|INSTRUCTIONS)\b[^>]*>[\s\S]*?<\/\1>/g, "");
  t = t.replace(/^# AGENTS\.md instructions[\s\S]*?(?=\n\n[^#\s<]|$)/, "");
  return t.trim();
}

/** A user line as you typed it, or null for provider bookkeeping (command output, caveats, bare context). */
export function cleanUserText(raw: string): string | null {
  // A slash command reads back as the command you ran.
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(raw);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1]?.trim();
    const name = cmd[1]!.trim();
    return (name.startsWith("/") ? name : `/${name}`) + (args ? ` ${args}` : "");
  }
  const t = stripWrappers(raw);
  if (!t) return null;
  if (/^<(local-command-[a-z]+|bash-(input|stdout|stderr)|command-message)\b/.test(t)) return null;
  if (t.startsWith("Caveat: The messages below were generated by the user while running local commands")) return null;
  if (t.startsWith("[Request interrupted by user")) return null;
  if (t.startsWith("<")) return null; // another wrapper we don't know: never show it as the user's words
  return t;
}

function textParts(content: unknown, kinds: string[]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => obj(p))
    .filter((p) => kinds.includes(str(p.type) ?? "") && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("\n\n");
}

export interface ParsedSession {
  sessionId?: string;
  cwd?: string;
  title?: string;
  model?: string;
  startedAt?: number;
  updatedAt?: number;
  messages: NativeMessage[];
  /** A Codex subagent's own rollout: part of another session, not one to list. */
  subagent?: boolean;
  /** A big file read as its start and its end: the middle's messages aren't in `messages`. */
  partial?: boolean;
  /** The app that ran it (Claude `entrypoint`, Codex `originator`). */
  source?: string;
  /** A Codex automation's scheduled run: background work, not a conversation to carry on. */
  automation?: boolean;
}

/** Every record of a session file, or for a big one its first few MB and its last ones (middle skipped). */
async function* records(path: string, s: ParsedSession, w: ReadWindow): AsyncGenerator<Record<string, unknown>> {
  const size = (await stat(path)).size;
  if (isZstd(path)) {
    // Compressed (an older Codex rollout): it can't seek, so a big one is read as its start only.
    if (size * 8 <= w.big) {
      yield* lines(path);
      return;
    }
    s.partial = true;
    yield* lines(path, 0, w.head);
    return;
  }
  if (size <= w.big) {
    yield* lines(path);
    return;
  }
  s.partial = true;
  yield* lines(path, 0, w.head);
  yield { type: "__gap__" };
  yield* lines(path, Math.max(w.head, size - w.tail));
}

const GAP = (s: ParsedSession) => s.messages.push({ role: "system", text: "Earlier messages aren't shown here. The agent still has the whole conversation." });

/** Merge consecutive assistant lines (one turn's text, split around tool calls) into one message. */
function push(out: NativeMessage[], m: NativeMessage): void {
  const last = out[out.length - 1];
  if (last && last.role === "assistant" && m.role === "assistant") last.text += `\n\n${m.text}`;
  else out.push(m);
}

export async function parseClaude(path: string, w: ReadWindow = FULL): Promise<ParsedSession> {
  const s: ParsedSession = { messages: [] };
  let aiTitle: string | undefined;
  let customTitle: string | undefined;
  for await (const r of records(path, s, w)) {
    const type = str(r.type);
    if (type === "__gap__") {
      GAP(s);
      continue;
    }
    s.sessionId ??= str(r.sessionId);
    s.source ??= str(r.entrypoint);
    if (type === "ai-title") aiTitle = str(r.aiTitle) ?? aiTitle;
    if (type === "custom-title") customTitle = str(r.customTitle) ?? customTitle;
    if (type === "summary" && !aiTitle) aiTitle = str(r.summary);
    if (type !== "user" && type !== "assistant") continue;
    if (r.isSidechain || r.isMeta || r.isCompactSummary) continue;
    s.cwd ??= str(r.cwd);
    const at = time(r.timestamp);
    if (at) {
      s.startedAt ??= at;
      s.updatedAt = at;
    }
    const msg = obj(r.message);
    if (type === "user") {
      const raw = textParts(msg.content, ["text"]);
      const text = raw ? cleanUserText(raw) : null;
      if (text) s.messages.push({ role: "user", text, at });
    } else {
      const model = str(msg.model);
      if (model && model !== "<synthetic>") s.model = model;
      const text = textParts(msg.content, ["text"]).trim();
      if (text) push(s.messages, { role: "assistant", text, at });
    }
  }
  const first = s.messages.find((m) => m.role === "user")?.text;
  s.title = customTitle || aiTitle || first?.split("\n")[0]?.slice(0, 80);
  if (!s.sessionId) s.sessionId = basename(path, ".jsonl");
  return s;
}

export async function parseCodex(path: string, w: ReadWindow = FULL): Promise<ParsedSession> {
  const s: ParsedSession = { messages: [] };
  const fallback: NativeMessage[] = []; // older rollouts: event_msg user_message / agent_message
  for await (const r of records(path, s, w)) {
    const type = str(r.type);
    if (type === "__gap__") {
      GAP(s);
      continue;
    }
    const p = obj(r.payload);
    const at = time(r.timestamp);
    if (type === "session_meta") {
      s.sessionId = str(p.id) ?? str(p.session_id) ?? s.sessionId;
      s.cwd = str(p.cwd) ?? s.cwd;
      s.startedAt = time(p.timestamp) ?? at ?? s.startedAt;
      const src = obj(p.source);
      if (src.subagent || str(p.source)?.includes("subagent")) s.subagent = true;
      if (str(p.thread_source) === "automation") s.automation = true;
      s.source = str(p.originator) ?? s.source;
      continue;
    }
    if (at) {
      s.startedAt ??= at;
      s.updatedAt = at;
    }
    if (type === "turn_context") {
      s.model = str(p.model) ?? s.model;
      s.cwd ??= str(p.cwd);
    } else if (type === "response_item" && p.type === "message") {
      const role = str(p.role);
      if (role === "user") {
        const raw = textParts(p.content, ["input_text"]);
        const text = raw ? cleanUserText(raw) : null;
        if (text) s.messages.push({ role: "user", text, at });
      } else if (role === "assistant") {
        const text = textParts(p.content, ["output_text"]).trim();
        if (text) push(s.messages, { role: "assistant", text, at });
      }
    } else if (type === "event_msg" && (p.type === "user_message" || p.type === "agent_message")) {
      const raw = str(p.message);
      if (!raw) continue;
      if (p.type === "user_message") {
        const text = cleanUserText(raw);
        if (text) fallback.push({ role: "user", text, at });
      } else if (raw.trim()) push(fallback, { role: "assistant", text: raw.trim(), at });
    }
  }
  if (!s.messages.some((m) => m.role === "user") && fallback.length) s.messages = fallback;
  s.title = s.messages.find((m) => m.role === "user")?.text.split("\n")[0]?.slice(0, 80);
  if (!s.sessionId) s.sessionId = /([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl(\.zst)?$/i.exec(path)?.[1];
  return s;
}

/** Codex's own names for its threads (renames included): the newest entry per id wins. */
async function codexNames(env: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const names = new Map<string, { name: string; at: number }>();
  try {
    for await (const r of lines(join(codexHome(env), "session_index.jsonl"))) {
      const id = str(r.id);
      const name = str(r.thread_name);
      if (!id || !name) continue;
      const at = time(r.updated_at) ?? 0;
      if ((names.get(id)?.at ?? -1) <= at) names.set(id, { name, at });
    }
  } catch {
    // no index yet
  }
  return new Map([...names].map(([id, v]) => [id, v.name]));
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function recentFile(path: string, since: number): Promise<{ mtime: number; size: number } | null> {
  try {
    const st = await stat(path);
    if (!st.isFile() || st.mtimeMs < since) return null;
    return { mtime: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

async function claudeFiles(roots: string[], since: number, env: NodeJS.ProcessEnv, exact: boolean): Promise<string[]> {
  const base = join(claudeHome(env), "projects");
  const slugs = roots.map(claudeSlug);
  const out: string[] = [];
  for (const dir of await listDir(base)) {
    // The slug is lossy, so it only narrows the search; each session's own cwd decides.
    if (!slugs.some((s) => (exact ? dir === s : dir.startsWith(s)))) continue;
    for (const f of await listDir(join(base, dir))) {
      if (!f.endsWith(".jsonl")) continue;
      const path = join(base, dir, f);
      if (await recentFile(path, since)) out.push(path);
    }
  }
  return out;
}

async function codexFiles(since: number, env: NodeJS.ProcessEnv): Promise<string[]> {
  const base = join(codexHome(env), "sessions");
  const out: string[] = [];
  const day = (y: string, m: string, d: string) => Date.UTC(+y, +m - 1, +d + 1);
  for (const y of (await listDir(base)).filter((x) => /^\d{4}$/.test(x)).sort().reverse()) {
    for (const m of (await listDir(join(base, y))).filter((x) => /^\d{2}$/.test(x)).sort().reverse()) {
      for (const d of (await listDir(join(base, y, m))).filter((x) => /^\d{2}$/.test(x)).sort().reverse()) {
        if (day(y, m, d) < since - 86_400_000) return out; // folders are by start date; a session can run on a while
        for (const f of await listDir(join(base, y, m, d))) {
          if (!/^rollout-.*\.jsonl(\.zst)?$/.test(f)) continue;
          const path = join(base, y, m, d, f);
          if (await recentFile(path, since)) out.push(path);
        }
      }
    }
  }
  return out;
}

/** What each file held when last read, keyed by path and checked against its size and mtime. `light` = read as its
 *  head and tail only (an all-folders listing), so its message count covers only those. */
const scanned = new Map<string, { mtime: number; size: number; light: boolean; session: NativeSession | null }>();

/** The listing entry for a parsed file, or null when it isn't a conversation to offer. */
function toSession(provider: NativeProvider, path: string, p: ParsedSession, st: { mtimeMs: number; birthtimeMs: number }): NativeSession | null {
  if (p.subagent || p.automation || !p.sessionId || !p.cwd || !p.messages.some((m) => m.role === "user")) return null;
  const first = p.messages.find((m) => m.role === "user")?.text.split("\n")[0]?.slice(0, 200);
  return {
    provider,
    sessionId: p.sessionId,
    path,
    cwd: p.cwd,
    title: p.title || "Untitled session",
    ...(p.model ? { model: p.model } : {}),
    startedAt: p.startedAt ?? st.birthtimeMs,
    updatedAt: Math.max(p.updatedAt ?? 0, st.mtimeMs),
    messageCount: p.messages.filter((m) => m.role !== "system").length,
    ...(p.partial ? { partial: true } : {}),
    ...(p.source ? { source: p.source } : {}),
    ...(first ? { firstPrompt: first } : {}),
  };
}

/** A file's session, from the cache when the file hasn't changed. `light` reads only its head and tail; a cached full
 *  read always serves, a cached light one serves only a light request. */
async function summarize(provider: NativeProvider, path: string, light: boolean): Promise<NativeSession | null> {
  try {
    const st = await stat(path);
    const hit = scanned.get(path);
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size && (light || !hit.light)) return hit.session;
    const w = light ? LIGHT : FULL;
    const p = provider === "claude" ? await parseClaude(path, w) : await parseCodex(path, w);
    // A head with no cwd in it (a huge first record): the project folder's name still says where it ran.
    if (!p.cwd && provider === "claude") p.cwd = decodeClaudeSlug(basename(dirname(path)), isDirSync);
    const session = toSession(provider, path, p, st);
    scanned.set(path, { mtime: st.mtimeMs, size: st.size, light: light && st.size > w.big, session });
    return session;
  } catch {
    return null; // unreadable or mid-rotation: skip it
  }
}

export interface ScanOptions {
  /** Folders whose sessions to list (a Space's root): a session counts when its cwd is one of them or inside. */
  roots: string[];
  /** Only sessions run in a root itself, not below it (a Space with no folder of its own works in the home folder,
   *  which holds every project on the machine). */
  exact?: boolean;
  env?: NodeJS.ProcessEnv;
  sinceMs?: number;
  providers?: NativeProvider[];
}

/** True when `cwd` belongs to these roots (`exact`: is one of them). */
export function inRoots(cwd: string, roots: string[], exact = false): boolean {
  const c = cwd.replace(/\/+$/, "");
  return roots.some((r) => (exact ? c === r.replace(/\/+$/, "") : within(c, r)));
}

/** One entry per session (Codex can leave several rollouts for a thread): the newest file wins. */
function dedupe(found: NativeSession[]): NativeSession[] {
  const byId = new Map<string, NativeSession>();
  for (const s of found) {
    const k = `${s.provider}:${s.sessionId}`;
    if ((byId.get(k)?.updatedAt ?? -1) < s.updatedAt) byId.set(k, s);
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Sessions found on disk for these folders, newest first. Sessions with nothing you typed are left out. */
export async function scanNativeSessions(opts: ScanOptions): Promise<NativeSession[]> {
  const env = opts.env ?? process.env;
  const since = Date.now() - (opts.sinceMs ?? RECENT_MS);
  const want = new Set(opts.providers ?? ["claude", "codex"]);
  const found: NativeSession[] = [];
  const mine = (cwd: string) => inRoots(cwd, opts.roots, opts.exact);
  if (want.has("claude"))
    for (const f of await claudeFiles(opts.roots, since, env, Boolean(opts.exact))) {
      const s = await summarize("claude", f, false);
      if (s && mine(s.cwd)) found.push(s);
    }
  if (want.has("codex")) {
    const names = await codexNames(env);
    for (const f of await codexFiles(since, env)) {
      // A rollout opens with its session_meta: its cwd rules a file out without reading the rest.
      const cwd = await codexCwd(f);
      if (cwd !== undefined && !mine(cwd)) continue;
      const s = await summarize("codex", f, false);
      if (s && mine(s.cwd)) found.push({ ...s, title: names.get(s.sessionId) || s.title });
    }
  }
  return dedupe(found);
}

/** A rollout's cwd from its first line (its session_meta), without reading the rest; undefined when it doesn't say. */
async function codexCwd(path: string): Promise<string | undefined> {
  const hit = scanned.get(path);
  if (hit?.session) return hit.session.cwd;
  try {
    for await (const r of lines(path)) return r.type === "session_meta" ? str(obj(r.payload).cwd) : undefined;
  } catch {
    // unreadable: the full read will say
  }
  return undefined;
}

// ── Every folder's sessions (the agent tool's "All folders") ─────────────────────────────────────────────────────

const isDirSync = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The folder a Claude project directory is named after. Claude turns every character that isn't a letter or digit
 * into "-", so "-Users-me-my-app" may be /Users/me/my-app or /Users/me/my/app: the disk decides, trying the longest
 * names first. "--" is a "/." (a hidden folder). Undefined when no folder on disk matches (it was moved or deleted).
 */
export function decodeClaudeSlug(slug: string, isDir: (p: string) => boolean = isDirSync): string | undefined {
  if (!slug.startsWith("-")) return undefined;
  const parts = slug.slice(1).split("-");
  let budget = 4000;
  const seps = ["-", ".", "_", " "];
  const walk = (i: number, base: string): string | undefined => {
    if (i >= parts.length) return base || "/";
    // "" = a "." or "_" that began this name (the "-" before it was the "/").
    let lead = "";
    let k = i;
    while (k < parts.length && parts[k] === "") {
      lead += ".";
      k++;
    }
    for (let j = parts.length; j > k; j--) {
      const words = parts.slice(k, j);
      if (words.some((w) => w === "")) continue;
      for (const sep of words.length > 1 ? seps : ["-"]) {
        if (--budget < 0) return undefined;
        const leads = lead ? [lead, "_".repeat(lead.length)] : [""];
        for (const l of leads) {
          const path = `${base}/${l}${words.join(sep)}`;
          if (!isDir(path)) continue;
          const rest = walk(j, path);
          if (rest) return rest;
        }
      }
    }
    return undefined;
  };
  return walk(0, "");
}

/** `path` with the home folder written as "~" (how a row names a folder outside the Space). */
export function shortenHome(path: string, home: string = homedir()): string {
  const h = home.replace(/\/+$/, "");
  if (h && (path === h || path.startsWith(h + "/"))) return "~" + path.slice(h.length);
  return path;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const ymd = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** The words a search matches a session on: its title and first prompt, folder, provider and app, model, and dates
 *  (2026-11-03, "november", "nov 2026"). */
export function searchText(s: NativeSession, home?: string): string {
  const days = [...new Set([s.updatedAt, s.startedAt].filter(Boolean))];
  return [
    s.title,
    s.firstPrompt ?? "",
    s.cwd,
    shortenHome(s.cwd, home),
    s.provider,
    s.provider === "claude" ? "claude code" : "codex openai",
    sourceLabel(s.provider, s.source),
    s.model ?? "",
    ...days.flatMap((t) => {
      const m = MONTHS[new Date(t).getMonth()]!;
      return [ymd(t), `${m} ${m.slice(0, 3)} ${new Date(t).getFullYear()}`];
    }),
  ]
    .join("\n")
    .toLowerCase();
}

/** Every word of `query` appears in the session's search text (case-insensitive). An empty query matches all. */
export function matchesQuery(s: NativeSession, query: string | undefined, home?: string): boolean {
  const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
  if (!words.length) return true;
  const hay = searchText(s, home);
  return words.every((w) => hay.includes(w));
}

interface SessionFile {
  provider: NativeProvider;
  path: string;
  mtime: number;
}

/** Every session file on the machine, newest first. Only directory listings and stats: nothing is read. Listed again
 *  at most every few seconds, so typing a search doesn't re-walk the disk per key. */
const listings = new Map<string, { at: number; p: Promise<SessionFile[]> }>();
const LISTING_TTL_MS = 5_000;

/** The provider folders changed (the live index saw it): the next listing walks them again. */
export function invalidateNativeListings(): void {
  listings.clear();
}

async function statFiles(provider: NativeProvider, paths: string[], since: number): Promise<SessionFile[]> {
  const out: SessionFile[] = [];
  for (let i = 0; i < paths.length; i += 64) {
    const batch = await Promise.all(paths.slice(i, i + 64).map(async (path) => ({ path, st: await recentFile(path, since) })));
    for (const { path, st } of batch) if (st) out.push({ provider, path, mtime: st.mtime });
  }
  return out;
}

async function listAllFiles(env: NodeJS.ProcessEnv, since: number): Promise<SessionFile[]> {
  const cbase = join(claudeHome(env), "projects");
  const claude: string[] = [];
  for (const dir of await listDir(cbase)) {
    if (dir.startsWith(".")) continue;
    for (const f of await listDir(join(cbase, dir))) if (f.endsWith(".jsonl")) claude.push(join(cbase, dir, f));
  }
  const xbase = join(codexHome(env), "sessions");
  const codex: string[] = [];
  const digits = (n: number) => (x: string) => new RegExp(`^\\d{${n}}$`).test(x);
  for (const y of (await listDir(xbase)).filter(digits(4)))
    for (const m of (await listDir(join(xbase, y))).filter(digits(2)))
      for (const d of (await listDir(join(xbase, y, m))).filter(digits(2)))
        for (const f of await listDir(join(xbase, y, m, d))) if (/^rollout-.*\.jsonl(\.zst)?$/.test(f)) codex.push(join(xbase, y, m, d, f));
  const all = [...(await statFiles("claude", claude, since)), ...(await statFiles("codex", codex, since))];
  return all.sort((a, b) => b.mtime - a.mtime);
}

function listing(env: NodeJS.ProcessEnv, since: number): Promise<SessionFile[]> {
  const key = `${claudeHome(env)}\0${codexHome(env)}\0${since ? Math.floor(since / 60_000) : 0}`;
  const hit = listings.get(key);
  if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.p;
  const p = listAllFiles(env, since);
  listings.set(key, { at: Date.now(), p });
  p.catch(() => listings.delete(key));
  return p;
}

/** Codex's thread names, read again only when session_index.jsonl changes. */
const nameCache = new Map<string, { mtime: number; size: number; names: Map<string, string> }>();
async function codexNamesCached(env: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const path = join(codexHome(env), "session_index.jsonl");
  try {
    const st = await stat(path);
    const hit = nameCache.get(path);
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.names;
    const names = await codexNames(env);
    nameCache.set(path, { mtime: st.mtimeMs, size: st.size, names });
    return names;
  } catch {
    return new Map();
  }
}

export interface FindOptions {
  env?: NodeJS.ProcessEnv;
  providers?: NativeProvider[];
  /** Words that must all appear in the session's title, first prompt, folder, provider or date. */
  query?: string;
  offset?: number;
  limit?: number;
  /** Leave a session out before it counts toward the page (e.g. ones Melon already has open). */
  filter?: (s: NativeSession) => boolean;
  /** Only files changed in this window; omitted = every session on disk. */
  sinceMs?: number;
  /** The home folder search matches "~/…" against (the scanned machine's). */
  home?: string;
}

export interface FindResult {
  sessions: NativeSession[];
  /** Another page exists. */
  hasMore: boolean;
  /** Every file was looked at: `matched` is the full count. */
  complete: boolean;
  /** Sessions matched so far (all of them when `complete`). */
  matched: number;
}

/**
 * Sessions from every folder, newest first, a page at a time. Files are listed by mtime (no reads), then read
 * lazily — only their first and last few hundred KB, cached by mtime — just far enough to fill the requested page,
 * so the first page of thousands of sessions costs a handful of reads and a search stops at the page it needs.
 */
export async function findNativeSessions(opts: FindOptions = {}): Promise<FindResult> {
  const env = opts.env ?? process.env;
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.max(1, opts.limit ?? 50);
  const want = new Set(opts.providers ?? ["claude", "codex"]);
  const files = (await listing(env, opts.sinceMs ? Date.now() - opts.sinceMs : 0)).filter((f) => want.has(f.provider));
  const names = want.has("codex") ? await codexNamesCached(env) : new Map<string, string>();
  const seen = new Set<string>();
  const out: NativeSession[] = [];
  const BATCH = 8;
  let i = 0;
  for (; i < files.length && out.length <= offset + limit; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const parsed = await Promise.all(batch.map((f) => summarize(f.provider, f.path, true)));
    for (const s0 of parsed) {
      if (!s0) continue;
      const s = s0.provider === "codex" ? { ...s0, title: names.get(s0.sessionId) || s0.title } : s0;
      const k = `${s.provider}:${s.sessionId}`;
      if (seen.has(k)) continue; // an older rollout of a thread already listed
      seen.add(k);
      if (opts.filter && !opts.filter(s)) continue;
      if (!matchesQuery(s, opts.query, opts.home)) continue;
      out.push(s);
    }
  }
  const complete = i >= files.length;
  // Files are in mtime order, so the list is already newest first; a session's own last timestamp can differ slightly.
  return { sessions: out.slice(offset, offset + limit), hasMore: out.length > offset + limit, complete, matched: out.length };
}

/**
 * The history a picked-up session opens with: the first thing you asked plus the latest `MAX_MESSAGES`, with a note
 * where the middle was left out (the provider still has all of it, so the agent remembers everything).
 */
export async function readNativeHistory(provider: NativeProvider, path: string): Promise<ParsedSession> {
  const p = provider === "claude" ? await parseClaude(path) : await parseCodex(path);
  if (p.messages.length > MAX_MESSAGES + 1) {
    // (a big file's own gap note may fall in the cut; the cut's note says the same)
    const first = p.messages[0]!;
    const tail = p.messages.slice(-MAX_MESSAGES);
    const left = p.messages.length - MAX_MESSAGES - 1;
    p.messages = [first, { role: "system", text: `${left} earlier message${left === 1 ? " isn't" : "s aren't"} shown here. The agent still has the whole conversation.` }, ...tail];
  }
  return p;
}
