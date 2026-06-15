/**
 * Editor pane — Monaco, the flagship editing surface (PLAN.md §9.1). Files open as tabs like web pages
 * (§17). Loads via fs.read, saves via fs.write (⌘S / Save). Tracks a saved/dirty state (a dot in the
 * toolbar AND the tab title/window title), a language override, a confirm-on-close when dirty, and
 * new-file creation. Undoing back to the saved content clears the dirty flag (content is compared to the
 * last saved snapshot, so undo-to-saved is detected for free).
 */
import Editor, { type OnMount } from "@monaco-editor/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@melon/client";
import { Button, Toolbar } from "@melon/ui";
import { languageForPath, paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";

// A curated set of Monaco language ids for the picker (the detected one is added if missing).
const LANGS = [
  "plaintext", "typescript", "javascript", "json", "html", "css", "scss", "markdown",
  "python", "rust", "go", "c", "cpp", "java", "ruby", "php", "shell", "yaml", "toml",
  "xml", "sql", "swift", "kotlin", "dockerfile",
];

export function EditorPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, path, line } = paneParams(props);
  const [value, setValue] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lang, setLang] = useState<string>(() => (path ? languageForPath(path) : "plaintext"));
  const valueRef = useRef(value);
  valueRef.current = value;
  const savedRef = useRef("");   // last saved/loaded content — dirty = current !== saved

  const filename = path ? path.split("/").pop() || path : "Editor";

  useEffect(() => {
    if (!spaceId || !path) return;
    setLang(languageForPath(path));
    client
      .call("fs.read", { spaceId, path })
      .then((r) => { setValue(r.content); savedRef.current = r.content; setDirty(false); setError(null); })
      .catch((e) => setError(String(e)));
  }, [client, spaceId, path]);

  // Reflect the saved/dirty state in the tab title (sidebar) + window title with a leading dot, and a
  // global the native shell reads to confirm-before-close (window.__melonDirty).
  useEffect(() => {
    document.title = (dirty ? "• " : "") + filename;
    (window as unknown as { __melonDirty?: boolean }).__melonDirty = dirty;
  }, [dirty, filename]);

  // Confirm before navigating/closing away with unsaved changes (the engine surfaces the beforeunload
  // dialog). Covers ⌘W / window close / reload.
  useEffect(() => {
    const h = (e: BeforeUnloadEvent) => { if (dirty) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const save = async () => {
    if (!spaceId || !path) return;
    try {
      await client.call("fs.write", { spaceId, path, content: valueRef.current });
      savedRef.current = valueRef.current;
      setDirty(false);
    } catch (e) {
      setError(String(e));
    }
  };

  const newFile = async () => {
    const name = window.prompt("New file — path relative to the project root:", "");
    const rel = name?.trim();
    if (!rel || !spaceId) return;
    try {
      await client.call("fs.write", { spaceId, path: rel, content: "" });
      window.open(toolURL("editor", { spaceId, path: rel }), "_blank");
    } catch (e) {
      setError(String(e));
    }
  };

  const onMount: OnMount = (editor, monaco) => {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void save());
    if (line && line > 0) {
      editor.revealLineInCenter(line);
      editor.setPosition({ lineNumber: line, column: 1 });
    }
  };

  if (!spaceId || !path) return <div className="pane"><div className="muted" style={{ padding: 12 }}>No file.</div></div>;

  const langs = LANGS.includes(lang) ? LANGS : [lang, ...LANGS];

  return (
    <div className="pane">
      <Toolbar>
        <span className="mono" style={{ fontSize: 11 }} title={path}>{filename}{dirty ? " •" : ""}</span>
        <span style={{ marginLeft: "auto" }} />
        <select
          value={lang}
          onChange={(e) => setLang(e.target.value)}
          title="Syntax language"
          style={{ background: "var(--bg-raised,#202126)", color: "var(--text,#e6e7ea)", border: "1px solid var(--border,#34353a)", borderRadius: 7, fontSize: 12, padding: "4px 6px" }}
        >
          {langs.map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
        <Button onClick={newFile}>New File</Button>
        <Button variant="primary" onClick={save} disabled={!dirty}>Save</Button>
      </Toolbar>
      <div className="pane-body">
        {error ? (
          <div className="muted" style={{ padding: 12 }}>{error}</div>
        ) : (
          <Editor
            theme="vs-dark"
            language={lang}
            value={value}
            onChange={(v) => { const nv = v ?? ""; setValue(nv); setDirty(nv !== savedRef.current); }}
            onMount={onMount}
            options={{ fontSize: 13, minimap: { enabled: false }, automaticLayout: true, scrollBeyondLastLine: false }}
          />
        )}
      </div>
    </div>
  );
}
