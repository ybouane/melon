/**
 * Web-surface panes (PLAN.md §4, §17): Browser, Preview, Logs, Docs.
 *
 * In production these are real Chromium tabs/views provided by the embedded engine. In the
 * dev host we stand them in with an <iframe> (many sites set X-Frame-Options and won't frame —
 * that's expected; the engine path renders them natively).
 */
import { useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@commander/client";
import { EmptyState, Toolbar } from "@commander/ui";
import { paneParams } from "./util.js";

function Frame(props: { url: string }): ReactNode {
  return <iframe src={props.url} title={props.url} style={{ flex: 1, border: "none", width: "100%", height: "100%", background: "#fff" }} />;
}

export function BrowserPane(props: IDockviewPanelProps): ReactNode {
  const { url } = paneParams(props);
  const [value, setValue] = useState(url ?? "");
  const [current, setCurrent] = useState(url ?? "");
  return (
    <div className="pane">
      <Toolbar>
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && setCurrent(value.startsWith("http") ? value : `https://${value}`)}
          placeholder="https://…"
          style={{ flex: 1, background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 4, padding: "5px 8px", font: "inherit", fontSize: 12 }}
        />
      </Toolbar>
      {current ? <Frame url={current} /> : <EmptyState title="Web tab" hint="Enter a URL (rendered natively by the engine in production)." />}
    </div>
  );
}

export function PreviewPane(props: IDockviewPanelProps): ReactNode {
  const { url } = paneParams(props);
  const [value, setValue] = useState(url ?? "http://localhost:3000");
  const [current, setCurrent] = useState(url ?? "");
  return (
    <div className="pane">
      <Toolbar>
        <span className="muted" style={{ fontSize: 11 }}>Preview</span>
        <input value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && setCurrent(value)} style={{ flex: 1, background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: 4, padding: "5px 8px", font: "inherit", fontSize: 12 }} />
      </Toolbar>
      {current ? <Frame url={current} /> : <EmptyState title="App preview" hint="Point at your dev server (localhost:xxxx)." />}
    </div>
  );
}

export function LogsPane(_props: IDockviewPanelProps): ReactNode {
  const [lines, setLines] = useState<string[]>([]);
  useCoreEvent("notify", (p) => setLines((l) => [...l, `[${p.level}] ${p.title}${p.body ? " — " + p.body : ""}`].slice(-500)));
  // touch client so the hook order is stable even when no events arrive yet
  useClient();
  return (
    <div className="pane">
      <div className="pane-body mono" style={{ padding: 8, fontSize: 12 }}>
        {lines.length === 0 ? <div className="muted">No log output yet. Notifications/jobs stream here.</div> : lines.map((l, i) => <div key={i}>{l}</div>)}
      </div>
    </div>
  );
}

export function DocsPane(_props: IDockviewPanelProps): ReactNode {
  return (
    <div className="pane">
      <EmptyState title="Docs" hint="Project docs (CLAUDE.md / AGENTS.md / README) render here — wired to fs.read + markdown." />
    </div>
  );
}
