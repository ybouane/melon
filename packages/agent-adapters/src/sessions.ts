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
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { createInterface } from "node:readline";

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

export const claudeHome = (env: NodeJS.ProcessEnv = process.env) => env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
export const codexHome = (env: NodeJS.ProcessEnv = process.env) => env.CODEX_HOME || join(homedir(), ".codex");

/** True when `cwd` is `root` or inside it. */
export function within(cwd: string, root: string): boolean {
  const r = root.replace(/\/+$/, "");
  return cwd === r || cwd.startsWith(r + sep);
}

/** Claude names a project's folder after its cwd with every character that isn't a letter or digit turned into "-". */
export const claudeSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

async function* lines(path: string, start = 0, end?: number): AsyncGenerator<Record<string, unknown>> {
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8", start, ...(end !== undefined ? { end: end - 1 } : {}) }), crlfDelay: Infinity });
  let first = true;
  try {
    for await (const line of rl) {
      // A window that starts mid-file starts mid-line.
      if (first && start > 0) {
        first = false;
        continue;
      }
      first = false;
      if (!line) continue;
      try {
        const o = JSON.parse(line) as unknown;
        if (o && typeof o === "object") yield o as Record<string, unknown>;
      } catch {
        // a torn last line while the provider is still writing
      }
    }
  } finally {
    rl.close();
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
async function* records(path: string, s: ParsedSession): AsyncGenerator<Record<string, unknown>> {
  const size = (await stat(path)).size;
  if (size <= BIG_FILE_BYTES) {
    yield* lines(path);
    return;
  }
  s.partial = true;
  yield* lines(path, 0, HEAD_BYTES);
  yield { type: "__gap__" };
  yield* lines(path, Math.max(HEAD_BYTES, size - TAIL_BYTES));
}

const GAP = (s: ParsedSession) => s.messages.push({ role: "system", text: "Earlier messages aren't shown here. The agent still has the whole conversation." });

/** Merge consecutive assistant lines (one turn's text, split around tool calls) into one message. */
function push(out: NativeMessage[], m: NativeMessage): void {
  const last = out[out.length - 1];
  if (last && last.role === "assistant" && m.role === "assistant") last.text += `\n\n${m.text}`;
  else out.push(m);
}

export async function parseClaude(path: string): Promise<ParsedSession> {
  const s: ParsedSession = { messages: [] };
  let aiTitle: string | undefined;
  let customTitle: string | undefined;
  for await (const r of records(path, s)) {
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

export async function parseCodex(path: string): Promise<ParsedSession> {
  const s: ParsedSession = { messages: [] };
  const fallback: NativeMessage[] = []; // older rollouts: event_msg user_message / agent_message
  for await (const r of records(path, s)) {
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
  if (!s.sessionId) s.sessionId = /([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/i.exec(path)?.[1];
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
          if (!/^rollout-.*\.jsonl$/.test(f)) continue;
          const path = join(base, y, m, d, f);
          if (await recentFile(path, since)) out.push(path);
        }
      }
    }
  }
  return out;
}

/** What each file held when last read, keyed by path and checked against its size and mtime. */
const scanned = new Map<string, { mtime: number; size: number; session: NativeSession | null }>();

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

/** Sessions found on disk for these folders, newest first. Sessions with nothing you typed are left out. */
export async function scanNativeSessions(opts: ScanOptions): Promise<NativeSession[]> {
  const env = opts.env ?? process.env;
  const since = Date.now() - (opts.sinceMs ?? RECENT_MS);
  const want = new Set(opts.providers ?? ["claude", "codex"]);
  const found: NativeSession[] = [];
  const inRoots = (cwd: string) => opts.roots.some((r) => (opts.exact ? cwd.replace(/\/+$/, "") === r.replace(/\/+$/, "") : within(cwd, r)));
  const add = async (provider: NativeProvider, path: string, names?: Map<string, string>) => {
    try {
      const st0 = await stat(path);
      const hit = scanned.get(path);
      if (hit && hit.mtime === st0.mtimeMs && hit.size === st0.size) {
        if (hit.session && inRoots(hit.session.cwd))
          found.push({ ...hit.session, title: names?.get(hit.session.sessionId) || hit.session.title });
        return;
      }
      const remember = (session: NativeSession | null) => scanned.set(path, { mtime: st0.mtimeMs, size: st0.size, session });
      // A rollout opens with its session_meta: its cwd rules a file out without reading the rest.
      if (provider === "codex") {
        for await (const r of lines(path)) {
          const cwd = str(obj(r.payload).cwd);
          if (r.type === "session_meta" && cwd && !inRoots(cwd)) return;
          if (r.type === "session_meta" && obj(r.payload).thread_source === "automation") return remember(null);
          break;
        }
      }
      const p = provider === "claude" ? await parseClaude(path) : await parseCodex(path);
      if (p.subagent || p.automation || !p.sessionId || !p.cwd || !p.messages.some((m) => m.role === "user")) return remember(null);
      const st = st0;
      const session: NativeSession = {
        provider,
        sessionId: p.sessionId,
        path,
        cwd: p.cwd,
        title: names?.get(p.sessionId) || p.title || "Untitled session",
        ...(p.model ? { model: p.model } : {}),
        startedAt: p.startedAt ?? st.birthtimeMs,
        updatedAt: Math.max(p.updatedAt ?? 0, st.mtimeMs),
        messageCount: p.messages.filter((m) => m.role !== "system").length,
        ...(p.partial ? { partial: true } : {}),
        ...(p.source ? { source: p.source } : {}),
      };
      remember(session);
      if (inRoots(session.cwd)) found.push(session);
    } catch {
      // unreadable or mid-rotation: skip it
    }
  };
  if (want.has("claude")) for (const f of await claudeFiles(opts.roots, since, env, Boolean(opts.exact))) await add("claude", f);
  if (want.has("codex")) {
    const names = await codexNames(env);
    for (const f of await codexFiles(since, env)) await add("codex", f, names);
  }
  // One entry per session (Codex can leave several rollouts for a thread): the newest file wins.
  const byId = new Map<string, NativeSession>();
  for (const s of found) {
    const k = `${s.provider}:${s.sessionId}`;
    if ((byId.get(k)?.updatedAt ?? -1) < s.updatedAt) byId.set(k, s);
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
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
