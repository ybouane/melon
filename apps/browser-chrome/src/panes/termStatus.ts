import { t } from "@melon/i18n";
/** Pure logic behind the Terminal tool: connection labels, exit summaries, OSC 7 cwd, git HEAD and file links. */
export interface PtyStatusLike {
  state: "connecting" | "reconnecting" | "connected" | "failed";
  attempt: number;
  maxAttempts: number;
  error?: { message: string };
}

/** Maps a Core `pty.status` event to the small non-blocking badge shown over the terminal (null = hide). */
export function statusLabel(s: PtyStatusLike | null): { text: string; tone: "info" | "error" } | null {
  if (!s) return null;
  switch (s.state) {
    case "reconnecting":
      return { text: t("Reconnecting… ({attempt}/{maxAttempts})", { attempt: s.attempt, maxAttempts: s.maxAttempts }), tone: "info" };
    case "failed":
      return { text: t("Connection lost"), tone: "error" };
    default:
      return null; // connecting (first attempt) / connected: nothing to show
  }
}

/** Does this event belong to the terminal with this id / stable sid? */
export function statusMatches(p: { id: string; sid?: string }, termId: string | null, sid?: string): boolean {
  return (termId != null && p.id === termId) || (!!sid && p.sid === sid);
}

/** What the terminal is doing, which picks the footer dot and the card over the output. */
export type TermPhase =
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "exited"; code: number | null }
  | { kind: "disconnected"; message?: string }
  | { kind: "error"; message: string };

/** ssh's own exit status for a dead connection (see remote-pty.ts). */
const SSH_NETWORK_EXIT = 255;

/**
 * Why a session's stream closed. A remote session that ended without its shell saying so (`ssh.disconnect`, a
 * gave-up reconnect, ssh's 255) is a lost connection, not a finished process.
 */
export function closedPhase(o: {
  remote: boolean;
  exitCode: number | null;
  failed: boolean;
  message?: string;
}): TermPhase {
  if (o.remote && (o.failed || o.exitCode === null || o.exitCode === SSH_NETWORK_EXIT))
    return { kind: "disconnected", message: o.message };
  return { kind: "exited", code: o.exitCode };
}

/** One line for the exited card. Codes above 128 mean "killed by signal N". */
export function exitSummary(code: number | null): { text: string; failed: boolean } {
  if (code === null) return { text: t("The session ended"), failed: false };
  if (code === 0) return { text: t("Exit code 0"), failed: false };
  const signal: Record<number, string> = { 129: "hung up", 130: "interrupted", 137: "killed", 143: "terminated" };
  const why = signal[code];
  return { text: why ? t("Exit code {code}, {why}", { code, why }) : t("Exit code {code}", { code }), failed: true };
}

/** The footer's shell-state dot + label. */
export function footerState(
  phase: TermPhase,
  conn: PtyStatusLike | null,
): { label: string; tone: "ok" | "busy" | "off" | "bad" } {
  if (conn?.state === "reconnecting")
    return { label: t("Reconnecting {attempt}/{maxAttempts}", { attempt: conn.attempt, maxAttempts: conn.maxAttempts }), tone: "busy" };
  switch (phase.kind) {
    case "connecting":
      return { label: t("Starting"), tone: "busy" };
    case "exited":
      return { label: phase.code === null ? t("Exited") : t("Exited {code}", { code: phase.code }), tone: "off" };
    case "disconnected":
      return { label: t("Disconnected"), tone: "bad" };
    case "error":
      return { label: t("Failed"), tone: "bad" };
    default:
      return { label: t("Running"), tone: "ok" };
  }
}

/** The path from an OSC 7 payload (`file://host/some%20dir`), or null. */
export function parseOsc7(data: string): string | null {
  const m = /^file:\/\/[^/]*(\/.*)$/.exec(data.trim());
  if (!m) return null;
  // "/C:/…" is the drive's own "C:/…".
  const drive = (p: string): string => p.replace(/^\/(?=[A-Za-z]:)/, "");
  try {
    return drive(decodeURIComponent(m[1]!));
  } catch {
    return drive(m[1]!);
  }
}

/** The branch from `.git/HEAD`; a detached HEAD gives its short hash, anything else null. */
export function parseGitHead(content: string): string | null {
  const head = content.trim();
  const ref = /^ref: refs\/heads\/(.+)$/.exec(head);
  if (ref) return ref[1]!;
  return /^[0-9a-f]{40,64}$/.test(head) ? head.slice(0, 7) : null;
}

