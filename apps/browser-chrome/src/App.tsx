/**
 * The browser-chrome composition. Browser-first: a left sidebar (native
 * SwiftUI in production — here a dev-host stand-in), the content area (tabs, split visually),
 * and the right widget rail. Everything in the center is a tab.
 */
import type { ReactNode } from "react";
import { useConnected } from "@melon/client";
import { EmptyState } from "@melon/ui";
import { ContentArea } from "./content/ContentArea.js";
import { Omnibar } from "./chrome/Omnibar.js";
import { Sidebar } from "./chrome/Sidebar.js";
import { StatusBar } from "./chrome/StatusBar.js";
import { useApp } from "./store.js";
import { t } from "@melon/i18n";

export function App(): ReactNode {
  const connected = useConnected();
  const { spaces } = useApp();

  return (
    <div className="app-grid">
      <Sidebar />
      <div className="content">
        <Omnibar />
        {!connected ? (
          <EmptyState title={t("Connecting to the Core…")} hint={t("Start it with `pnpm dev:core` (ws://127.0.0.1:8787).")} />
        ) : spaces.length === 0 ? (
          <EmptyState
            title={t("No Spaces yet")}
            hint={t("Create one from the sidebar — a Space is a project (usually a folder).")}
          />
        ) : (
          <ContentArea />
        )}
        <StatusBar />
      </div>
    </div>
  );
}
