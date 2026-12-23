/**
 * Pane registry — maps each PaneKind to its React component. The
 * content area renders these inside the visual Dockview layout.
 *
 * Each pane's code loads when it is first shown: a tool tab is a page of its own, and used to read every tool's.
 */
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { PANE, type PaneComponents } from "@melon/layout";

type Pane = ComponentType<IDockviewPanelProps>;

/** Its files couldn't be read (Melon was updated under an open page): say so, rather than leave the tab blank. */
function LoadFailed(): ReactNode {
  return (
    <div
      role="alert"
      style={{
        flex: 1,
        display: "grid",
        placeContent: "center",
        justifyItems: "center",
        gap: 12,
        color: "var(--text-dim)",
      }}
    >
      This tool couldn't be loaded.
      <button type="button" className="btn" onClick={() => location.reload()}>
        Reload
      </button>
    </div>
  );
}

export function pane(load: () => Promise<Pane>, retryMs = 600): (props: IDockviewPanelProps) => ReactNode {
  const Body = lazy(async () => ({
    default: await load()
      .catch(() => new Promise((r) => setTimeout(r, retryMs)).then(load))
      .catch((): Pane => LoadFailed),
  }));
  return function LoadedPane(props) {
    return (
      <Suspense fallback={null}>
        <Body {...props} />
      </Suspense>
    );
  };
}

export const PANE_COMPONENTS: PaneComponents = {
  [PANE.editor]: pane(() => import("./EditorPane.js").then((m) => m.EditorPane)),
  [PANE.terminal]: pane(() => import("./TerminalPane.js").then((m) => m.TerminalPane)),
  [PANE.git]: pane(() => import("./GitPane.js").then((m) => m.GitPane)),
  [PANE.files]: pane(() => import("./FilesPane.js").then((m) => m.FilesPane)),
  [PANE.agents]: pane(() => import("./AgentsPane.js").then((m) => m.AgentsPane)),
  [PANE.notes]: pane(() => import("./NotesPane.js").then((m) => m.NotesPane)),
  [PANE.tasks]: pane(() => import("./TasksPane.js").then((m) => m.TasksPane)),
  [PANE.browser]: pane(() => import("./WebPanes.js").then((m) => m.BrowserPane)),
  [PANE.preview]: pane(() => import("./WebPanes.js").then((m) => m.PreviewPane)),
  [PANE.logs]: pane(() => import("./WebPanes.js").then((m) => m.LogsPane)),
  [PANE.docs]: pane(() => import("./WebPanes.js").then((m) => m.DocsPane)),
  [PANE.search]: pane(() => import("./SearchPane.js").then((m) => m.SearchPane)),
  [PANE.activity]: pane(() => import("./ActivityPane.js").then((m) => m.ActivityPane)),
  [PANE.screenshot]: pane(() => import("./ScreenshotPane.js").then((m) => m.ScreenshotPane)),
  [PANE.videostudio]: pane(() => import("./VideoStudioPane.js").then((m) => m.VideoStudioPane)),
};
