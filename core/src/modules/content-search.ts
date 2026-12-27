/**
 * The file explorer's search inside files: ripgrep over one folder, answered while it is still running. A client asks
 * with an `id` and the number of matches it already has, gets the ones found since, and asks again until `done`.
 * On an SSH host without ripgrep, `grep` does the same job (with less of the filtering).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { baseArgs, isSafeSshHost, sshBin } from "../remote/ssh.js";
import { sshEnv } from "../remote/sshAuth.js";
import { wirePath } from "../platform.js";
import { rootArg } from "./remote-fs.js";

const MAX_MATCHES = 2000;
const MAX_PER_FILE = 100;
const MAX_FILE_SIZE = "4M";
const MAX_MS = 60_000;
/** A search nobody asks about any more is stopped and forgotten. */
const IDLE_MS = 20_000;
const MAX_SESSIONS = 8;
/** How much of a long line is sent, and how much of it before the first match. */
const SNIPPET = 240;
const LEAD = 60;
const MAX_TYPE_FILES = 100_000;

export interface ContentQuery {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  word: boolean;
  /** Extensions, names, folders or globs to search in; none = everything. */
  include: string[];
  exclude: string[];
  /** Also search what .gitignore leaves out. */
  ignored: boolean;
}

export interface ContentMatch {
  /** Below the searched folder. */
  path: string;
  line: number;
  /** 1-based, in the whole line. */
  column: number;
  /** The line, or the part of a long one around its first match. */
  text: string;
  /** Where the matches are in `text`: [start, end) pairs. */
  ranges: [number, number][];
}

export interface ContentState {
  matches: ContentMatch[];
  total: number;
  files: number;
  done: boolean;
  truncated: boolean;
  error?: string;
}

/** ".ts" and "*.ts" name a type of file. */
const EXTENSION = /^\*?\.([A-Za-z0-9_+-]+)$/;

/** A typed filter as globs: a glob stays itself, a plain name matches a file or everything in a folder of that name. */
function globsFor(token: string): string[] {
  const t = token.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!t) return [];
  if (EXTENSION.test(t)) return [`*.${EXTENSION.exec(t)![1]}`];
  if (/[*?[{]/.test(t)) return [t];
  return t.includes("/") ? [t, `${t}/**`] : [`**/${t}`, `**/${t}/**`];
}

/** The ripgrep arguments of one search (also sent to an SSH host, quoted). */
export function rgArgs(q: ContentQuery): string[] {
  const args = ["--no-config", "--json", "--hidden", `--max-count=${MAX_PER_FILE}`, `--max-filesize=${MAX_FILE_SIZE}`];
  args.push(q.caseSensitive ? "--case-sensitive" : "--ignore-case");
  if (!q.regex) args.push("--fixed-strings");
  if (q.word) args.push("--word-regexp");
  if (q.ignored) args.push("--no-ignore");
  // Extensions go in as a file type: a `--glob` would also bring back files .gitignore leaves out.
  const types = q.include.filter((t) => EXTENSION.test(t));
  for (const t of types) args.push(`--type-add=melon:*.${EXTENSION.exec(t)![1]}`);
  if (types.length) args.push("--type=melon");
  args.push("--glob-case-insensitive");
  for (const g of q.include.filter((t) => !EXTENSION.test(t)).flatMap(globsFor)) args.push(`--glob=${g}`);
  for (const g of q.exclude.flatMap(globsFor)) args.push(`--glob=!${g}`);
  args.push("--glob=!.git", "--", q.query, ".");
  return args;
}

const quote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** For a host without ripgrep. `grep` knows names only, so folder filters are left to the folder filter itself. */
function grepArgs(q: ContentQuery): string[] {
  const args = ["-rnI", "--exclude-dir=.git", "-m", String(MAX_PER_FILE)];
  if (!q.ignored) args.push("--exclude-dir=node_modules");
  if (!q.caseSensitive) args.push("-i");
  args.push(q.regex ? "-E" : "-F");
  if (q.word) args.push("-w");
  for (const t of q.include) if (!t.includes("/")) args.push(`--include=${EXTENSION.test(t) ? `*.${EXTENSION.exec(t)![1]}` : t}`);
  for (const t of q.exclude) {
    if (t.includes("/")) continue;
    args.push(`--exclude=${EXTENSION.test(t) ? `*.${EXTENSION.exec(t)![1]}` : t}`, `--exclude-dir=${t}`);
  }
  args.push("-e", q.query, ".");
  return args;
}

export function remoteContentCommand(root: string, dir: string, q: ContentQuery): string {
  return (
    `cd ${rootArg(root)} && cd -- ${rootArg(dir || ".")} && ` +
    `if command -v rg >/dev/null 2>&1; then rg ${rgArgs(q).map(quote).join(" ")}; ` +
    `else grep ${grepArgs(q).map(quote).join(" ")} 2>/dev/null; fi`
  );
}

/** Cut a line to what is shown: `spans` are string offsets in `line`. */
function snippetOf(line: string, spans: [number, number][]): { text: string; ranges: [number, number][]; column: number } {
  const first = spans[0]?.[0] ?? 0;
  const indent = line.length - line.trimStart().length;
  const start = first > indent + LEAD ? first - LEAD : Math.min(indent, first);
  const text = line.slice(start, start + SNIPPET);
  const ranges = spans
    .map(([a, b]): [number, number] => [Math.max(0, a - start), Math.min(text.length, b - start)])
    .filter(([a, b]) => b > a);
  return { text, ranges, column: first + 1 };
}

interface RgMatch {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: { start: number; end: number }[];
  };
}

