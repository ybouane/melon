/**
 * Sessions on a plain-SSH host (a Space with no Melon environment there): Claude Code and Codex keep them in the host's
 * home, so one ssh call collects the candidates for the Space's folder into a local mirror that the ordinary scanner
 * reads. Codex rollouts are filtered on the host by the cwd in their first line, so only this folder's travel. Big
 * files come as their first and last MB (enough for the title, the counts and the latest turns).
 */
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sshExec } from "../remote/ssh.js";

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
