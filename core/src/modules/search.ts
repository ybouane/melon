/**
 * Search module — implemented like VS Code: powered by **ripgrep**. VS Code
 * bundles `@vscode/ripgrep` and shells out to `rg` for both content search (the Search view) and
 * file search (Quick Open); it relies on ripgrep + .gitignore rather than maintaining its own
 * text index. We do the same:
 *   • search.query  → `rg --json`   (content; .gitignore-respecting, smart-case)
 *   • search.files  → `rg --files`  (+ fuzzy match — Quick Open / ⌘O)
 * So `search.reindex` is a no-op: ripgrep needs no index (the FTS5 idea is dropped in favor of
 * VS Code's proven approach).
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { rgPath } from "./rg.js";
import { wirePath } from "../platform.js";
import { remoteFiles } from "./remote-fs.js";
import type { SearchHit, Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { logDebug } from "../log.js";

const MAX_HITS = 500;

interface RgEvent {
  type: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
  };
}

function stripDot(p: string): string {
  return wirePath(p).replace(/^\.\//, "");
}

/** Stream `rg --json` over `cwd`, pushing matches as SearchHit until MAX_HITS. */
function rgContent(
  rg: string,
  query: string,
  cwd: string,
  kind: SearchHit["kind"],
  opts: { regex: boolean; caseSensitive: boolean },
  hits: SearchHit[],
): Promise<void> {
  return new Promise((resolve) => {
    const args = ["--json", "--max-columns=400", "--max-count=200"];
    args.push(opts.caseSensitive ? "--case-sensitive" : "--smart-case");
    if (!opts.regex) args.push("--fixed-strings");
    args.push("--", query, ".");
    const proc = spawn(rg, args, { cwd });
    let buf = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        proc.kill();
      } catch (e) {
        logDebug("search", "rg already exited", e);
      }
      resolve();
    };
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev: RgEvent;
        try {
          ev = JSON.parse(line) as RgEvent;
        } catch {
          continue;
        }
        if (ev.type === "match" && ev.data) {
          hits.push({
            kind,
            path: stripDot(ev.data.path?.text ?? ""),
            line: ev.data.line_number ?? 0,
            snippet: (ev.data.lines?.text ?? "").replace(/\n$/, "").trim().slice(0, 240),
            score: 1,
          });
          if (hits.length >= MAX_HITS) return finish();
        }
      }
    });
    proc.on("close", finish);
    proc.on("error", finish);
  });
}

/** `rg --files` over `cwd` (respects .gitignore), returning relative paths. */
function rgFiles(rg: string, cwd: string): Promise<string[]> {
  return new Promise((resolve) => {
    const proc = spawn(rg, ["--files"], { cwd });
    const files: string[] = [];
    let buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (l) files.push(wirePath(l));
      }
    });
    proc.on("close", () => {
      if (buf.trim()) files.push(wirePath(buf.trim()));
      resolve(files);
    });
    proc.on("error", () => resolve(files));
  });
}

/** Subsequence fuzzy score (Quick Open feel): -1 if not a subsequence; higher = better. */
function fuzzyScore(text: string, q: string): number {
  let ti = 0;
  let score = 0;
  let prev = -1;
  for (const ch of q) {
    const idx = text.indexOf(ch, ti);
    if (idx < 0) return -1;
    score += idx === prev + 1 ? 3 : 1; // reward contiguous runs
    prev = idx;
    ti = idx + 1;
  }
  // Prefer matches in the basename and shorter paths.
  const slash = text.lastIndexOf("/");
  if (prev > slash) score += 5;
  return score - text.length * 0.01;
}

function fuzzyFilter(files: string[], query: string, limit: number): string[] {
  if (!query.trim()) return files.slice(0, limit);
  const q = query.toLowerCase();
  const scored: { f: string; s: number }[] = [];
  for (const f of files) {
    const s = fuzzyScore(f.toLowerCase(), q);
    if (s >= 0) scored.push({ f, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.f);
}

export const searchModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  async function query(
    space: Space,
    q: string,
    kinds: SearchHit["kind"][] | undefined,
    opts: { regex: boolean; caseSensitive: boolean },
  ): Promise<SearchHit[]> {
    const want = (k: SearchHit["kind"]) => !kinds || kinds.includes(k);
    const hits: SearchHit[] = [];
    if (!q.trim()) return hits;
    if (want("code") && space.folder) await rgContent(rgPath(ctx.config.home), q, space.folder.path, "code", opts, hits);
    if (want("note")) for (const folder of space.noteFolders) await rgContent(rgPath(ctx.config.home), q, folder, "note", opts, hits);
    if (want("transcript"))
      await rgContent(rgPath(ctx.config.home), q, join(ctx.config.spacesDir, space.id, "agents"), "transcript", opts, hits);
    return hits;
  }

  return {
    name: "search",
    handlers: {
      "search.query": async ({ spaceId, query: q, kinds, regex, caseSensitive }) =>
        query(await ctx.requireSpace(spaceId), q, kinds, { regex: !!regex, caseSensitive: !!caseSensitive }),
      "search.files": async ({ spaceId, query: q, limit }) => {
        const space = await ctx.requireSpace(spaceId);
        if (!space.folder?.path && !space.folder?.ssh) return [];
        // Remote spaces: list files over ssh (rg/find on the host); local: ripgrep.
        const files = space.folder?.ssh
          ? await remoteFiles(space.folder.ssh, space.folder.path ?? "~")
          : await rgFiles(rgPath(ctx.config.home), space.folder!.path);
        return fuzzyFilter(files, q, limit ?? 50);
      },
      // ripgrep needs no index — there is nothing to (re)build (VS Code parity).
      "search.reindex": async ({ spaceId }) => {
        await ctx.requireSpace(spaceId);
      },
    },
  };
};
