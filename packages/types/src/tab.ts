/**
 * Browser-first UI model (PLAN.md §1.3, §17 — Concept A). Everything in the content
 * area is a TAB, of one of three kinds: a web page, an open file (code editor), or a
 * programmer tool. Layout is the visual arrangement of panes; it is configured by
 * direct manipulation only (no markup/code — PLAN.md §11) and serialized to JSON.
 */
import type { ResourceId, TabId } from "./ids.js";

/** The three kinds of tab content. */
export type TabKind = "web" | "file" | "tool";

/** Which built-in tool a `tool` tab hosts. */
export type ToolKind =
  | "terminal"
  | "git"
  | "agents"
  | "files"
  | "notes"
  | "tasks"
  | "preview"
  | "logs"
  | "docs";

export interface WebTab {
  id: TabId;
  kind: "web";
  url: string;
  title?: string;
  pinned: boolean;
  /** Temporary tabs auto-archive after N hours (Arc-style); pinned persist. */
  createdAt: number;
  lastActiveAt: number;
}

export interface FileTab {
  id: TabId;
  kind: "file";
  /** Path relative to the Space folder. */
  path: string;
  pinned: boolean;
  /** Single-click opens a reused "preview" tab; edit/double-click pins it. */
  preview: boolean;
  createdAt: number;
  lastActiveAt: number;
}

export interface ToolTab {
  id: TabId;
  kind: "tool";
  tool: ToolKind;
  /** The Core-owned resource this tab attaches to, if the tool is resource-backed. */
  resourceId?: ResourceId;
  title?: string;
  pinned: boolean;
  createdAt: number;
  lastActiveAt: number;
}

export type Tab = WebTab | FileTab | ToolTab;

/**
 * A saved visual layout. `tree` is the opaque JSON node tree that the Dockview-based
 * layout engine serializes and restores — an implementation detail produced by direct
 * manipulation, never hand-authored (PLAN.md §11). Several named arrangements may be
 * kept per Space and switched with one click.
 */
export interface SavedLayout {
  /** Name of the currently active arrangement (e.g. "Coding", "Research"). */
  active: string;
  arrangements: LayoutArrangement[];
}

export interface LayoutArrangement {
  name: string;
  /** Opaque serialized Dockview layout (SerializedDockview). Not user-editable. */
  tree: unknown;
  /** True for the built-in starter arrangements (Browser-only · Coding · …). */
  starter?: boolean;
}
