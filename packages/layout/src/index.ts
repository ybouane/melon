/**
 * @commander/layout — the visual layout (PLAN.md §11): a Dockview binding for drag-to-split
 * content panes + JSON serialization. No authoring language; arrange by hand.
 */
export { PANE, STARTER_ARRANGEMENTS, type PaneKind, type PaneSpec, type StarterName } from "./model.js";
export {
  DockLayout,
  openPane,
  closePane,
  serializeLayout,
  restoreLayout,
  type PaneComponents,
} from "./DockLayout.js";
