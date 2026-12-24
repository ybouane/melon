import { askAbout, matchQuick, parseCapture, quickURL, resolveInput, type Capture, type Quick, type Tab } from "@melon/shell-model";
import { Fragment, forwardRef, useEffect, useMemo, useState } from "react";
import { captureRow } from "./connected.js";
import { Favicon, Icon, type IconName } from "./icons.js";
import { engineList, engineURL, exactEngine, tabTarget, type KeywordEngine } from "./keywordEngines.js";
import { askURL, isQuestion } from "./settings.js";
import { track } from "./telemetry.js";
import { isShellURL, isStartURL, toolFor, toolURL, type ToolKind } from "./tools.js";
import { IS_PRIVATE } from "./windowRole.js";
import { onLinux } from "./os";

/** Where a row leads, as Arc shows it: no scheme, no "www.", no trailing slash (CommandBar.Row.shownURL). */
const shortURL = (raw: string) => {
  try {
    const u = new URL(raw);
    return (u.hostname.replace(/^www\./, "") + u.pathname).replace(/\/$/, "");
  } catch {
    return raw;
  }
};

/** Melon's History page and Chrome's own pages, which Melon reuses. */
const PAGES: { url: string; title: string; icon: IconName }[] = [
  { url: "melon://history", title: "History", icon: "clock.arrow.circlepath" },
  { url: "chrome://downloads", title: "Downloads", icon: "arrow.down.circle" },
  { url: "chrome://extensions", title: "Extensions", icon: "puzzlepiece.extension" },
  { url: "chrome://settings", title: "Settings", icon: "gearshape" },
];

type Row = {
  key: string;
  icon: IconName;
  favicon?: string;
  title: string;
  hint: string;
  run(): void;
  /** Cmd/Ctrl+Enter, or Alt+Enter: a background tab and a split. */
  tab?: Tab;
};

const COMMANDS: { kind: ToolKind; title: string; icon: IconName }[] = [
  { kind: "terminal", title: "New Terminal", icon: "terminal" },
  { kind: "agents", title: "New Agent", icon: "sparkles" },
  { kind: "git", title: "Source Control (Git)", icon: "arrow.triangle.branch" },
  { kind: "files", title: onLinux ? "Files" : "File Explorer", icon: "folder.fill" },
  { kind: "notes", title: "Notes", icon: "note.text" },
  { kind: "tasks", title: "Tasks", icon: "checklist" },
  { kind: "search", title: "Find File…", icon: "folder" },
  { kind: "editor", title: "Editor", icon: "doc.text" },
];

/** Report a Broken Page: [what, title, other words it's found by]. */
const REPORTS = [
  ["note", "Save Problem Report", "bug broken note"],
  ["agent", "Give Problem Report to an Agent", "bug broken fix"],
  ["watch", "Report a Broken Page", "bug problem console errors reload capture"],
] as const;

/** The commands a word of the person's own can stand for. */
export const QUICK_COMMANDS = COMMANDS.filter((c) => c.kind !== "search");

interface Props {
  /** The text the bar opens with, selected: the current address when it edits one. */
  initial: string;
  tabs: readonly Tab[];
  /** The search address, `%s` for the query. */
  search: string;
  openURL(url: string, how: "here" | "tab" | "background" | "split"): void;
  openTool(kind: ToolKind, how: "tab" | "split" | "little"): void;
  select(id: string): void;
  /** Looks at an address in Little Melon. */
  peek(url: string, ask?: { question: string; provider: string }): void;
  /** `task …`, `remind …`, `note …`: notes it down without leaving the page (absent in a private window). */
  capture?(c: Capture): void;
  /** The page in front is a website, which a bare `note` or `remind 4pm` is about. */
  onPage?: boolean;
  /** The website in front, which a question can be about, and the text selected on it. */
  page?: { title: string; url: string; selection(): Promise<string> };
  /** Settings ▸ Shortcuts ▸ Your own words, and what the kinds that aren't an address do. */
  quick?: readonly Quick[];
  runQuick?(q: Quick): void;
  /** Report a Broken Page; `watching` once the page in front is being watched. */
  report?: { watching: boolean; run(what: "watch" | "note" | "agent"): void };
  /** Settings ▸ General ▸ Ask questions with ("Off" always searches). */
  ask?: string;
  /** Chrome's search engines (TemplateURLService), when the engine reports them; Melon's own are always there. */
  engines?: readonly KeywordEngine[];
  close(): void;
}

