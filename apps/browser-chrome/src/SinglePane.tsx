/**
 * Single-pane host: renders ONE workspace pane full-bleed for a native Melon tool tab (terminal ·
 * agent · editor · files · screenshot · …). The native shell owns the window chrome, tab strip and
 * splits, so a tool tab is just its pane — no web sidebar/rail. Params come from the query string
 * (the native shell passes spaceId + path/command/etc.); openTab actions from within route to new
 * native tabs (see store.openTab + toolURL).
 */
import { useEffect, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import type { PaneKind } from "@melon/layout";
import { PANE_COMPONENTS } from "./panes/index.js";
import { useApp } from "./store.js";
import { currentTool } from "./toolUrl.js";

const PARAM_KEYS = ["path", "dir", "url", "command", "resourceId", "image", "line", "sid"] as const;

/** Friendly tab titles per tool (the native tab reads document.title). */
const TOOL_TITLE: Record<string, string> = {
  terminal: "Terminal",
  agents: "Agent",
  editor: "Editor",
  files: "Files",
  git: "Git",
  notes: "Notes",
  tasks: "Tasks",
  search: "Search",
  activity: "Activity",
  screenshot: "Screenshot",
  videostudio: "Recording",
};

/** A tool wears its Space's color. Pale or very dark accents are pulled into a range text and buttons can sit on. */
function toolAccent(hex: string | undefined): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const h = d === 0 ? 215 : 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
  const light = (max + min) / 2;
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * light - 1));
  return `hsl(${h.toFixed(0)} ${Math.max(sat * 100, d === 0 ? 0 : 45).toFixed(0)}% ${Math.min(Math.max(light * 100, 44), 54).toFixed(0)}%)`;
}

export function SinglePane(): ReactNode {
  const { activeSpaceId, spaces } = useApp();
  const q = new URLSearchParams(window.location.search);
  // The tool kind is the URL HOST under a per-tool origin (melon://terminal/), or the ?tool= query in
  // the dev host. Params still ride the query string in both modes.
  const tool = (currentTool() ?? "") as PaneKind;
  const Comp = PANE_COMPONENTS[tool];

  // Name the tab after the tool (e.g. a file path for the editor) so it doesn't read "127.0.0.1".
  // Once per document: panes then own the title (the editor's "• " dirty prefix), so a re-render mustn't reset it.
  const search = window.location.search;
  useEffect(() => {
    const path = new URLSearchParams(search).get("path");
    const base = TOOL_TITLE[tool] ?? "Melon";
    document.title = tool === "editor" && path ? path.split("/").pop() || base : base;
  }, [tool, search]);

  const spaceId = q.get("spaceId") ?? activeSpaceId;
  const accent = toolAccent(spaces.find((sp) => sp.id === spaceId)?.accent);
  useEffect(() => {
    if (accent) document.documentElement.style.setProperty("--accent", accent);
    else document.documentElement.style.removeProperty("--accent");
  }, [accent]);

  if (!Comp) {
    return <div style={fill}>Unknown tool: {String(tool)}</div>;
  }

  // Pane params from the query string; spaceId falls back to the active Space if the shell omitted it.
  const params: Record<string, unknown> = { spaceId: q.get("spaceId") ?? activeSpaceId ?? undefined };
  for (const key of PARAM_KEYS) {
    const v = q.get(key);
    if (v != null) params[key] = key === "line" ? Number(v) : v;
  }

  // The panes only read `props.params` (via paneParams); a typed stub is enough outside Dockview.
  const stub = { params } as unknown as IDockviewPanelProps;
  return (
    <div style={fill}>
      <Comp {...stub} />
    </div>
  );
}

const fill: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  background: "var(--bg)",
};
