/**
 * Search pane — VS Code-style project search powered by ripgrep in the Core
 * (search.query). Results group by file; clicking a hit opens it in the editor at its line. Toggle
 * regex / case-sensitivity like VS Code. The field keeps focus: arrows move through hits, Return opens.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@melon/client";
import { PANE } from "@melon/layout";
import { Segmented, Spinner } from "@melon/ui";
import type { SearchHit } from "@melon/types";
import { nativeMenu } from "../nativeMenu.js";
import { useApp } from "../store.js";
import { paneParams } from "./util.js";
import { keepInUrl, urlParam } from "../toolUrl.js";
import { errorText, LineIcon, PaneEmpty, PaneError, RowSkeleton, SMALL_PANE_CSS } from "./WebPanes.js";
import { t as tr } from "@melon/i18n";
import { rich } from "../rich.js";

type Scope = "all" | SearchHit["kind"];

/** Must match MAX_HITS in core/src/modules/search.ts: reaching it means the list was cut off. */
const HIT_LIMIT = 500;
const TYPING_DEBOUNCE_MS = 280;
/** A snippet whose first match sits further in than this is clipped, so the match stays visible. */
const SNIPPET_LEAD = 48;

const SCOPE_LABEL: Record<SearchHit["kind"], string> = { code: tr("Code"), note: tr("Notes"), transcript: tr("Transcripts") };

interface Request {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  scope: Scope;
}

const sameRequest = (a: Request, b: Request) =>
  a.query === b.query && a.regex === b.regex && a.caseSensitive === b.caseSensitive && a.scope === b.scope;

/** A highlighter mirroring what ripgrep ran (smart case included). Null when JS can't parse the pattern. */
function matcherFor(r: Request): RegExp | null {
  const source = r.regex ? r.query : r.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Escapes like \S don't count as capitals for ripgrep's smart case.
  const smartInsensitive = !r.caseSensitive && !/[A-Z]/.test(r.regex ? r.query.replace(/\\./g, "") : r.query);
  try {
    return new RegExp(source, smartInsensitive ? "gi" : "g");
  } catch {
    return null;
  }
}

function Snippet(props: { text: string; matcher: RegExp | null }): ReactNode {
  const { text, matcher } = props;
  const parts: ReactNode[] = [];
  let cursor = 0;
  if (matcher) {
    matcher.lastIndex = 0;
    let m: RegExpExecArray | null;
    let clipped = false;
    while ((m = matcher.exec(text))) {
      if (m[0].length === 0) {
        matcher.lastIndex++;
        continue;
      }
      if (!clipped) {
        clipped = true;
        if (m.index > SNIPPET_LEAD) {
          cursor = m.index - SNIPPET_LEAD / 2;
          parts.push("…");
        }
      }
      parts.push(text.slice(cursor, m.index), <mark key={m.index}>{m[0]}</mark>);
      cursor = m.index + m[0].length;
    }
  }
  parts.push(text.slice(cursor));
  return <span className="sr-snippet">{parts}</span>;
}

