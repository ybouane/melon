/**
 * Files ▸ search inside files: a filter row (case, whole word, regex, file types, folders to search or leave out) over
 * the matching lines grouped by file, which fill in while the Core is still searching (`search.grep`).
 * The query is the search box of Files; ↑ ↓ and ↵ typed there move through the lines here.
 */
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useClient } from "@melon/client";
import type { RpcResult } from "@melon/rpc-protocol";
import type { SpaceId } from "@melon/types";
import { nativeMenu } from "../nativeMenu.js";
import type { OpenModifiers } from "../toolUrl.js";
import { FileTypeIcon, Ico } from "./filesIcons.js";
import { errorText } from "./filesModel.js";
import { Popover } from "./filesUi.js";
import { locale, t as tr, tn } from "@melon/i18n";

type Match = RpcResult<"search.grep">["matches"][number];
type Group = { path: string; matches: Match[] };

export interface ContentOptions {
  caseSensitive: boolean;
  word: boolean;
  regex: boolean;
  ignored: boolean;
  types: string[];
  include: string;
  exclude: string;
}

const NO_OPTIONS: ContentOptions = { caseSensitive: false, word: false, regex: false, ignored: false, types: [], include: "", exclude: "" };
/** Kept for the tab, so coming Back from the Editor finds the search as it was. */
const OPTIONS_KEY = "files.contentSearch";
const TYPING_MS = 220;

function loadOptions(): ContentOptions {
  try {
    return { ...NO_OPTIONS, ...(JSON.parse(sessionStorage.getItem(OPTIONS_KEY) ?? "{}") as Partial<ContentOptions>) };
  } catch {
    return NO_OPTIONS;
  }
}

/** "src, *.json" → ["src", "*.json"]. A `{a,b}` glob keeps its commas. */
export function splitFilter(text: string): string[] {
  return (text.match(/(?:\{[^}]*\}|[^,])+/g) ?? []).map((t) => t.trim()).filter(Boolean);
}

export function searchParams(o: ContentOptions): { include: string[]; exclude: string[] } {
  return { include: [...o.types.map((t) => `.${t}`), ...splitFilter(o.include)], exclude: splitFilter(o.exclude) };
}

/** Matches added to their files, in the order found. A file that got none keeps its object, so its rows don't redraw. */
export function grouped(groups: Group[], more: Match[]): Group[] {
  if (!more.length) return groups;
  const next = [...groups];
  const at = new Map(next.map((g, i) => [g.path, i]));
  const fresh = new Set<number>();
  for (const m of more) {
    let i = at.get(m.path);
    if (i === undefined) {
      i = next.push({ path: m.path, matches: [] }) - 1;
      at.set(m.path, i);
      fresh.add(i);
    } else if (!fresh.has(i)) {
      next[i] = { path: m.path, matches: [...next[i]!.matches] };
      fresh.add(i);
    }
    next[i]!.matches.push(m);
  }
  return next;
}

const keyOf = (m: Match): string => `${m.path}:${m.line}`;

function Marked({ match }: { match: Match }): ReactNode {
  const out: ReactNode[] = [];
  let at = 0;
  for (const [from, to] of match.ranges) {
    if (from < at) continue;
    out.push(match.text.slice(at, from), <mark key={from}>{match.text.slice(from, to)}</mark>);
    at = to;
  }
  out.push(match.text.slice(at));
  return (
    <span className="fx-hit__text">
      {match.column > 1 && match.ranges[0] && match.ranges[0][0] === 0 ? "…" : null}
      {out}
    </span>
  );
}

