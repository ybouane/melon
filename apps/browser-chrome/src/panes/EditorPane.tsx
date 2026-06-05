/**
 * Editor pane — Monaco, the flagship editing surface (PLAN.md §9.1). Files open as tabs like
 * web pages (§17). Loads via fs.read, saves via fs.write (⌘S or the Save button).
 */
import Editor, { type OnMount } from "@monaco-editor/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient } from "@commander/client";
import { Button, Toolbar } from "@commander/ui";
import { languageForPath, paneParams } from "./util.js";

export function EditorPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, path, line } = paneParams(props);
  const [value, setValue] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!spaceId || !path) return;
    client
      .call("fs.read", { spaceId, path })
      .then((r) => { setValue(r.content); setDirty(false); setError(null); })
      .catch((e) => setError(String(e)));
  }, [client, spaceId, path]);

  const save = async () => {
    if (!spaceId || !path) return;
    try {
      await client.call("fs.write", { spaceId, path, content: valueRef.current });
      setDirty(false);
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

  return (
    <div className="pane">
      <Toolbar>
        <span className="mono" style={{ fontSize: 11 }}>{path}{dirty ? " •" : ""}</span>
        <span style={{ marginLeft: "auto" }} />
        <Button variant="primary" onClick={save} disabled={!dirty}>Save</Button>
      </Toolbar>
      <div className="pane-body">
        {error ? (
          <div className="muted" style={{ padding: 12 }}>{error}</div>
        ) : (
          <Editor
            theme="vs-dark"
            language={languageForPath(path)}
            value={value}
            onChange={(v) => { setValue(v ?? ""); setDirty(true); }}
            onMount={onMount}
            options={{ fontSize: 13, minimap: { enabled: false }, automaticLayout: true, scrollBeyondLastLine: false }}
          />
        )}
      </div>
    </div>
  );
}