export function SearchPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { openTab, spaces } = useApp();
  const { spaceId } = paneParams(props);
  // Single-pane tabs only forward known params, so an initial query is also read off the tool URL.
  const initial =
    (props.params as { query?: string } | undefined)?.query ?? new URLSearchParams(window.location.search).get("query");
  const [query, setQuery] = useState(initial ?? "");
  const [regex, setRegex] = useState(() => urlParam("regex") === "1");
  const [caseSensitive, setCaseSensitive] = useState(() => urlParam("case") === "1");
  const [scope, setScope] = useState<Scope>("all");
  const [result, setResult] = useState<(Request & { hits: SearchHit[] }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<SearchHit | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const latest = useRef(0);

  const request: Request = { query, regex, caseSensitive, scope };
  // The search stays in the tab's URL (a restart searches it again).
  useEffect(() => {
    const t = setTimeout(() => keepInUrl({ query: query.trim() ? query : null, regex: regex ? 1 : null, case: caseSensitive ? 1 : null }), 300);
    return () => clearTimeout(t);
  }, [query, regex, caseSensitive]);

  const run = useCallback(
    async (r: Request) => {
      if (!spaceId || !r.query.trim()) return;
      const id = ++latest.current;
      setBusy(true);
      setError(null);
      try {
        const hits = await client.call("search.query", {
          spaceId,
          query: r.query,
          regex: r.regex,
          caseSensitive: r.caseSensitive,
          kinds: r.scope === "all" ? undefined : [r.scope],
        });
        if (id !== latest.current) return; // a newer search has started
        setResult({ ...r, hits });
        setCollapsed(new Set());
        setSelected(hits[0] ?? null);
      } catch (e) {
        if (id === latest.current) setError(errorText(e));
      } finally {
        if (id === latest.current) setBusy(false);
      }
    },
    [client, spaceId],
  );

  // Search as you type, debounced; a single character is left for Return, it would match nearly every line.
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      latest.current++;
      setResult(null);
      setSelected(null);
      setBusy(false);
      setError(null);
      return;
    }
    if (q.length < 2) return;
    const t = window.setTimeout(() => void run({ query, regex, caseSensitive, scope }), TYPING_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [query, regex, caseSensitive, scope, run]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.key === "f") {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const open = (h: SearchHit) => {
    if (h.kind === "note") {
      // Note hits are relative to their vault, which the editor can't resolve: the Notes tool can.
      openTab({ id: `note:${h.path}`, component: PANE.notes, title: tr("Notes"), params: { spaceId, path: h.path } });
    } else if (h.kind === "transcript") {
      // Transcripts live in the Space store, outside its folder; the Agents tool is their home.
      openTab({ id: `tool:${PANE.agents}`, component: PANE.agents, title: tr("Agents"), params: { spaceId } });
    } else {
      openTab({
        id: `file:${h.path}`,
        component: PANE.editor,
        title: h.path.split("/").pop() ?? h.path,
        params: { spaceId, path: h.path, line: h.line },
      });
    }
  };

  // group hits by file
  const hits = result?.hits ?? [];
  const groups = useMemo(() => {
    const byFile = new Map<string, { key: string; kind: SearchHit["kind"]; path: string; hits: SearchHit[] }>();
    for (const h of hits) {
      const key = `${h.kind}:${h.path}`;
      const group = byFile.get(key);
      if (group) group.hits.push(h);
      else byFile.set(key, { key, kind: h.kind, path: h.path, hits: [h] });
    }
    return [...byFile.values()];
  }, [hits]);
  const matcher = useMemo(() => (result ? matcherFor(result) : null), [result]);
  const flat = useMemo(() => groups.flatMap((g) => (collapsed.has(g.key) ? [] : g.hits)), [groups, collapsed]);

  useEffect(() => {
    list.current?.querySelector(".sr-hit.is-on")?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const move = (delta: number) => {
    if (flat.length === 0) return;
    const i = selected ? flat.indexOf(selected) : -1;
    setSelected(flat[Math.min(flat.length - 1, Math.max(0, i + delta))] ?? null);
  };

  // Keep focus in the field, so the arrow keys keep working after any click around it.
  const keepFieldFocus = (e: React.MouseEvent) => {
    if (e.target !== input.current) e.preventDefault();
  };

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (result && sameRequest(result, request) && selected) open(selected);
      else void run(request);
    } else if (e.key === "Escape") {
      setQuery("");
    }
  };

  const toggleGroup = (key: string) =>
    setCollapsed((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const onHitMenu = async (e: React.MouseEvent, h: SearchHit) => {
    e.preventDefault();
    setSelected(h);
    const picked = await nativeMenu(
      [
        { id: "open", label: h.kind === "code" ? tr("Open at line {line}", { line: h.line }) : tr("Open") },
        { type: "separator" },
        { id: "path", label: tr("Copy path") },
        { id: "line", label: tr("Copy line") },
      ],
      e.clientX,
      e.clientY,
    );
    if (picked === "open") open(h);
    else if (picked === "path") void navigator.clipboard.writeText(h.path).catch(() => {});
    else if (picked === "line") void navigator.clipboard.writeText(h.snippet).catch(() => {});
  };

  if (!spaceId)
    return (
      <div className="pane">
        <style>{SMALL_PANE_CSS}</style>
        <PaneEmpty icon="search" title={tr("Open a Space to search")} />
      </div>
    );

  const space = spaces.find((s) => s.id === spaceId);
  // ripgrep runs next to the Core, so it can only reach a local folder.
  const noLocalFiles = !!space && (!space.folder || !!space.folder.ssh) && space.noteFolders.length === 0;
  const scopeHint = noLocalFiles ? tr("This Space has no local folder, so only agent transcripts can be searched.") : null;

  const fileCount = groups.length;
  const count = result
    ? `${hits.length >= HIT_LIMIT ? tr("First {HIT_LIMIT}", { HIT_LIMIT }) : hits.length} ${hits.length === 1 ? "result" : "results"} in ${fileCount} ${fileCount === 1 ? "file" : "files"}`
    : null;

  return (
    <div className="pane">
      <style>{SMALL_PANE_CSS + CSS}</style>
      <div className="sr-hero">
        <div className="sr-box" onMouseDown={keepFieldFocus}>
          <span className="sr-boxicon">{busy ? <Spinner /> : <LineIcon name="search" />}</span>
          <input
            ref={input}
            className="sr-input"
            autoFocus
            value={query}
            spellCheck={false}
            aria-label={tr("Search in project")}
            placeholder={tr("Search in project")}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKey}
          />
          {query && (
            <button
              className="sr-tog"
              title={tr("Clear (Esc)")}
              aria-label={tr("Clear")}
              onClick={() => {
                setQuery("");
                input.current?.focus();
              }}
            >
              <LineIcon name="close" size={14} />
            </button>
          )}
          <button
            className={`sr-tog${caseSensitive ? " is-on" : ""}`}
            title={tr("Match case")}
            aria-pressed={caseSensitive}
            onClick={() => setCaseSensitive((v) => !v)}
          >{tr("Aa")}</button>
          <button
            className={`sr-tog${regex ? " is-on" : ""}`}
            title={tr("Regex")}
            aria-pressed={regex}
            onClick={() => setRegex((v) => !v)}
          >
            .*
          </button>
          <button
            className="mln-btn mln-btn--primary sr-go"
            disabled={busy || !query.trim()}
            onClick={() => void run(request)}
          >{tr("Search")}</button>
        </div>
      </div>
      <div className="mln-bar" onMouseDown={keepFieldFocus}>
        <Segmented<Scope>
          value={scope}
          onChange={setScope}
          options={[
            { value: "all", label: tr("All") },
            { value: "code", label: SCOPE_LABEL.code },
            { value: "note", label: SCOPE_LABEL.note },
            { value: "transcript", label: SCOPE_LABEL.transcript },
          ]}
        />
        <span className="mln-bar__spacer" />
        {count && hits.length > 0 && <span className="sr-count">{count}</span>}
      </div>
      {error ? (
        <PaneError title={tr("Search failed")} message={error} onRetry={() => void run(request)} />
      ) : !result ? (
        busy ? (
          <RowSkeleton rows={7} />
        ) : (
          <PaneEmpty
            icon="search"
            title={tr("Search this Space")}
            hint={
              scopeHint ?? (
                <>{rich("Results appear as you type. Arrow keys move through them and {key} opens one at its line.", { key: <span className="mln-kbd">{tr("Return")}</span> })}</>
              )
            }
          />
        )
      ) : hits.length === 0 ? (
        <PaneEmpty
          icon="search"
          title={tr("No results for \"{query}\"", { query: result.query })}
          hint={
            result.regex && !matcher ? tr("This pattern may not be valid. Check the regular expression, or turn regex off.") : (scopeHint ?? tr("Files ignored by .gitignore aren't searched. Try different words or a wider scope."))
          }
          action={
            result.scope !== "all" ? (
              <button className="mln-btn" onClick={() => setScope("all")}>{tr("Search everything")}</button>
            ) : result.regex || result.caseSensitive ? (
              <button
                className="mln-btn"
                onClick={() => {
                  setRegex(false);
                  setCaseSensitive(false);
                }}
              >{tr("Turn off regex and match case")}</button>
            ) : undefined
          }
        />
      ) : (
        <div ref={list} className={`pane-body sr-list${busy ? " is-stale" : ""}`} onMouseDown={keepFieldFocus}>
          {groups.map((g) => {
            const slash = g.path.lastIndexOf("/");
            const isCollapsed = collapsed.has(g.key);
            return (
              <section key={g.key}>
                <button
                  className={`mln-listrow sr-file${isCollapsed ? "" : " is-open"}`}
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleGroup(g.key)}
                >
                  <LineIcon name="chevron" size={14} className="sr-chev" />
                  <LineIcon name={g.kind === "note" ? "note" : "file"} size={14} className="sr-fileicon" />
                  <span className="sr-name">{g.path.slice(slash + 1)}</span>
                  {slash > 0 && (
                    <span className="sr-dir" title={g.path}>
                      {g.path.slice(0, slash)}
                    </span>
                  )}
                  <span className="mln-bar__spacer" />
                  {g.kind !== "code" && <span className="mln-chip sr-chip">{SCOPE_LABEL[g.kind]}</span>}
                  <span className="sr-n">{g.hits.length}</span>
                </button>
                {!isCollapsed &&
                  g.hits.map((h) => (
                    <button
                      key={`${h.line}:${h.snippet}`}
                      tabIndex={-1}
                      className={`mln-listrow sr-hit${selected === h ? " is-on" : ""}`}
                      title={h.kind === "transcript" ? tr("Open the Agents tool") : `${g.path}:${h.line}`}
                      onClick={() => {
                        setSelected(h);
                        open(h);
                      }}
                      onContextMenu={(e) => void onHitMenu(e, h)}
                    >
                      <span className="sr-line">{h.line}</span>
                      <Snippet text={h.snippet} matcher={matcher} />
                    </button>
                  ))}
              </section>
            );
          })}
          {hits.length >= HIT_LIMIT && (
            <div className="sr-limit">{tr("Showing the first {HIT_LIMIT} results. Refine the search to see the rest.", { HIT_LIMIT })}</div>
          )}
        </div>
      )}
    </div>
  );
}

