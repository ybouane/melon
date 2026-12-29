/**
 * Right widget rail — the second fixed chrome element. Thin status tiles
 * (Agents · Git · Tasks · Notifications) that reflect cross-Space activity and expand into the
 * Activity view. Native SwiftUI in production; dev-host stand-in here.
 */
import { useEffect, useState, type ReactNode } from "react";
import { useClient, useCoreEvent } from "@melon/client";
import { PANE } from "@melon/layout";
import type { ActivitySnapshot } from "@melon/types";
import { useApp } from "../store.js";
import { getTheme, toggleTheme, type Theme } from "../theme.js";
import { t } from "@melon/i18n";

export function RightRail(): ReactNode {
  const client = useClient();
  const { openTab } = useApp();
  const [snap, setSnap] = useState<ActivitySnapshot | null>(null);
  const [theme, setTheme] = useState<Theme>(getTheme());
  const openActivity = () => openTab({ id: `tool:${PANE.activity}`, component: PANE.activity, title: t("Activity") });

  const refresh = () =>
    client
      .call("activity.snapshot", {})
      .then(setSnap)
      .catch(() => {});
  useEffect(() => {
    void refresh();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useCoreEvent("activity.updated", (p) => setSnap(p.snapshot));

  const running = snap?.agents.filter((a) => a.state === "running" || a.state === "thinking").length ?? 0;
  const needs = snap?.agents.filter((a) => a.state === "waiting" || a.state === "error").length ?? 0;
  const terms = snap?.terminals.length ?? 0;

  return (
    <div className="rail">
      <div className="rail-widget" title={t("Agents — open Activity")} onClick={openActivity}>
        <div className="count">{running}</div>{t("Agents")}</div>
      <div className="rail-widget" title={t("Needs you — open Activity")} onClick={openActivity}>
        <div className="count" style={{ color: needs ? "var(--status-needs)" : undefined }}>
          {needs}
        </div>{t("Needs")}</div>
      <div className="rail-widget" title={t("Terminals")}>
        <div className="count">{terms}</div>{t("Term")}</div>
      <div
        className="rail-widget"
        title="Git"
        onClick={() => openTab({ id: `tool:${PANE.git}`, component: PANE.git, title: "Git" })}
      >
        ⎇<br />
        Git
      </div>
      <div
        className="rail-widget"
        title={t("Tasks")}
        onClick={() => openTab({ id: `tool:${PANE.tasks}`, component: PANE.tasks, title: t("Tasks") })}
      >
        ☐<br />{t("Tasks")}</div>
      <div style={{ flex: 1 }} />
      <div className="rail-widget" title={t("Toggle light/dark theme")} onClick={() => setTheme(toggleTheme())}>
        {theme === "dark" ? "☾" : "☀"}
      </div>
    </div>
  );
}
