/**
 * Sessions on a plain-SSH host (a Space with no Melon environment there): Claude Code and Codex keep them in the host's
 * home, so one ssh call collects the candidates for the Space's folder into a local mirror that the ordinary scanner
 * reads. Codex rollouts are filtered on the host by the cwd in their first line, so only this folder's travel. Big
 * files come as their first and last MB (enough for the title, the counts and the latest turns).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { baseArgs, isSafeSshHost, sshBin, sshExec } from "../remote/ssh.js";
import { sshEnv } from "../remote/sshAuth.js";

const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
const MARK = "@@MELON-NATIVE ";

export interface RemoteMirror {
  /** The Space folder as the host spells it (a leading ~ expanded). */
  root: string;
  /** The host's home folder (to write its paths as "~/…"), when it said. */
  home?: string;
  env: { CLAUDE_CONFIG_DIR: string; CODEX_HOME: string };
}

/** `all`: every folder's sessions (the agent tool's "All folders"), newest first and capped, each as its first and last
 *  128 KB — enough for who, where, when and a title. */
function script(root: string, exact: boolean, all = false): string {
  const [big, part] = all ? [262144, 131072] : [2000000, 1000000];
  return [
    `R=${q(root)}`,
    `case "$R" in "~") R="$HOME";; "~/"*) R="$HOME/\${R#\\~/}";; esac`,
    `R="\${R%/}"`,
    `C="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"; X="\${CODEX_HOME:-$HOME/.codex}"`,
    `S=$(printf %s "$R" | sed 's/[^a-zA-Z0-9]/-/g')`,
    `emit() { n=$(wc -c < "$2" | tr -d ' '); printf '\\n${MARK}%s %s\\n' "$1" "$2"; if [ "$n" -gt ${big} ]; then head -c ${part} "$2"; printf '\\n'; tail -c ${part} "$2"; else cat "$2"; fi; }`,
    `printf '${MARK}root %s\\n' "$R"`,
    `printf '\\n${MARK}home %s\\n' "$HOME"`,
    all
      ? `for f in $(ls -t "$C"/*/*.jsonl 2>/dev/null | head -300); do emit claude "$f"; done`
      : exact
        ? `for f in $(ls -t "$C/$S"/*.jsonl 2>/dev/null | head -80); do emit claude "$f"; done`
        : `for f in $(find "$C" -maxdepth 2 -path "$C/$S*" -name '*.jsonl' -mtime -30 2>/dev/null | head -200); do emit claude "$f"; done`,
    all
      ? `n=0; for f in $(find "$X/sessions" -name 'rollout-*.jsonl' 2>/dev/null | sort -r); do`
      : `n=0; for f in $(find "$X/sessions" -name 'rollout-*.jsonl' -mtime -30 2>/dev/null | sort -r); do`,
    `  l=$(head -n 1 "$f"); case "$l" in *'"thread_source":"automation"'*) continue;; esac`,
    all
      ? `  :`
      : exact
        ? `  case "$l" in *"\\"cwd\\":\\"$R\\""*) ;; *) continue;; esac`
        : `  case "$l" in *"\\"cwd\\":\\"$R\\""*|*"\\"cwd\\":\\"$R/"*) ;; *) continue;; esac`,
    `  emit codex "$f"; n=$((n+1)); [ $n -ge ${all ? 300 : 120} ] && break`,
    `done`,
    `[ -f "$X/session_index.jsonl" ] && { printf '\\n${MARK}index %s\\n' "$X/session_index.jsonl"; tail -c 400000 "$X/session_index.jsonl"; }`,
    `true`,
  ].join("\n");
}

/** Copy the host's candidate session files for `root` (`all`: for every folder) into `<home>/native-mirror/<host+root>`. */
export async function mirrorRemoteSessions(home: string, host: string, root: string, exact: boolean, all = false): Promise<RemoteMirror> {
  const r = await sshExec(host, `sh -c ${q(script(root, exact, all))}`, { timeoutMs: 45_000 });
  if (r.code !== 0 && !r.stdout.includes(MARK)) throw new Error(r.stderr.trim() || `couldn't list the sessions on ${host}`);
  const base = join(home, "native-mirror", createHash("sha1").update(`${host}\0${root}${all ? "\0all" : ""}`).digest("hex").slice(0, 16));
  await rm(base, { recursive: true, force: true });
  const claude = join(base, "claude");
  const codex = join(base, "codex");
  await mkdir(join(claude, "projects"), { recursive: true });
  await mkdir(join(codex, "sessions"), { recursive: true });
  let hostRoot = root;
  let hostHome: string | undefined;
  for (const chunk of r.stdout.split(`\n${MARK}`)) {
    const text = chunk.startsWith(MARK) ? chunk.slice(MARK.length) : chunk;
    const nl = text.indexOf("\n");
    const head = nl < 0 ? text : text.slice(0, nl);
    const body = nl < 0 ? "" : text.slice(nl + 1);
    const sp = head.indexOf(" ");
    const kind = head.slice(0, sp);
    const path = head.slice(sp + 1).trim();
    if (kind === "root") {
      hostRoot = path || root;
      continue;
    }
    if (kind === "home") {
      hostHome = path || undefined;
      continue;
    }
    let dest: string | null = null;
    if (kind === "claude") {
      const parts = path.split("/");
      const dir = parts[parts.length - 2] ?? "";
      const file = parts[parts.length - 1] ?? "";
      // Names from the host's listing only ever become one folder + one file inside the mirror.
      if (/^[^/]+$/.test(dir) && dir !== "." && dir !== ".." && /^[^/]+\.jsonl$/.test(file) && !file.startsWith("."))
        dest = join(claude, "projects", dir, file);
    } else if (kind === "codex") {
      const m = /\/sessions\/(.+)$/.exec(path);
      if (m && !m[1]!.includes("..")) dest = join(codex, "sessions", m[1]!);
    } else if (kind === "index") dest = join(codex, "session_index.jsonl");
    if (!dest) continue;
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, body);
  }
  return { root: hostRoot, ...(hostHome ? { home: hostHome } : {}), env: { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex } };
}

