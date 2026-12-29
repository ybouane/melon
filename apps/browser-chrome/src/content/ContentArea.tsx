/**
 * ContentArea. The visual content area: tabs rendered as Dockview
 * panes, split/arranged by direct manipulation. Reconciles the active Space's tabs into the
 * layout and persists arrangements to the Core (visual-only; no markup).
 */
import { useCallback, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import type { DockviewApi } from "dockview";
import { DockLayout, openPane, type PaneComponents } from "@melon/layout";
import { useClient } from "@melon/client";
import { useApp } from "../store.js";
import { PANE_COMPONENTS } from "../panes/index.js";
import { t as tr } from "@melon/i18n";

export function ContentArea(): ReactNode {
  const { tabs, activeTabId, activeSpaceId, closeTab, activeSpace } = useApp();
  const client = useClient();
  const apiRef = useRef<DockviewApi | null>(null);
  const removingProgrammatically = useRef(false);

  const onReady = useCallback(
    (api: DockviewApi) => {
      apiRef.current = api;
      api.onDidRemovePanel((panel) => {
        if (!removingProgrammatically.current) closeTab(panel.id);
      });
      // Persist the visual arrangement whenever the user drags/splits/resizes.
      api.onDidLayoutChange(() => {
        if (!activeSpaceId) return;
        const tree = api.toJSON();
        void client.call("spaces.saveLayout", { id: activeSpaceId, name: "default", tree }).catch(() => {});
      });
    },
    [client, activeSpaceId, closeTab],
  );

  // Reconcile the active Space's tabs into the Dockview layout.
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    const desired = new Map(tabs.map((t) => [t.id, t]));

    removingProgrammatically.current = true;
    for (const panel of api.panels) {
      if (!desired.has(panel.id)) panel.api.close();
    }
    removingProgrammatically.current = false;

    for (const t of tabs) {
      if (!api.getPanel(t.id)) {
        openPane(api, {
          id: t.id,
          component: t.component,
          title: t.title,
          params: { ...t.params, spaceId: activeSpaceId },
        });
      }
    }
    if (activeTabId) api.getPanel(activeTabId)?.api.setActive();
  }, [tabs, activeTabId, activeSpaceId]);

  return (
    <div className="dock-host">
      <DockLayout components={PANE_COMPONENTS as PaneComponents} onReady={onReady} themeClass="dockview-theme-abyss" />
      {tabs.length === 0 && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            pointerEvents: "none",
            color: "var(--text-faint)",
          }}
        >
          <div style={{ textAlign: "center" }}>
            <div style={{ fontSize: 14 }}>{activeSpace?.name}</div>
            <div style={{ fontSize: 12 }}>{tr("Open a tab from the sidebar, or type in the omnibar. Drag tabs to split.")}</div>
          </div>
        </div>
      )}
    </div>
  );
}
