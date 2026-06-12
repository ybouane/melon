/**
 * Pane registry — maps each PaneKind (PLAN.md §8 content apps) to its React component. The
 * content area renders these inside the visual Dockview layout.
 */
import { PANE, type PaneComponents } from "@melon/layout";
import { ActivityPane } from "./ActivityPane.js";
import { AgentsPane } from "./AgentsPane.js";
import { EditorPane } from "./EditorPane.js";
import { FilesPane } from "./FilesPane.js";
import { GitPane } from "./GitPane.js";
import { NotesPane } from "./NotesPane.js";
import { ScreenshotPane } from "./ScreenshotPane.js";
import { VideoStudioPane } from "./VideoStudioPane.js";
import { SearchPane } from "./SearchPane.js";
import { TasksPane } from "./TasksPane.js";
import { TerminalPane } from "./TerminalPane.js";
import { BrowserPane, DocsPane, LogsPane, PreviewPane } from "./WebPanes.js";

export const PANE_COMPONENTS: PaneComponents = {
  [PANE.editor]: EditorPane,
  [PANE.terminal]: TerminalPane,
  [PANE.git]: GitPane,
  [PANE.files]: FilesPane,
  [PANE.agents]: AgentsPane,
  [PANE.notes]: NotesPane,
  [PANE.tasks]: TasksPane,
  [PANE.browser]: BrowserPane,
  [PANE.preview]: PreviewPane,
  [PANE.logs]: LogsPane,
  [PANE.docs]: DocsPane,
  [PANE.search]: SearchPane,
  [PANE.activity]: ActivityPane,
  [PANE.screenshot]: ScreenshotPane,
  [PANE.videostudio]: VideoStudioPane,
};