/** One line of output, from `rg --json` or from `grep -rn`; null for anything that isn't a match. */
export function parseMatch(out: string, q: ContentQuery): ContentMatch | null {
  if (out.startsWith("{")) {
    let ev: RgMatch;
    try {
      ev = JSON.parse(out) as RgMatch;
    } catch {
      return null;
    }
    const d = ev.data;
    // (A line or a name that isn't UTF-8 comes as bytes: not shown.)
    if (ev.type !== "match" || !d?.path?.text || d.lines?.text === undefined) return null;
    const line = d.lines.text.replace(/\r?\n$/, "");
    // ripgrep counts in bytes.
    const bytes = Buffer.from(line);
    const at = (n: number): number => (bytes.length === line.length ? n : bytes.subarray(0, n).toString().length);
    const spans = (d.submatches ?? []).slice(0, 20).map((s): [number, number] => [at(s.start), at(s.end)]);
    return { path: strip(d.path.text), line: d.line_number ?? 0, ...snippetOf(line, spans) };
  }
  const m = /^(.*?):(\d+):(.*)$/.exec(out);
  if (!m) return null;
  const line = m[3]!.replace(/\r$/, "");
  const spans: [number, number][] = [];
  try {
    const source = q.regex ? q.query : q.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(source, q.caseSensitive ? "g" : "gi");
    for (let found = re.exec(line); found && spans.length < 20; found = re.exec(line)) {
      if (!found[0]) re.lastIndex++;
      else spans.push([found.index, found.index + found[0].length]);
    }
  } catch {
    /* a pattern grep reads and JavaScript doesn't: the line is shown without marks */
  }
  return { path: strip(m[1]!), line: Number(m[2]), ...snippetOf(line, spans) };
}

