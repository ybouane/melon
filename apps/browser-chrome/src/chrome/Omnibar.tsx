/**
 * Omnibar — one box for navigate / search / open-file / commands. Smart routing:
 * URL → web tab, `@` → fuzzy open file, `#`/`find:` → content search, `>` → command palette,
 * else web search. ⌘K/⌘T focus it.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useClient } from "@melon/client";
import { PANE, type PaneKind } from "@melon/layout";
import { useApp } from "../store.js";
import { toggleTheme } from "../theme.js";
import { t } from "@melon/i18n";

interface Command {
  id: string;
  label: string;
  run: () => void;
}

function looksLikeUrl(s: string): boolean {
  return /^https?:\/\//.test(s) || /^[\w-]+(\.[\w-]+)+(\/|$)/.test(s);
}

export function Omnibar(): ReactNode {
  const { openTab, activeSpace, activeSpaceId } = useApp();
  const client = useClient();
  const [value, setValue] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "t")) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const openPane = (kind: PaneKind, title: string) => openTab({ id: `tool:${kind}`, component: kind, title });

  // Command registry for the `>` palette (§6B verb palette).
  const commands = useMemo<Command[]>(() => {
    const panes: [PaneKind, string][] = [
      [PANE.files, t("Files")],
      [PANE.git, "Git"],
      [PANE.agents, t("Agents")],
      [PANE.terminal, t("Terminal")],
      [PANE.notes, t("Notes")],
      [PANE.tasks, t("Tasks")],
      [PANE.search, t("Search")],
      [PANE.activity, t("Activity")],
      [PANE.docs, t("Docs")],
      [PANE.preview, t("Preview")],
      [PANE.logs, t("Logs")],
    ];
    return [
      ...panes.map(([k, label]) => ({ id: `open:${k}`, label: t("Open {label}", { label }), run: () => openPane(k, label) })),
      { id: "theme", label: t("Toggle light/dark theme"), run: () => toggleTheme() },
      { id: "reload", label: t("Reload window"), run: () => location.reload() },
    ];
  }, [openTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const palette = value.startsWith(">");
  const matches = useMemo(() => {
    if (!palette) return [];
    const q = value.slice(1).trim().toLowerCase();
    return commands.filter((c) => c.label.toLowerCase().includes(q)).slice(0, 8);
  }, [palette, value, commands]);
  useEffect(() => setSel(0), [value]);

  const submit = () => {
    const q = value.trim();
    if (!q) return;
    if (palette) {
      matches[sel]?.run();
    } else if (q.startsWith("@")) {
      const term = q.slice(1).trim();
      if (activeSpaceId) {
        void client
          .call("search.files", { spaceId: activeSpaceId, query: term, limit: 1 })
          .then((files) => {
            const path = files[0] ?? term;
            openTab({
              id: `file:${path}`,
              component: PANE.editor,
              title: path.split("/").pop() ?? path,
              params: { path },
            });
          })
          .catch(() => {});
      }
    } else if (q.startsWith("#") || q.startsWith("find:")) {
      const term = q
        .replace(/^find:/, "")
        .replace(/^#/, "")
        .trim();
      openTab({ id: `tool:${PANE.search}`, component: PANE.search, title: t("Search"), params: { query: term } });
    } else if (q.startsWith("!")) {
      openTab({
        id: `tool:${PANE.terminal}`,
        component: PANE.terminal,
        title: t("Terminal"),
        params: { command: q.slice(1).trim() },
      });
    } else if (looksLikeUrl(q)) {
      const url = q.startsWith("http") ? q : `https://${q}`;
      openTab({ id: `web:${url}`, component: PANE.browser, title: q, params: { url } });
    } else {
      const url = `https://www.google.com/search?q=${encodeURIComponent(q)}`;
      openTab({ id: `web:${url}`, component: PANE.browser, title: q, params: { url } });
    }
    setValue("");
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (palette && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setSel((s) => Math.max(0, Math.min(matches.length - 1, s + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      submit();
    } else if (e.key === "Escape") {
      setValue("");
    }
  };

  return (
    <div className="omnibar">
      <span className="muted" style={{ fontSize: 11 }}>
        {activeSpace?.name ?? "—"}
      </span>
      <div style={{ position: "relative", flex: 1 }}>
        <input
          ref={inputRef}
          value={value}
          placeholder={t("Search, URL, @file, !command, #find, >actions  (⌘K)")}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={onKeyDown}
          style={{ width: "100%" }}
        />
        {palette && matches.length > 0 && (
          <div className="omnibar-dropdown">
            {matches.map((c, i) => (
              <div
                key={c.id}
                className={`omnibar-item ${i === sel ? "active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  c.run();
                  setValue("");
                }}
              >
                {c.label}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
