/**
 * Single-pane host: renders ONE workspace pane full-bleed for a native Melon tool tab (terminal ·
 * agent · editor · files · screenshot · …). The native shell owns the window chrome, tab strip and
 * splits, so a tool tab is just its pane — no web sidebar/rail. Params come from the query string
 * (the native shell passes spaceId + path/command/etc.); openTab actions from within route to new
 * native tabs (see store.openTab + toolURL).
 */
import { useEffect, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import type { PaneKind } from "@melon/layout";
import { PANE_COMPONENTS } from "./panes/index.js";
import { useApp } from "./store.js";
import { currentTool, pageSpaceId } from "./toolUrl.js";
import { toolAccent } from "./accent.js";
import { language, t } from "@melon/i18n";

const PARAM_KEYS = ["path", "dir", "url", "ticket", "resourceId", "image", "line", "sid", "note", "repo"] as const;

/** Friendly tab titles per tool (the native tab reads document.title). */
const toolTitles = (): Record<string, string> => ({
  terminal: t("Terminal"),
  agents: t("Agent"),
  editor: t("Editor"),
  files: t("Files"),
  git: "Git",
  notes: t("Notes"),
  tasks: t("Tasks"),
  search: t("Search"),
  activity: t("Activity"),
  screenshot: t("Screenshot"),
  videostudio: t("Recording"),
});

export function SinglePane(): ReactNode {
  const { activeSpaceId, spaces } = useApp();
  // The URL as the page opened: panes then keep their state in it (keepInUrl), which must not feed back as new params.
  const [search] = useState(() => window.location.search);
  const q = new URLSearchParams(search);
  // The tool kind is the URL HOST under a per-tool origin (melon://terminal/), or the ?tool= query in
  // the dev host. Params still ride the query string in both modes.
  const tool = (currentTool() ?? "") as PaneKind;
  const Comp = PANE_COMPONENTS[tool];

  // Name the tab after the tool (e.g. a file path for the editor) so it doesn't read "127.0.0.1".
  // Once per document and language (a studio changes language in place): panes then own the title (the editor's
  // "• " dirty prefix), so a re-render mustn't reset it.
  const spoken = language();
  useEffect(() => {
    const path = new URLSearchParams(search).get("path");
    const base = toolTitles()[tool] ?? "Melon";
    document.title = tool === "editor" && path ? path.split("/").pop() || base : base;
  }, [tool, search, spoken]);

  // The tab's own Space, as the shell says (never the URL's in the app); the active Space until it's known.
  const spaceId = pageSpaceId() ?? activeSpaceId;
  const accent = toolAccent(spaces.find((sp) => sp.id === spaceId)?.accent);
  useEffect(() => {
    if (accent) document.documentElement.style.setProperty("--accent", accent);
    else document.documentElement.style.removeProperty("--accent");
  }, [accent]);

  if (!Comp) {
    return <div style={fill}>{t("Unknown tool: {value}", { value: String(tool) })}</div>;
  }

  // Pane params from the query string; the Space from the shell (above).
  const params: Record<string, unknown> = { spaceId: spaceId ?? undefined };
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