const FileGroup = memo(function FileGroup(props: {
  group: Group;
  closed: boolean;
  selected: string | null;
  onToggle: (path: string) => void;
  onOpen: (m: Match, ev?: OpenModifiers) => void;
  onMenu: (m: Match, x: number, y: number) => void;
}): ReactNode {
  const { group, closed } = props;
  const slash = group.path.lastIndexOf("/");
  const name = group.path.slice(slash + 1);
  return (
    <section className="fx-hits">
      <button className={`fx-hitfile ${closed ? "" : "is-open"}`} aria-expanded={!closed} onClick={() => props.onToggle(group.path)} title={group.path}>
        <Ico name="chevron" size={12} />
        <FileTypeIcon entry={{ name, kind: "file" }} />
        <span className="fx-hitfile__name">{name}</span>
        {slash > 0 && <span className="fx-hitfile__dir">{group.path.slice(0, slash)}</span>}
        <span className="fx-hitfile__n">{group.matches.length}</span>
      </button>
      {!closed &&
        group.matches.map((m) => (
          <button
            key={m.line}
            tabIndex={-1}
            data-hit={keyOf(m)}
            className={`fx-hit ${props.selected === keyOf(m) ? "is-on" : ""}`}
            onClick={(ev) => props.onOpen(m, ev)}
            onAuxClick={(ev) => ev.button === 1 && props.onOpen(m, ev)}
            onContextMenu={(ev) => {
              ev.preventDefault();
              props.onMenu(m, ev.clientX, ev.clientY);
            }}
          >
            <span className="fx-hit__line">{m.line}</span>
            <Marked match={m} />
          </button>
        ))}
    </section>
  );
});

export interface ContentSearchHandle {
  /** A key typed in the search box; true when it was used. */
  key: (ev: React.KeyboardEvent) => boolean;
}

export const ContentSearch = forwardRef<
  ContentSearchHandle,
  { spaceId: SpaceId; dir: string; folderName: string; query: string; onOpen: (path: string, line: number, ev?: OpenModifiers) => void }