// ── One thread's native file, mirrored by byte range (plain-SSH tail, docs/AGENT-SESSIONS.md §15) ─────────────────

/** Bytes fetched per ssh call; the 4 KB before the mirror's end come back too, to prove it is still a prefix. */
const RANGE_CHUNK = 32 * 1024 * 1024;
const OVERLAP = 4096;

/** The script that finds a session's file on the host and prints `path\nsize\n` then bytes [start, start+len). */
function rangeScript(provider: string, nativeId: string, cwd: string, start: number, len: number): string {
  const find =
    provider === "claude"
      ? [
          `C="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"`,
          `S=$(printf %s "$CWD" | sed 's/[^a-zA-Z0-9]/-/g')`,
          `F="$C/$S/$ID.jsonl"`,
          `[ -f "$F" ] || F=$(ls "$C"/*/"$ID.jsonl" 2>/dev/null | head -n 1)`,
        ]
      : [`F=$(find "\${CODEX_HOME:-$HOME/.codex}/sessions" -name "rollout-*$ID.jsonl*" 2>/dev/null | sort | tail -n 1)`];
  return [
    `ID=${q(nativeId)}`,
    `CWD=${q(cwd)}`,
    `case "$CWD" in "~") CWD="$HOME";; "~/"*) CWD="$HOME/\${CWD#\\~/}";; esac`,
    `CWD="\${CWD%/}"`,
    ...find,
    `if [ -z "$F" ] || [ ! -f "$F" ]; then printf 'MISSING\\n'; exit 0; fi`,
    `case "$F" in`,
    `  *.zst) N=$(zstd -dc -- "$F" | wc -c); printf '%s\\n%s\\n' "$F" $N; zstd -dc -- "$F" | tail -c +${start + 1} | head -c ${len};;`,
    `  *) N=$(wc -c < "$F"); printf '%s\\n%s\\n' "$F" $N; tail -c +${start + 1} -- "$F" | head -c ${len};;`,
    `esac`,
  ].join("\n");
}

interface RangeReply {
  missing?: boolean;
  path?: string;
  size: number;
  bytes: Buffer;
}

function fetchRange(host: string, script: string, timeoutMs = 120_000): Promise<RangeReply> {
  return new Promise((resolve, reject) => {
    if (!isSafeSshHost(host)) return reject(new Error("invalid ssh host"));
    const p = spawn(sshBin(), [...baseArgs({}, host), host, `sh -c ${q(script)}`], { stdio: ["ignore", "pipe", "pipe"], env: sshEnv(host) });
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => chunks.push(d));
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      const all = Buffer.concat(chunks);
      if (all.subarray(0, 8).toString() === "MISSING\n") return resolve({ missing: true, size: 0, bytes: Buffer.alloc(0) });
      const a = all.indexOf(10);
      const b = a < 0 ? -1 : all.indexOf(10, a + 1);
      if (b < 0) return reject(new Error(err.trim() || `ssh exited with ${code}`));
      resolve({ path: all.subarray(0, a).toString(), size: Number(all.subarray(a + 1, b).toString().trim()) || 0, bytes: all.subarray(b + 1) });
    });
  });
}

function lastBytes(path: string, size: number, n: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/**
 * Bring `<home>/native-mirror/threads/<thread>.jsonl` up to date with the host's file (decompressed when it's a
 * `.zst`): only the bytes after the mirror's end travel, plus 4 KB of overlap that must match (else the host's file
 * was rewritten and the mirror starts over). Returns the mirror's path, or null when the host has no such session.
 * The host's files are only read.
 */
export async function syncRemoteNative(home: string, host: string, o: { threadId: string; provider: string; nativeId: string; cwd: string }): Promise<string | null> {
  const dir = join(home, "native-mirror", "threads");
  mkdirSync(dir, { recursive: true });
  const mirror = join(dir, `${o.threadId.replace(/[^\w-]/g, "_")}.jsonl`);
  let have = 0;
  try {
    have = statSync(mirror).size;
  } catch {
    writeFileSync(mirror, "");
  }
  for (let round = 0; round < 128; round++) {
    const start = Math.max(0, have - OVERLAP);
    const overlap = have - start;
    const r = await fetchRange(host, rangeScript(o.provider, o.nativeId, o.cwd, start, RANGE_CHUNK + overlap));
    if (r.missing) return have > 0 ? mirror : null;
    if (r.size < have || (overlap && (r.bytes.length < overlap || !r.bytes.subarray(0, overlap).equals(lastBytes(mirror, have, overlap))))) {
      // Rewritten on the host: start over (the reconciler sees the rewrite and reads it all again).
      truncateSync(mirror, 0);
      have = 0;
      continue;
    }
    const fresh = r.bytes.subarray(overlap);
    if (fresh.length) appendFileSync(mirror, fresh);
    have += fresh.length;
    if (have >= r.size || !fresh.length) return mirror;
  }
  return mirror;
}