const CSS = `
.sr-hero{flex:none;padding:10px 10px 0}
.sr-box{display:flex;align-items:center;gap:2px;height:44px;padding-block: 0 0; padding-inline: 12px 6px;border:1px solid var(--border);border-radius:var(--radius-lg);background:var(--bg-sunken);transition:border-color .14s var(--ease),box-shadow .14s var(--ease)}
.sr-box:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.sr-boxicon{display:grid;flex:none;place-items:center;width:18px;margin-inline-end:8px;color:var(--text-muted)}
.sr-box:focus-within .sr-boxicon{color:var(--accent-text)}
.sr-input{flex:1;min-width:0;height:100%;padding:0;border:0;background:transparent;color:var(--text);font:15px/1 var(--font-ui)}
.sr-input:focus{outline:none}
.sr-input::placeholder{color:var(--text-faint)}
.sr-tog{display:grid;flex:none;place-items:center;min-width:28px;height:28px;padding:0 4px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:600 12px/1 var(--font-mono);transition:background .14s var(--ease),color .14s var(--ease)}
.sr-tog:hover{background:var(--bg-hover);color:var(--text)}
.sr-tog:active{background:var(--bg-active)}
.sr-tog:focus-visible{outline:none;box-shadow:var(--ring)}
.sr-tog.is-on{background:var(--accent-soft);color:var(--accent-text)}
.sr-go{height:30px;margin-inline-start:4px;padding:0 11px;border-radius:8px}
.sr-count{color:var(--text-muted);font-size:12px;white-space:nowrap}
.sr-list{padding:0 6px 8px;transition:opacity .14s var(--ease)}
.sr-list.is-stale{opacity:.55}
.sr-file{position:sticky;top:0;z-index:1;gap:6px;margin-top:4px;background:var(--bg);color:var(--text);font-size:12px;cursor:pointer}
.sr-file:hover{background:var(--bg-hover)}
.sr-chev{color:var(--text-faint);transition:transform .14s var(--ease)}
.sr-file.is-open .sr-chev{transform:rotate(90deg)}
.sr-fileicon{color:var(--text-muted)}
.sr-name{flex:none;max-width:60%;overflow:hidden;font-weight:600;white-space:nowrap;text-overflow:ellipsis}
.sr-dir{min-width:0;overflow:hidden;color:var(--text-faint);white-space:nowrap;text-overflow:ellipsis}
.sr-chip{flex:none;height:18px;font-size:11px}
.sr-n{flex:none;min-width:18px;color:var(--text-faint);font-variant-numeric:tabular-nums;text-align: end}
.sr-hit{gap:10px;min-height:26px;scroll-margin-top:32px;cursor:pointer}
.sr-line{flex:none;width:40px;color:var(--text-faint);font:12px/1 var(--font-mono);text-align: end}
.sr-snippet{flex:1;min-width:0;overflow:hidden;font:12px/1.5 var(--font-mono);white-space:nowrap;text-overflow:ellipsis}
.sr-snippet mark{padding:1px 0;border-radius:3px;background:color-mix(in srgb,var(--accent) 32%,transparent);color:var(--text)}
.sr-limit{padding:12px 8px 4px;color:var(--text-faint);font-size:12px;text-align:center}
`;
