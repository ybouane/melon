/** Helpers shared by panes: pull our params off the Dockview panel props. */
import type { IDockviewPanelProps } from "dockview";
import type { SpaceId } from "@melon/types";

export interface PaneParams {
  spaceId?: SpaceId;
  path?: string;
  /** Initial directory for the Files pane (e.g. opened from an editor breadcrumb). */
  dir?: string;
  line?: number;
  url?: string;
  command?: string;
  resourceId?: string;
  /** Stable terminal session id — keys the persisted scrollback so history is revived on reopen. */
  sid?: string;
}

export function paneParams(props: IDockviewPanelProps): PaneParams {
  return (props.params ?? {}) as PaneParams;
}

const LANG_BY_EXT: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  json: "json",
  css: "css",
  scss: "scss",
  html: "html",
  md: "markdown",
  py: "python",
  rs: "rust",
  go: "go",
  swift: "swift",
  sh: "shell",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
};

export function languageForPath(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return LANG_BY_EXT[ext] ?? "plaintext";
}