>(function ContentSearch({ spaceId, dir, folderName, query, onOpen }, ref): ReactNode {
  const client = useClient();
  const [opts, setOpts] = useState<ContentOptions>(loadOptions);
  const set = (patch: Partial<ContentOptions>) => setOpts((o) => ({ ...o, ...patch }));
  useEffect(() => sessionStorage.setItem(OPTIONS_KEY, JSON.stringify(opts)), [opts]);

  const [groups, setGroups] = useState<Group[]>([]);
  const [state, setState] = useState<{ query: string; total: number; files: number; done: boolean; truncated: boolean; error?: string } | null>(null);
  const [run, setRun] = useState(0);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);

  // One search per query and options; the one before is stopped.
  const { include, exclude } = searchParams(opts);
  const request = JSON.stringify([query, opts.caseSensitive, opts.word, opts.regex, opts.ignored, include, exclude, dir, run]);
  useEffect(() => {
    if (!query.trim()) {
      setGroups([]);
      setState(null);
      return;
    }
    let alive = true;
    const id = `grep-${Math.random().toString(36).slice(2)}`;
    let started = false;
    const t = setTimeout(async () => {
      started = true;
      let from = 0;
      try {
        for (let done = false; alive && !done; ) {
          const r = await client.call("search.grep", {
            spaceId,
            dir,
            id,
            query,
            regex: opts.regex,
            caseSensitive: opts.caseSensitive,
            word: opts.word,
            ignored: opts.ignored,
            include,
            exclude,
            from,
          });
          if (!alive) return;
          // The first answer replaces the results of the search before; later ones add to them.
          const first = from === 0;
          setGroups((g) => grouped(first ? [] : g, r.matches));
          if (first) {
            setClosed(new Set());
            setSelected(null);
          }
          from += r.matches.length;
          done = r.done;
          setState({ query, total: r.total, files: r.files, done: r.done, truncated: r.truncated, ...(r.error ? { error: r.error } : {}) });
        }
      } catch (e) {
        if (!alive) return;
        const text = errorText(e);
        setGroups([]);
        setState({
          query,
          total: 0,
          files: 0,
          done: true,
          truncated: false,
          error: /unknown method|method not found|search\.grep/i.test(text) ? tr("This Space's server is older than the app. Update it to search inside files.") : text,
        });
      }
    }, TYPING_MS);
    return () => {
      alive = false;
      clearTimeout(t);
      if (started) void client.call("search.grep", { spaceId, dir, id, query: "", cancel: true }).catch(() => {});
    };
  }, [request, client, spaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = useRef(onOpen);
  open.current = onOpen;
  const openMatch = useCallback((m: Match, ev?: OpenModifiers) => {
    setSelected(keyOf(m));
    open.current(m.path, m.line, ev);
  }, []);
  const toggle = useCallback((path: string) => {
    setClosed((c) => {
      const next = new Set(c);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }, []);
  const menu = useCallback(async (m: Match, x: number, y: number) => {
    setSelected(keyOf(m));
    const picked = await nativeMenu(
      [
        { id: "open", label: tr("Open at line {line}", { line: m.line }) },
        { id: "tab", label: tr("Open in New Tab") },
        { type: "separator" },
        { id: "path", label: tr("Copy Path") },
        { id: "line", label: tr("Copy Line") },
      ],
      x,
      y,
    );
    if (picked === "open") open.current(m.path, m.line);
    else if (picked === "tab") open.current(m.path, m.line, { metaKey: true, shiftKey: true });
    else if (picked === "path") void navigator.clipboard.writeText(m.path).catch(() => {});
    else if (picked === "line") void navigator.clipboard.writeText(m.text).catch(() => {});
  }, []);

  const flat = useMemo(() => groups.flatMap((g) => (closed.has(g.path) ? [] : g.matches)), [groups, closed]);
  useImperativeHandle(
    ref,
    () => ({
      key: (ev) => {
        const at = flat.findIndex((m) => keyOf(m) === selected);
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          const next = flat[ev.key === "ArrowDown" ? Math.min(flat.length - 1, at + 1) : Math.max(0, at - 1)];
          if (next) setSelected(keyOf(next));
          return true;
        }
        if (ev.key === "Enter") {
          const m = flat[at < 0 ? 0 : at];
          if (m) openMatch(m, ev);
          return true;
        }
        return false;
      },
    }),
    [flat, selected, openMatch],
  );
  useEffect(() => {
    if (selected) list.current?.querySelector(`[data-hit="${window.CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  // ── File types ──
  const [typesAt, setTypesAt] = useState<HTMLElement | null>(null);
  const [types, setTypes] = useState<{ ext: string; count: number }[] | null>(null);
  const [typeFilter, setTypeFilter] = useState("");
  useEffect(() => {
    if (!typesAt) return;
    let alive = true;
    setTypes(null);
    setTypeFilter("");
    client
      .call("search.types", { spaceId, dir })
      .then((t) => alive && setTypes(t))
      .catch(() => alive && setTypes([]));
    return () => {
      alive = false;
    };
  }, [typesAt, spaceId, dir, client]);
  const toggleType = (ext: string) => set({ types: opts.types.includes(ext) ? opts.types.filter((t) => t !== ext) : [...opts.types, ext] });
  const wanted = typeFilter.trim().replace(/^\*?\./, "").toLowerCase();
  // Picked types stay listed even when this folder has none, so they can be taken off.
  const listed = [...(types ?? []), ...opts.types.filter((t) => !types?.some((x) => x.ext === t)).map((ext) => ({ ext, count: 0 }))].filter((t) =>
    t.ext.includes(wanted),
  );

  const toggleButton = (key: "caseSensitive" | "word" | "regex", label: string, title: string) => (
    <button className={`fx-opt ${opts[key] ? "is-on" : ""}`} title={title} aria-label={title} aria-pressed={opts[key]} onClick={() => set({ [key]: !opts[key] })}>
      {label}
    </button>
  );
  const filtered = include.length > 0 || exclude.length > 0;

  return (
    <div className="fx-content">
      <div className="fx-filters">
        <span className="fx-opts">
          {toggleButton("caseSensitive", "Aa", tr("Match case"))}
          {toggleButton("word", "ab", tr("Match whole words"))}
          {toggleButton("regex", ".*", tr("Regular expression"))}
        </span>
        <button
          className={`fx-types ${opts.types.length ? "is-on" : ""}`}
          aria-haspopup="menu"
          aria-expanded={!!typesAt}
          title={tr("Search only some file types")}
          onClick={(e) => setTypesAt(typesAt ? null : e.currentTarget)}
        >
          {opts.types.length === 0 ? tr("All types") : opts.types.length <= 3 ? opts.types.map((t) => `.${t}`).join(" ") : tr("{count} types", { count: opts.types.length })}
          <Ico name="chevron" size={11} />
        </button>
        <input
          className="fx-glob"
          value={opts.include}
          onChange={(e) => set({ include: e.target.value })}
          placeholder={tr("Only in: src, *.test.ts")}
          aria-label={tr("Files or folders to search")}
          title={tr("Folders, file names or patterns, separated by commas")}
          spellCheck={false}
        />
        <input
          className="fx-glob"
          value={opts.exclude}
          onChange={(e) => set({ exclude: e.target.value })}
          placeholder={tr("Leave out: dist, *.min.js")}
          aria-label={tr("Files or folders to leave out")}
          title={tr("Folders, file names or patterns, separated by commas")}
          spellCheck={false}
        />
        <label className="fx-ignored" title={tr("Also search what .gitignore leaves out")}>
          <input type="checkbox" checked={opts.ignored} onChange={(e) => set({ ignored: e.target.checked })} />{tr("Ignored files")}</label>
        {filtered && (
          <button className="fx-reset" onClick={() => set({ types: [], include: "", exclude: "" })}>{tr("Clear filters")}</button>
        )}
      </div>
      {typesAt && (
        <Popover anchor={typesAt} onClose={() => setTypesAt(null)} label={tr("File types")} minWidth={200}>
          <input
            data-autofocus
            className="fx-types__find"
            placeholder={tr("Find or type an extension")}
            aria-label={tr("Find or type an extension")}
            value={typeFilter}
            spellCheck={false}
            onChange={(e) => setTypeFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !/^[a-z0-9_+-]+$/.test(wanted)) return;
              e.preventDefault();
              toggleType(listed.find((t) => t.ext === wanted)?.ext ?? wanted);
              setTypeFilter("");
            }}
          />
          {opts.types.length > 0 && (
            <button className="mln-pop__item" onClick={() => set({ types: [] })}>{tr("All types")}</button>
          )}
          {types === null ? (
            <div className="fx-types__note">{tr("Looking…")}</div>
          ) : listed.length === 0 ? (
            <div className="fx-types__note">{wanted ? tr("↵ to search .{wanted} files", { wanted }) : tr("No file types here")}</div>
          ) : (
            listed.map((t) => (
              <button key={t.ext} className="mln-pop__item fx-type" role="menuitemcheckbox" aria-checked={opts.types.includes(t.ext)} onClick={() => toggleType(t.ext)}>
                <span className="fx-type__tick">{opts.types.includes(t.ext) ? "✓" : ""}</span>
                <span className="fx-type__ext">.{t.ext}</span>
                <span className="fx-type__n">{t.count ? t.count.toLocaleString(locale()) : ""}</span>
              </button>
            ))
          )}
        </Popover>
      )}

      {state && groups.length > 0 && (
        <div className="fx-count" role="status">
          {tr("{lines} in {files}", { lines: tn(state.total, "{count} line", "{count} lines"), files: tn(state.files, "{count} file", "{count} files") })}
          {!state.done && tr(" · searching…")}
          {state.truncated && tr(" · stopped there, narrow the search to see the rest")}
        </div>
      )}
      <div ref={list} className="fx-hitlist mln-scroll">
        {groups.map((g) => (
          <FileGroup
            key={g.path}
            group={g}
            closed={closed.has(g.path)}
            selected={selected?.startsWith(`${g.path}:`) ? selected : null}
            onToggle={toggle}
            onOpen={openMatch}
            onMenu={menu}
          />
        ))}
        {groups.length === 0 && (
          <div className="mln-empty">
            <div className="mln-empty__icon">
              <Ico name={state?.error ? "error" : "search"} size={22} />
            </div>
            {!query.trim() ? (
              <>
                <div className="mln-empty__title">{tr("Search inside the files of {folderName}", { folderName })}</div>
                <div className="mln-empty__hint">{tr("Type above. Matching lines appear as they're found.")}</div>
              </>
            ) : state?.error ? (
              <>
                <div className="mln-empty__title">{tr("Couldn't search")}</div>
                <div className="mln-empty__hint">{state.error}</div>
                <button className="mln-btn" onClick={() => setRun((n) => n + 1)}>{tr("Try again")}</button>
              </>
            ) : !state?.done || state.query !== query ? (
              <div className="mln-empty__title">{tr("Searching…")}</div>
            ) : (
              <>
                <div className="mln-empty__title">{tr("No line contains “{query}”", { query })}</div>
                <div className="mln-empty__hint">
                  {filtered ? tr("Some files are filtered out.") : opts.ignored ? tr("Binary and very large files aren't searched.") : tr("Files ignored by .gitignore aren't searched.")}
                </div>
                {filtered ? (
                  <button className="mln-btn" onClick={() => set({ types: [], include: "", exclude: "" })}>{tr("Clear filters")}</button>
                ) : (
                  !opts.ignored && (
                    <button className="mln-btn" onClick={() => set({ ignored: true })}>{tr("Search ignored files too")}</button>
                  )
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

export const CONTENT_CSS = `
.fx-content{flex:1;min-height:0;min-width:0;display:flex;flex-direction:column}
.fx-filters{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 10px;border-bottom:1px solid var(--border-subtle)}
.fx-opts{display:inline-flex;gap:2px}
.fx-opt,.fx-types,.fx-reset{height:26px;padding:0 8px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:600 12px var(--font-ui);cursor:default}
.fx-opt{min-width:28px;font-family:var(--font-mono)}
.fx-opt:hover,.fx-types:hover,.fx-reset:hover{background:var(--bg-hover);color:var(--text)}
.fx-opt.is-on,.fx-types.is-on{background:var(--accent-soft);color:var(--accent-text)}
.fx-types{display:inline-flex;align-items:center;gap:5px;box-shadow:inset 0 0 0 .5px var(--border)}
.fx-types svg{transform:rotate(90deg)}
.fx-glob{flex:1 1 130px;min-width:0;height:26px;padding:0 8px;border:0;border-radius:7px;outline:none;background:var(--bg-sunken);box-shadow:inset 0 0 0 .5px var(--border);color:var(--text);font:12px var(--font-ui)}
.fx-glob:focus{box-shadow:inset 0 0 0 1px var(--accent)}
.fx-glob::placeholder{color:var(--text-faint)}
.fx-ignored{display:inline-flex;align-items:center;gap:5px;color:var(--text-muted);font-size:12px;white-space:nowrap}
.fx-ignored input{margin:0;accent-color:var(--accent)}
.fx-types__find{width:100%;box-sizing:border-box;height:28px;margin-bottom:4px;padding:0 8px;border:0;border-radius:7px;outline:none;background:var(--bg-sunken);color:var(--text);font:12.5px var(--font-ui)}
.fx-types__note{padding:8px;color:var(--text-faint);font-size:12px}
.fx-type{display:flex;align-items:center;gap:8px}
.fx-type__tick{width:12px;color:var(--accent-text)}
.fx-type__ext{flex:1;text-align: start;font-family:var(--font-mono)}
.fx-type__n{color:var(--text-faint);font-variant-numeric:tabular-nums}
.fx-hitlist{flex:1;min-height:0;overflow:auto;padding:0 6px 8px}
.fx-hitlist>.mln-empty{min-height:100%}
.fx-hits{content-visibility:auto;contain-intrinsic-size:auto 140px}
.fx-hitfile,.fx-hit{display:flex;align-items:center;gap:6px;width:100%;border:0;border-radius:7px;background:transparent;color:var(--text);font:12.5px var(--font-ui);text-align: start;cursor:default}
.fx-hitfile{min-height:28px;padding:0 8px}
.fx-hitfile:hover,.fx-hit:hover{background:var(--bg-hover)}
.fx-hitfile>svg:first-child{flex:none;color:var(--text-faint);transition:transform .12s}
.fx-hitfile.is-open>svg:first-child{transform:rotate(90deg)}
.fx-hitfile__name{flex:none;max-width:60%;overflow:hidden;font-weight:600;white-space:nowrap;text-overflow:ellipsis}
.fx-hitfile__dir{min-width:0;overflow:hidden;color:var(--text-faint);white-space:nowrap;text-overflow:ellipsis}
.fx-hitfile__n{margin-inline-start:auto;color:var(--text-faint);font-variant-numeric:tabular-nums}
.fx-hit{min-height:24px;padding-block: 0 0; padding-inline: 26px 8px;gap:10px}
.fx-hit.is-on{background:var(--accent-soft)}
.fx-hit__line{flex:none;width:34px;color:var(--text-faint);font:11.5px var(--font-mono);text-align: end}
.fx-hit__text{flex:1;min-width:0;overflow:hidden;font:12px/1.6 var(--font-mono);white-space:pre;text-overflow:ellipsis}
.fx-hit mark{border-radius:3px;background:color-mix(in srgb,var(--accent) 32%,transparent);color:var(--text)}
`;
