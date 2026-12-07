import { resolveInput, type Tab } from "@melon/shell-model";
import { Fragment, forwardRef, useMemo, useState } from "react";
import { Favicon, Icon, type IconName } from "./icons.js";
import { askURL, isQuestion } from "./settings.js";
import { TOOLS, isStartURL, toolFor, toolURL, type ToolKind } from "./tools.js";

/** Chrome's own pages, which Melon reuses. */
const PAGES: { url: string; title: string; icon: IconName }[] = [
  { url: "chrome://history", title: "History", icon: "clock.arrow.circlepath" },
  { url: "chrome://bookmarks", title: "Bookmarks", icon: "bookmark" },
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
  { kind: "files", title: "File Explorer", icon: "folder.fill" },
  { kind: "notes", title: "Notes", icon: "note.text" },
  { kind: "tasks", title: "Tasks", icon: "checklist" },
  { kind: "search", title: "Find File…", icon: "folder" },
  { kind: "editor", title: "Editor", icon: "doc.text" },
];

interface Props {
  /** The text the bar opens with, selected: the current address when it edits one. */
  initial: string;
  tabs: readonly Tab[];
  /** The search address, `%s` for the query. */
  search: string;
  openURL(url: string, how: "here" | "tab" | "background" | "split"): void;
  openTool(kind: ToolKind, how: "tab" | "split"): void;
  select(id: string): void;
  /** Looks at an address in Little Melon. */
  peek(url: string): void;
  /** Settings ▸ General ▸ Ask questions with ("Off" always searches). */
  ask?: string;
  close(): void;
}

/** The macOS command bar: one box that goes to a site, searches, switches tab or runs a command. */
export const CommandBar = forwardRef<HTMLDivElement, Props>(function CommandBar(props, ref) {
  const [text, setText] = useState(props.initial);
  const [picked, setPicked] = useState(0);
  const query = text.trim();

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const q = query.toLowerCase();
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
    if (askAt) {
      out.push({ key: "ask", icon: "sparkles", title: `Ask ${props.ask ?? "ChatGPT"}`, hint: "Quick Ask", run: () => props.peek(askAt) });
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
    for (const c of COMMANDS) {
      if (q && !c.title.toLowerCase().includes(q) && !c.kind.includes(q)) continue;
      // A command named by what was typed outranks searching for it.
      strong ||= q.length >= 2 && (c.kind.startsWith(q) || c.title.toLowerCase().replace(/^new /, "").startsWith(q));
      commands.push({ key: c.kind, icon: c.icon, title: c.title, hint: "Run", run: () => props.openTool(c.kind, "tab") });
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
      return [...shownCommands, ...out];
    }
    out.push(...shownCommands);
    return out;
  }, [query, props]);

  const index = Math.min(picked, rows.length - 1);
  const run = (row: Row | undefined, event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    if (!row) return;
    if (row.key === "go") {
      const url = resolveInput(query, props.search);
      props.openURL(url, event.altKey ? "split" : event.ctrlKey || event.metaKey ? "background" : "here");
    } else if (row.key.startsWith("chrome://")) {
      props.openURL(row.key, event.altKey ? "split" : "tab");
    } else if (COMMANDS.some((c) => c.kind === row.key)) {
      props.openTool(row.key as ToolKind, event.altKey ? "split" : "tab");
    } else row.run();
    props.close();
  };

  return (
    <div
      ref={ref}
      className="command-bar"
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setPicked((index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
        } else if (e.key === "Enter") {
          e.preventDefault();
          run(rows[index], e);
        }
      }}
    >
      <div className="bar-input">
        <Icon name="magnifyingglass" size={18} weight="medium" />
        <input
          autoFocus
          value={text}
          placeholder="Search or enter address..."
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            setText(e.target.value);
            setPicked(0);
          }}
        />
      </div>
      <ul className="bar-rows" role="listbox">
        {rows.map((row, i) => (
          <Fragment key={row.key}>
            {row.hint === "Run" && rows[i - 1]?.hint !== "Run" && <li className="bar-section" role="presentation">Commands</li>}
            <li
              role="option"
              aria-selected={i === index}
              className={i === index ? "bar-row selected" : "bar-row"}
              onPointerMove={() => setPicked(i)}
              onClick={(e) => run(row, e)}
            >
              {row.favicon ? <Favicon src={row.favicon} size={18} /> : <Icon name={row.icon} size={18} />}
              <span>{row.title}</span>
              {i === index && <small className="act">{row.hint}</small>}
              <em className="ret">↩</em>
            </li>
          </Fragment>
        ))}
      </ul>
      <div className="bar-hints">
        <span>↩ {rows[index]?.hint ?? "Run"}</span>
        <span>⌥ Split</span>
        <span>Ctrl New Tab</span>
        <span className="esc">
          <kbd>esc</kbd> Close
        </span>
      </div>
    </div>
  );
});

export { toolURL };
