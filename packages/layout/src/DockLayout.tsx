/**
 * DockLayout — the visual content area (PLAN.md §11). A thin wrapper over Dockview that gives
 * drag-to-split / drag-to-dock by direct manipulation and serializes the arrangement to JSON.
 * No layout markup; users arrange by hand, and the JSON is an implementation detail.
 */
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelProps } from "dockview";
import type { ReactNode } from "react";
import type { PaneSpec } from "./model.js";

export type PaneComponents = Record<string, (props: IDockviewPanelProps) => ReactNode>;

export function DockLayout(props: {
  components: PaneComponents;
  onReady: (api: DockviewApi) => void;
  /** Dockview theme class (matches our tokens, PLAN.md §4). */
  themeClass?: string;
}): ReactNode {
  return (
    <DockviewReact
      // dockview's typing wants FunctionComponent<IDockviewPanelProps>; our renderers match.
      components={props.components as never}
      onReady={(e: DockviewReadyEvent) => props.onReady(e.api)}
      className={props.themeClass ?? "dockview-theme-abyss"}
    />
  );
}

/** Add (or focus) a pane for a tab. Returns true if a new panel was created. */
export function openPane(api: DockviewApi, spec: PaneSpec): boolean {
  const existing = api.getPanel(spec.id);
  if (existing) {
    existing.api.setActive();
    return false;
  }
  api.addPanel({
    id: spec.id,
    component: spec.component,
    title: spec.title,
    params: spec.params ?? {},
  });
  return true;
}

export function closePane(api: DockviewApi, id: string): void {
  api.getPanel(id)?.api.close();
}

/** Serialize the current visual arrangement to JSON (Dockview's SerializedDockview). */
export function serializeLayout(api: DockviewApi): unknown {
  return api.toJSON();
}

/** Restore a previously-saved arrangement. Safe no-op on malformed input. */
export function restoreLayout(api: DockviewApi, tree: unknown): boolean {
  if (!tree || typeof tree !== "object") return false;
  try {
    api.fromJSON(tree as Parameters<DockviewApi["fromJSON"]>[0]);
    return true;
  } catch {
    return false;
  }
}