/** The macOS command bar: one box that goes to a site, searches, switches tab or runs a command. */
export const CommandBar = forwardRef<HTMLDivElement, Props>(function CommandBar(props, ref) {
  const [text, setText] = useState(props.initial);
  const [picked, setPicked] = useState(0);
  // Tab-to-search: the engine the bar searches instead of the usual results (CommandBar.engineMode).
  const [engine, setEngine] = useState<KeywordEngine>();
  const engines = useMemo(() => engineList(props.engines), [props.engines]);
  // The engine's own icon when Chrome reports one (the shell can't fetch a site's favicon itself).
  const engineIcon = (e: KeywordEngine) => e.faviconURL;
  const query = text.trim();
  const [selection, setSelection] = useState("");
  useEffect(() => {
    let live = true;
    void props.page?.selection().then((s) => live && setSelection(s));
    return () => void (live = false);
  }, []);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const q = query.toLowerCase();
    if (engine) {
      // Only the engine's search for what's typed.
      if (!query) return [];
      const url = engineURL(engine, query);
      return [{ key: `engine:${engine.keyword}`, icon: "magnifyingglass", favicon: engineIcon(engine), title: query, hint: `Search ${engine.name}`, run: () => props.openURL(url, "here") }];
    }
    if (query && query !== props.initial.trim()) {
      const url = resolveInput(query, props.search);
      const search = url.startsWith(props.search.split("%s")[0]!);
      out.push({
        key: "go",
        icon: search ? "magnifyingglass" : "globe",
        title: query,
        hint: search ? "Search" : "Go",
        run: () => props.openURL(url, "here"),
      });
    }
    // A question, rather than a place or a name, goes to the AI chat chosen in Settings ▸ General, in a small window.
    const askAt = isQuestion(query) ? askURL(props.ask ?? "ChatGPT", query) : undefined;
    // First, so Return asks it (SettingsDialog's Search footer); the search stays one row down.
    if (askAt) {
      out.unshift({ key: "ask", icon: "sparkles", title: `Ask ${props.ask ?? "ChatGPT"}`, hint: "Quick Ask", run: () => (track("quick_ask", { provider: props.ask ?? "ChatGPT" }), props.peek(askAt, { question: query, provider: props.ask ?? "ChatGPT" })) });
    }
    // The same about the page in front or what's selected on it. Only offered: the page's address or the selection is sent.
    const about = /^ask(?:\s+([\s\S]*))?$/i.exec(query);
    if (props.page && (askAt || about)) {
      const provider = props.ask ?? "ChatGPT";
      const question = about ? (about[1] ?? "") : query;
      const rowFor = (key: string, title: string, sel?: string): Row | null => {
        const asked = askAbout(question, props.page!, sel);
        const url = askURL(provider, asked);
        return url ? { key, icon: "sparkles", title, hint: "Quick Ask", run: () => (track("quick_ask", { provider }), props.peek(url, { question: question || title, provider })) } : null;
      };
      const rows = [selection ? rowFor("ask-selection", `Ask ${provider} about the selected text`, selection) : null, rowFor("ask-page", `Ask ${provider} about this page`)].filter((r) => r !== null);
      // `ask …` says so; a plain question stays a plain question, with these under it.
      out.splice(about ? 0 : 1, 0, ...rows);
    }
    const noted = props.capture ? parseCapture(query) : null;
    if (noted) {
      const row: Row = { key: "capture", icon: noted.kind === "note" ? "note.text" : "checklist", ...captureRow(noted, !!props.onPage), run: () => props.capture!(noted) };
      // A time makes it plain, and so does "task:". Otherwise it may be a search ("task management apps"): that stays first.
      if (noted.kind === "remind" || /^\w+:/.test(query)) out.unshift(row);
      else out.splice(1, 0, row);
    }
    // The person's own word, typed whole, comes before anything guessed from it.
    const mine: Row[] = [];
    const own = matchQuick(query, props.quick ?? []);
    if (own) {
      const { quick, rest } = own;
      const tool = quick.kind === "command" ? COMMANDS.find((c) => c.kind === quick.value) : undefined;
      if (quick.kind === "link") {
        const url = quickURL(quick, rest);
        mine.push({ key: `quick:${url}`, icon: "link", title: rest ? `${quick.word}: ${rest}` : shortURL(url), hint: "Open", run: () => props.openURL(url, "here") });
      } else if (tool ? !IS_PRIVATE : quick.kind !== "command" && !(IS_PRIVATE && quick.kind === "space")) {
        mine.push({
          key: "quick",
          icon: tool?.icon ?? (quick.kind === "space" ? "square.grid.2x2.fill" : "doc.on.doc"),
          title: tool?.title ?? (quick.kind === "space" ? `Go to the Space “${quick.word}”` : quick.value.replace(/\s+/g, " ").slice(0, 80)),
          hint: tool ? "Run" : quick.kind === "space" ? "Switch" : "Copy",
          run: () => props.runQuick?.(quick),
        });
      }
    }
    if (!query) {
      // Nothing typed, as on macOS: the tabs used last (not the one in front), then the first commands.
      const recent = [...props.tabs].sort((a, b) => (b.seen ?? 0) - (a.seen ?? 0)).slice(1, 6);
      for (const tab of recent) {
        const toolName = toolFor(tab.url)?.name ?? "";
        out.push({
          key: `tab-${tab.id}`,
          icon: "globe",
          favicon: tab.icon,
          title: tab.title || toolName || (isStartURL(tab.url) ? "New Tab" : tab.url),
          hint: "Switch to Tab",
          run: () => props.select(tab.id),
          tab,
        });
      }
    }
    if (query) {
      for (const tab of props.tabs) {
        const toolName = toolFor(tab.url)?.name ?? "";
        if (!`${tab.title} ${toolName} ${toolFor(tab.url) ? "" : tab.url}`.toLowerCase().includes(q)) continue;
        out.push({
          key: `tab-${tab.id}`,
          icon: "globe",
          favicon: tab.icon,
          title: tab.title || toolName || (isStartURL(tab.url) ? "New Tab" : tab.url),
          hint: "Switch to Tab",
          run: () => props.select(tab.id),
          tab,
        });
        if (out.length > 6) break;
      }
    }
    const commands: Row[] = [];
    let strong = false;
    // Tools belong to a project, which a private window deliberately doesn't have (macOS MainWindowController).
    for (const c of IS_PRIVATE ? [] : COMMANDS) {
      if (q && !c.title.toLowerCase().includes(q) && !c.kind.includes(q)) continue;
      // A command named by what was typed outranks searching for it.
      const title = c.title.toLowerCase();
      strong ||= q.length >= 2 && (c.kind.startsWith(q) || title.replace(/^new /, "").startsWith(q) || (q.startsWith("new ") && title.startsWith(q)));
      commands.push({ key: c.kind, icon: c.icon, title: c.title, hint: "Run", run: () => props.openTool(c.kind, "tab") });
    }
    for (const [what, title, words] of props.report && q ? REPORTS : []) {
      if (what !== "watch" && !props.report!.watching) continue;
      if (!`${title} ${words}`.toLowerCase().includes(q)) continue;
      strong ||= q.length >= 2 && title.toLowerCase().startsWith(q);
      commands.push({ key: `report-${what}`, icon: what === "agent" ? "sparkles" : "exclamationmark.triangle.fill", title, hint: "Run", run: () => props.report!.run(what) });
    }
    for (const page of PAGES) {
      if (!q || page.title.toLowerCase().includes(q)) {
        strong ||= q.length >= 2 && page.title.toLowerCase().startsWith(q);
        commands.push({ key: page.url, icon: page.icon, title: page.title, hint: "Open", run: () => props.openURL(page.url, "tab") });
      }
    }
    // macOS shows five commands with nothing typed and three for a query.
    const shownCommands = commands.slice(0, q ? 3 : 5);
    if (strong) {
      return [...mine, ...shownCommands, ...out];
    }
    out.push(...shownCommands);
    return [...mine, ...out];
  }, [query, props, engine, selection]);

  const index = Math.min(picked, rows.length - 1);
  // The engine Tab would search: what's typed, or the site of the highlighted tab.
  const tabEngine = engine ? undefined : tabTarget(text, rows[index]?.tab?.url, engines);
  const run = (row: Row | undefined, event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey?: boolean }) => {
    if (!row) return;
    // Shift+Enter looks at an address in Little Melon (the footer's "Shift Little Melon"; macOS: ⇧⏎ or ⌘⌥⏎).
    const little = !!event.shiftKey || (event.ctrlKey && event.altKey);
    if (little && (row.key.startsWith("engine:") || row.key === "go")) {
      const url = row.key === "go" ? resolveInput(query, props.search) : engineURL(engine!, query);
      if (/^https?:/i.test(url)) {
        props.peek(url);
        props.close();
        return;
      }
    }
    if (row.key.startsWith("engine:")) {
      const url = engineURL(engine!, query);
      props.openURL(url, event.altKey ? "split" : event.ctrlKey || event.metaKey ? "background" : "here");
    } else if (row.key.startsWith("quick:")) {
      props.openURL(row.key.slice(6), event.altKey ? "split" : event.ctrlKey || event.metaKey ? "background" : "here");
    } else if (row.key === "go") {
      const url = resolveInput(query, props.search);
      props.openURL(url, event.altKey ? "split" : event.ctrlKey || event.metaKey ? "background" : "here");
    } else if (row.key.startsWith("chrome://")) {
      props.openURL(row.key, event.altKey ? "split" : "tab");
    } else if (COMMANDS.some((c) => c.kind === row.key)) {
      props.openTool(row.key as ToolKind, little ? "little" : event.altKey ? "split" : "tab");
    } else row.run();
    props.close();
  };

  return (
    <div
      ref={ref}
      className="command-bar glass"
      onKeyDown={(e) => {
        if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && tabEngine) {
          // Tab on text that names an engine searches that engine instead.
          e.preventDefault();
          setEngine(tabEngine);
          setText("");
          setPicked(0);
        } else if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey) {
          // Otherwise Tab and Shift+Tab move the highlight, and typing stays in the field.
          e.preventDefault();
          if (rows.length) setPicked(e.shiftKey ? Math.max(index - 1, 0) : Math.min(index + 1, rows.length - 1));
        } else if (e.key === "Backspace" && engine && !text) {
          // Delete on an empty query goes back to the usual results.
          e.preventDefault();
          setEngine(undefined);
        } else if (e.key === "Escape" && engine) {
          e.preventDefault();
          e.stopPropagation();
          e.nativeEvent.stopImmediatePropagation();
          setEngine(undefined);
          setText("");
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setPicked((index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
        } else if (e.key === "Enter") {
          e.preventDefault();
          run(rows[index], e);
        }
      }}
    >
      <div className="bar-input">
        <Icon name="magnifyingglass" size={16} weight="medium" />
        {engine && (
          <span className="engine-chip" aria-label={`Searching ${engine.name}`}>
            {engineIcon(engine) && <Favicon src={engineIcon(engine)!} size={16} />}
            {engine.name}
          </span>
        )}
        <input
          autoFocus
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={rows.length > 0}
          aria-controls={rows.length > 0 ? "bar-rows" : undefined}
          aria-activedescendant={rows.length > 0 ? `bar-row-${index}` : undefined}
          value={text}
          aria-label={engine ? `Search ${engine.name}` : props.initial ? "Edit address" : "Search or enter address"}
          placeholder={engine ? "Search…" : "Search or enter address…"}
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            const v = e.target.value;
            // Typing a whole keyword and a space picks that engine, as in Chrome.
            const typed = !engine && v.endsWith(" ") ? exactEngine(v.slice(0, -1), engines) : undefined;
            if (typed && v.slice(0, -1).trim() === v.slice(0, -1)) {
              setEngine(typed);
              setText("");
            } else setText(v);
            setPicked(0);
          }}
        />
        {tabEngine && (
          <span className="tab-hint" aria-label={`Press Tab to search ${tabEngine.name}`}>
            Search {tabEngine.name}
            <span className="key">Tab</span>
          </span>
        )}
      </div>
      {rows.length > 0 && (
        <ul id="bar-rows" className="bar-rows" role="listbox" aria-label="Results">
          {rows.map((row, i) => {
            const role = row.key.startsWith("tab-") ? "tab" : row.key.startsWith("ask") ? "ask" : row.key === "go" ? "go" : "command";
            const prev = rows[i - 1];
            const prevRole = prev ? (prev.key.startsWith("tab-") ? "tab" : prev.key.startsWith("ask") ? "ask" : prev.key === "go" ? "go" : "command") : undefined;
            // Headers only for the launcher (nothing typed): "Recent Tabs" and "Commands" (CommandBar.sections).
            const header = !query && role !== prevRole ? (role === "tab" ? "Recent Tabs" : "Commands") : undefined;
            const where = row.tab && !toolFor(row.tab.url) && !isShellURL(row.tab.url) ? shortURL(row.tab.url) : "";
            const selected = i === index;
            // A tab always says "Switch to Tab"; Ask and search name themselves; the rest only on the chosen row.
            const showAct = selected || role === "tab" || role === "ask" || row.hint === "Search";
            return (
              <Fragment key={row.key}>
                {header && (
                  <li className="bar-section" role="presentation">
                    {header}
                  </li>
                )}
                <li
                  id={`bar-row-${i}`}
                  role="option"
                  aria-selected={selected}
                  className={`bar-row${selected ? " selected" : ""}${role === "ask" ? " ask" : ""}`}
                  onPointerMove={() => setPicked(i)}
                  onClick={(e) => run(row, e)}
                >
                  <span className="lead">{row.favicon ? <Favicon src={row.favicon} size={18} /> : <Icon name={row.icon} size={14} weight="medium" />}</span>
                  <span className="title">{row.title}</span>
                  {where && where !== row.title && <span className="where">— {where}</span>}
                  <span className="fill" />
                  {showAct && (
                    <small className="act">
                      {row.hint}
                      <Icon name={selected ? "return" : "arrow.right"} size={10} weight="semibold" />
                    </small>
                  )}
                </li>
              </Fragment>
            );
          })}
        </ul>
      )}
      {rows.length > 0 && (
        <div className="bar-hints">
          <span>
            <Icon name="return" size={9} weight="semibold" /> {rows[index]?.hint ?? "Open"}
          </span>
          <span>
            <span className="key">Alt</span> Split
          </span>
          <span>
            <span className="key">Ctrl</span> New Tab
          </span>
          <span>
            <span className="key">Shift</span> Little Melon
          </span>
          <span className="grow" />
          <kbd>esc</kbd>
          <span>Close</span>
        </div>
      )}
    </div>
  );
});

export { toolURL };
