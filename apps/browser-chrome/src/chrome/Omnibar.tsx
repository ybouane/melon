/**
 * Omnibar (PLAN.md §6B). One box for navigate / search / open-file / commands. Smart routing:
 * URL → web tab, `@` → open file, `!` → terminal, `>` → command, else web search. In
 * production the omnibar is native SwiftUI overlay; this drives the same intents in dev.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useClient } from "@commander/client";
import { PANE } from "@commander/layout";
import { useApp } from "../store.js";

function looksLikeUrl(s: string): boolean {
  return /^https?:\/\//.test(s) || /^[\w-]+(\.[\w-]+)+(\/|$)/.test(s);
}

export function Omnibar(): ReactNode {
  const { openTab, activeSpace, activeSpaceId } = useApp();
  const client = useClient();
  const [value, setValue] = useState("");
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

  const submit = () => {
    const q = value.trim();
    if (!q) return;
    if (q.startsWith("@")) {
      // Fuzzy file open (VS Code Quick Open): ripgrep --files + fuzzy in the Core.
      const term = q.slice(1).trim();
      if (activeSpaceId) {
        void client
          .call("search.files", { spaceId: activeSpaceId, query: term, limit: 1 })
          .then((files) => {
            const path = files[0] ?? term;
            openTab({ id: `file:${path}`, component: PANE.editor, title: path.split("/").pop() ?? path, params: { path } });
          })
          .catch(() => {});
      }
    } else if (q.startsWith("#") || q.startsWith("find:")) {
      // Content search → open the Search pane seeded with the query.
      const term = q.replace(/^find:/, "").replace(/^#/, "").trim();
      openTab({ id: `tool:${PANE.search}`, component: PANE.search, title: "Search", params: { query: term } });
    } else if (q.startsWith("!")) {
      openTab({ id: `tool:${PANE.terminal}`, component: PANE.terminal, title: "Terminal", params: { command: q.slice(1).trim() } });
    } else if (q.startsWith(">")) {
      // command palette (minimal): map a couple verbs to panes
      const verb = q.slice(1).trim().toLowerCase();
      const kind = verb.includes("commit") || verb.includes("git") ? PANE.git : verb.includes("note") ? PANE.notes : PANE.tasks;
      openTab({ id: `tool:${kind}`, component: kind, title: kind });
    } else if (looksLikeUrl(q)) {
      const url = q.startsWith("http") ? q : `https://${q}`;
      openTab({ id: `web:${url}`, component: PANE.browser, title: q, params: { url } });
    } else {
      const url = `https://www.google.com/search?q=${encodeURIComponent(q)}`;
      openTab({ id: `web:${url}`, component: PANE.browser, title: q, params: { url } });
    }
    setValue("");
  };

  return (
    <div className="omnibar">
      <span className="muted" style={{ fontSize: 11 }}>{activeSpace?.name ?? "—"}</span>
      <input
        ref={inputRef}
        value={value}
        placeholder="Search, enter a URL, @file, !command, >action  (⌘K)"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && submit()}
      />
    </div>
  );
}
