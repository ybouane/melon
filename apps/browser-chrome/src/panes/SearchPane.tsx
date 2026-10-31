/**
 * Search pane (PLAN.md §9.5) — VS Code-style project search powered by ripgrep in the Core
 * (search.query). Results group by file; clicking a hit opens it in the editor. Toggle regex /
 * case-sensitivity like VS Code.
 */
import { useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@melon/client";
import { PANE } from "@melon/layout";
import { Button, Toolbar } from "@melon/ui";
import type { SearchHit } from "@melon/types";
import { useApp } from "../store.js";
import { paneParams } from "./util.js";

export function SearchPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { openTab } = useApp();
  const { spaceId } = paneParams(props);
  const initial = (props.params as { query?: string } | undefined)?.query;
  const [query, setQuery] = useState(initial ?? "");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [ran, setRan] = useState(false);

  const run = async () => {
    if (!spaceId || !query.trim()) return;
    setBusy(true);
    try {
      setHits(await client.call("search.query", { spaceId, query, regex, caseSensitive }));
      setRan(true);
    } finally {
      setBusy(false);
    }
  };

  const open = (h: SearchHit) =>
    openTab({
      id: `file:${h.path}`,
      component: PANE.editor,
      title: h.path.split("/").pop() ?? h.path,
      params: { path: h.path, line: h.line },
    });

  // group hits by file
  const byFile = new Map<string, SearchHit[]>();
  for (const h of hits) {
    const arr = byFile.get(h.path) ?? [];
    arr.push(h);
    byFile.set(h.path, arr);
  }

  if (!spaceId)
    return (
      <div className="pane">
        <div className="muted" style={{ padding: 12 }}>
          Open a Space to search.
        </div>
      </div>
    );
  return (
    <div className="pane">
      <Toolbar>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && run()}
          placeholder="Search in project (ripgrep)…"
          style={{
            flex: 1,
            background: "var(--bg)",
            color: "var(--text)",
            border: "1px solid var(--border)",
            borderRadius: 4,
            padding: "5px 8px",
            font: "inherit",
            fontSize: 12,
          }}
        />
        <Button
          variant={caseSensitive ? "primary" : "ghost"}
          onClick={() => setCaseSensitive((v) => !v)}
          title="Match case"
        >
          Aa
        </Button>
        <Button variant={regex ? "primary" : "ghost"} onClick={() => setRegex((v) => !v)} title="Regex">
          .*
        </Button>
        <Button variant="primary" onClick={run} disabled={busy || !query.trim()}>
          Search
        </Button>
      </Toolbar>
      <div className="pane-body">
        {ran && hits.length === 0 && (
          <div className="muted" style={{ padding: 12, fontSize: 12 }}>
            No results.
          </div>
        )}
        {[...byFile.entries()].map(([file, fileHits]) => (
          <div key={file}>
            <div
              className="muted"
              style={{ padding: "6px 8px", fontSize: 11, position: "sticky", top: 0, background: "var(--bg-panel)" }}
            >
              {file} <span style={{ opacity: 0.6 }}>({fileHits.length})</span>
            </div>
            {fileHits.map((h, i) => (
              <div key={i} className="list-row mono" style={{ fontSize: 12 }} onClick={() => open(h)}>
                <span className="muted" style={{ minWidth: 36, textAlign: "right" }}>
                  {h.line}
                </span>
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {h.snippet}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
