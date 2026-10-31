/**
 * Sidebar — navigation (PLAN.md §5). The Arc-style tab list + switchers + Space switcher at
 * the bottom (Space = project, so this is the project switcher). NATIVE SwiftUI in production
 * (§4); this web version is the dev-host stand-in so the content area can be driven in a
 * browser.
 */
import { useState, type ReactNode } from "react";
import { StatusDot, type AmbientKind } from "@melon/ui";
import { PANE } from "@melon/layout";
import { useApp, type AppTab } from "../store.js";

type Switcher = "tabs" | "files" | "git" | "agents" | "search";

const TOOL_TABS: { kind: keyof typeof PANE; label: string }[] = [
  { kind: "files", label: "Files" },
  { kind: "git", label: "Git" },
  { kind: "agents", label: "Agents" },
  { kind: "terminal", label: "Terminal" },
  { kind: "notes", label: "Notes" },
  { kind: "tasks", label: "Tasks" },
];

export function Sidebar(): ReactNode {
  const {
    spaces,
    activeSpace,
    activeSpaceId,
    setActiveSpace,
    tabs,
    activeTabId,
    openTab,
    closeTab,
    setActiveTab,
    createSpace,
  } = useApp();
  const [switcher, setSwitcher] = useState<Switcher>("tabs");

  const newSpace = async () => {
    const name = window.prompt("Space name?");
    if (!name) return;
    const folder = window.prompt("Project folder path (blank for a browse Space):") || undefined;
    await createSpace(name, folder);
  };

  const openTool = (kind: keyof typeof PANE, label: string) =>
    openTab({ id: `tool:${kind}`, component: PANE[kind], title: label } satisfies AppTab);

  return (
    <div className="sidebar is-native-note" title="Native SwiftUI in production (§4)">
      <div className="switcher">
        {(["tabs", "files", "git", "agents", "search"] as Switcher[]).map((s) => (
          <button key={s} className={switcher === s ? "active" : ""} onClick={() => setSwitcher(s)}>
            {s[0]!.toUpperCase() + s.slice(1)}
          </button>
        ))}
      </div>

      <div className="tablist">
        {switcher === "tabs" && (
          <>
            <div className="muted" style={{ fontSize: 10, padding: "4px 8px" }}>
              OPEN TABS
            </div>
            {tabs.length === 0 && (
              <div className="muted" style={{ padding: 8, fontSize: 11 }}>
                No tabs open
              </div>
            )}
            {tabs.map((t) => (
              <div
                key={t.id}
                className={`tab-row ${activeTabId === t.id ? "active" : ""}`}
                onClick={() => setActiveTab(t.id)}
              >
                <span>{t.title}</span>
                <span
                  className="close"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(t.id);
                  }}
                >
                  ✕
                </span>
              </div>
            ))}
            <div className="muted" style={{ fontSize: 10, padding: "10px 8px 4px" }}>
              WORKSPACE
            </div>
            {activeSpace?.folder ? (
              TOOL_TABS.map((t) => (
                <div key={t.kind} className="tab-row" onClick={() => openTool(t.kind, t.label)}>
                  <span>＋ {t.label}</span>
                </div>
              ))
            ) : (
              <div className="muted" style={{ padding: 8, fontSize: 11 }}>
                Browse Space (no folder) — web tabs only
              </div>
            )}
          </>
        )}
        {switcher !== "tabs" && (
          <div className="muted" style={{ padding: 8, fontSize: 11 }}>
            Open the {switcher} pane:
            <div className="tab-row" onClick={() => openTool(switcher as keyof typeof PANE, switcher)}>
              ＋ {switcher[0]!.toUpperCase() + switcher.slice(1)} pane
            </div>
          </div>
        )}
      </div>

      <div className="spaces">
        {spaces.map((s) => (
          <div
            key={s.id}
            className={`space-icon ${activeSpaceId === s.id ? "active" : ""}`}
            title={s.name + (s.folder ? ` — ${s.folder.path}` : " (browse)")}
            onClick={() => setActiveSpace(s.id)}
          >
            {s.icon ?? s.name.slice(0, 1).toUpperCase()}
            <span className="badge">
              <StatusDot status={"idle" as AmbientKind} />
            </span>
          </div>
        ))}
        <div className="space-icon" title="New Space" onClick={newSpace}>
          ＋
        </div>
      </div>
    </div>
  );
}