const strip = (p: string): string => wirePath(p).replace(/^\.\//, "");

/** Where a search runs: ripgrep in a local folder, or a command on an SSH host. */
export type ContentTarget = { rg: string; cwd: string } | { host: string; root: string; dir: string };

class Session {
  private matches: ContentMatch[] = [];
  private paths = new Set<string>();
  private done = false;
  private truncated = false;
  private error: string | undefined;
  private stopped = false;
  private proc: ChildProcess | null = null;
  private timer: ReturnType<typeof setTimeout>;
  private waiters = new Set<() => void>();
  idle: ReturnType<typeof setTimeout> | null = null;

  constructor(target: ContentTarget, q: ContentQuery) {
    this.timer = setTimeout(() => this.cut(), MAX_MS);
    this.timer.unref?.();
    if ("host" in target) {
      if (!isSafeSshHost(target.host)) throw new Error("invalid ssh host");
      this.run(
        spawn(sshBin(), [...baseArgs({}, target.host), target.host, remoteContentCommand(target.root, target.dir, q)], {
          stdio: ["ignore", "pipe", "pipe"],
          env: sshEnv(target.host),
        }),
        q,
      );
    } else {
      this.run(spawn(target.rg, rgArgs(q), { cwd: target.cwd, stdio: ["ignore", "pipe", "pipe"] }), q);
    }
  }

  private run(p: ChildProcess, q: ContentQuery): void {
    this.proc = p;
    let buf = "";
    let err = "";
    p.stdout!.setEncoding("utf8");
    p.stderr!.setEncoding("utf8");
    p.stderr!.on("data", (d: string) => (err = (err + d).slice(0, 2000)));
    p.stdout!.on("data", (chunk: string) => {
      if (this.stopped) return;
      buf += chunk;
      let from = 0;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n", from)) {
        const match = parseMatch(buf.slice(from, i), q);
        from = i + 1;
        if (!match) continue;
        this.matches.push(match);
        this.paths.add(match.path);
        if (this.matches.length >= MAX_MATCHES) return this.cut();
      }
      buf = buf.slice(from);
    });
    const end = (code: number | null): void => {
      if (this.done) return;
      // 1 = nothing found. Anything else with no result is a failure (a bad regex); with results, some unreadable file.
      if (!this.stopped && code !== 0 && code !== 1 && !this.matches.length) this.error = reason(err) || `search failed (${code})`;
      this.finish();
    };
    p.on("error", (e) => {
      err = e.message;
      end(-1);
    });
    p.on("close", end);
  }

  private finish(): void {
    this.done = true;
    clearTimeout(this.timer);
    for (const w of this.waiters) w();
  }

  /** Stop at a limit: what was found stays. */
  private cut(): void {
    this.truncated = true;
    this.kill();
    this.finish();
  }

  private kill(): void {
    this.stopped = true;
    this.proc?.kill();
  }

  private wait(ms: number): Promise<void> {
    if (this.done) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.waiters.add(finish);
    });
  }

  async state(from: number): Promise<ContentState> {
    // Gives the search a moment to find more, so a client can simply ask again.
    await this.wait(from ? 150 : 80);
    return {
      matches: this.matches.slice(from),
      total: this.matches.length,
      files: this.paths.size,
      done: this.done,
      truncated: this.truncated,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  stop(): void {
    this.kill();
    this.finish();
    if (this.idle) clearTimeout(this.idle);
  }
}

/** What ripgrep says about a bad pattern, without its echo of the pattern. */
function reason(stderr: string): string {
  const lines = stderr.trim().split("\n");
  const error = lines.find((l) => l.startsWith("error:"));
  return (error ?? lines[0] ?? "").replace(/^error:\s*/, "").slice(0, 200);
}

export class ContentSearches {
  private sessions = new Map<string, Session>();

  cancel(key: string): void {
    this.sessions.get(key)?.stop();
    this.sessions.delete(key);
  }

  /** The matches of search `key` from number `from` on, starting it on first use. One `id` is one query. */
  async poll(key: string, target: () => ContentTarget, q: ContentQuery, from: number): Promise<ContentState> {
    let s = this.sessions.get(key);
    if (!s) {
      // A later page of a search that was dropped meanwhile would start again from nothing.
      if (from) return { matches: [], total: from, files: 0, done: true, truncated: true };
      if (this.sessions.size >= MAX_SESSIONS) this.cancel(this.sessions.keys().next().value!);
      s = new Session(target(), q);
      this.sessions.set(key, s);
    }
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => this.cancel(key), IDLE_MS);
    s.idle.unref?.();
    return s.state(from);
  }

  dispose(): void {
    for (const key of [...this.sessions.keys()]) this.cancel(key);
  }
}

/** The extensions of the files under a folder, the commonest first, for picking what to search in. */
export function countTypes(files: string[]): { ext: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const f of files.slice(0, MAX_TYPE_FILES)) {
    const name = f.slice(f.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    if (dot < 1) continue;
    const ext = name.slice(dot + 1).toLowerCase();
    if (ext.length > 12 || !/^[a-z0-9_+-]+$/.test(ext)) continue;
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  return [...counts]
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext))
    .slice(0, 40);
}