// A Windows host writes cwds with `\`.
const trimEnd = (p: string): string => (p.length > 1 ? p.replace(/(?<!:)[\\/]+$/, "") : p);

export function isInside(path: string, root: string): boolean {
  const r = trimEnd(root);
  return path === r || (path.startsWith(r) && (/[\\/]$/.test(r) || /^[\\/]/.test(path.slice(r.length))));
}

/** A shell as the footer and the tab name it: `powershell` for `C:\…\powershell.exe`. */
export function shellLabel(shell: string): string {
  return shell.startsWith("ssh ") ? shell : (shell.split(/[\\/]/).pop() || "").replace(/\.exe$/i, "");
}

/** Windows' console titles a shell with its own program path; that isn't a title anyone chose. */
export function isConsolePathTitle(title: string): boolean {
  return /^(Administrator: )?[A-Za-z]:\\.*\.exe *$/i.test(title);
}

/** The cwd for the footer: `project/sub/dir` inside the Space, the full path elsewhere. */
export function displayCwd(cwd: string, root: string | null): string {
  const c = trimEnd(cwd);
  if (!root || root === "~" || !isInside(c, root)) return c;
  const r = trimEnd(root);
  const base = r.split(/[\\/]/).pop() || r;
  return base + c.slice(r.length);
}

/** The Space-relative directory for the Files tool, or undefined outside the Space or at its root. */
export function spaceRelative(path: string, root: string | null): string | undefined {
  if (!root || !isInside(path, root)) return undefined;
  const r = trimEnd(root);
  const rel = trimEnd(path).slice(/[\\/]$/.test(r) ? r.length : r.length + 1);
  return rel || undefined;
}

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return (path.startsWith("/") ? "/" : "") + out.join("/");
}

/**
 * The path to hand the editor for a link printed in the terminal. Relative links resolve against the shell's cwd,
 * and anything inside the Space becomes Space-relative, which is what the editor expects.
 */
export function resolveLinkPath(link: string, cwd: string | null, root: string | null): string {
  // A Windows host: `C:\…` is absolute, and "\" separates folders too.
  const windows = [link, cwd, root].some((p) => !!p && DRIVE.test(p));
  const forward = (p: string): string => (windows ? p.replace(/\\/g, "/") : p);
  const to = forward(link);
  const absolute = to.startsWith("/") || DRIVE.test(to);
  const abs = normalize(!absolute && cwd ? `${forward(cwd)}/${to}` : to);
  return ((abs.startsWith("/") || DRIVE.test(abs)) && spaceRelative(abs, root ? forward(root) : null)) || abs;
}
const DRIVE = /^[A-Za-z]:[\\/]/;

// file or file:line[:col]. Needs either a slash OR a trailing :line, so plain words and versions (1.2.3) don't match.
// "\" and a drive letter count, for Windows.
const FILE_RE =
  /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|\.{0,2}[\\/])?(?:[\w.-]+[\\/])+[\w.-]+\.[A-Za-z]\w{0,8}(?::\d+(?::\d+)?)?|(?:(?<![A-Za-z])[A-Za-z]:[\\/])?[\w.-]+\.[A-Za-z]\w{0,8}:\d+(?::\d+)?/g;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

export interface FileLink {
  /** 0-based column of the first and just past the last character. */
  start: number;
  end: number;
  path: string;
  line?: number;
}

/** File links on one terminal line, skipping anything inside a URL (the web-links addon owns those) or an email. */
export function findFileLinks(text: string): FileLink[] {
  const urls = [...text.matchAll(URL_RE)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const);
  const links: FileLink[] = [];
  for (const m of text.matchAll(FILE_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (text[start - 1] === "@" || urls.some(([a, b]) => start < b && end > a)) continue;
    const drive = /^[A-Za-z]:/.test(m[0]) ? 2 : 0;
    const [rest = "", line] = m[0].slice(drive).split(":");
    const path = m[0].slice(0, drive) + rest;
    links.push({ start, end, path, line: line ? Number(line) : undefined });
  }
  return links;
}

/** The count in the find bar. */
export function findCountLabel(text: string, r: { resultIndex: number; resultCount: number } | null): string {
  if (!text || !r) return "";
  if (r.resultCount === 0) return t("No results");
  return r.resultIndex < 0 ? `${r.resultCount}+` : `${r.resultIndex + 1} of ${r.resultCount}`;
}
