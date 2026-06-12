/**
 * Visual-layout model (PLAN.md §11). Layout is arranged by direct manipulation only; this
 * module holds the *non-UI* pieces: the pane kinds, a spec for adding a pane, and the names
 * of the starter arrangements. The serialized JSON is produced by the UI (Dockview), never
 * hand-authored.
 */

/** The pane component names registered with the layout (one per content surface). */
export const PANE = {
  browser: "browser",
  editor: "editor",
  terminal: "terminal",
  git: "git",
  files: "files",
  agents: "agents",
  notes: "notes",
  tasks: "tasks",
  preview: "preview",
  logs: "logs",
  docs: "docs",
  search: "search",
  activity: "activity",
  screenshot: "screenshot",
  videostudio: "videostudio",
} as const;

export type PaneKind = (typeof PANE)[keyof typeof PANE];

/** How a tab maps onto a pane when added to the content area. */
export interface PaneSpec {
  /** Unique id for the panel instance (usually the TabId). */
  id: string;
  /** Which pane component renders it. */
  component: PaneKind;
  /** Tab/title shown on the panel header. */
  title: string;
  /** Pane-specific params (e.g. { path } for editor, { resourceId } for terminal). */
  params?: Record<string, unknown>;
}

/** Built-in starter arrangements offered when creating a Space (§6A, §11). */
export const STARTER_ARRANGEMENTS = ["Browser-only", "Coding", "Research", "Debugging"] as const;
export type StarterName = (typeof STARTER_ARRANGEMENTS)[number];
