/**
 * The note editor page Melon Mobile bundles (docs/NOTES.md §7.2): only the shared editor, a WebKit-bridge `NoteHost`,
 * and no network at all (it runs from a file:// URL inside the app; the app stores and syncs the note).
 *
 * page → app  `window.webkit.messageHandlers.notes.postMessage(msg)`:
 *   {type:"ready"} · {type:"update", noteId, update} · {type:"markdown", noteId, markdown}
 *   {type:"snapshot", noteId, state} · {type:"openLink", url}
 * app → page  `window.melonNotes.load({noteId, updates, seed?, editable, theme, accent?})`, `.remote([b64…])`,
 *   `.snapshot()`.
 */
import { createRef, useMemo } from "react";
import { createRoot } from "react-dom/client";
import * as Y from "yjs";
import "@melon/ui/tokens.css";
import { toolAccent } from "../../accent.js";
import { fromB64, isEmptyUpdate, toB64 } from "../b64.js";
import { NoteEditor, type NoteEditorHandle } from "../NoteEditor.js";
import type { NoteHost } from "../session.js";
import "./mobile.css";

export interface LoadParams {
  noteId: string;
  updates: string[];
  seed?: string;
  editable?: boolean;
  theme?: "light" | "dark";
  accent?: string;
}

type Msg =
  | { type: "ready" }
  | { type: "update"; noteId: string; update: string }
  | { type: "markdown"; noteId: string; markdown: string }
  | { type: "snapshot"; noteId: string; state: string }
  | { type: "openLink"; url: string };

declare global {
  interface Window {
    webkit?: { messageHandlers?: { notes?: { postMessage(m: unknown): void } } };
    melonNotes?: { load(p: LoadParams): void; remote(updates: string[]): void; snapshot(): void };
  }
}

function post(m: Msg): void {
  const h = window.webkit?.messageHandlers?.notes;
  if (h) h.postMessage(m);
  // Outside the app (a desktop browser, tests): a DOM event to listen to instead.
  else window.dispatchEvent(new CustomEvent("melon-notes-out", { detail: m }));
}

const listeners = new Set<(u: string) => void>();
let current: LoadParams | null = null;
const editor = createRef<NoteEditorHandle>();

function mergedState(updates: string[]): string {
  const parts = updates.filter((u) => u && !isEmptyUpdate(u)).map(fromB64);
  if (!parts.length) return "";
  return toB64(parts.length === 1 ? parts[0]! : Y.mergeUpdates(parts));
}

function bridgeHost(p: LoadParams): NoteHost {
  return {
    async open() {
      const state = mergedState(p.updates);
      return p.seed ? { state, seed: p.seed } : { state };
    },
    push(update, markdown) {
      if (!isEmptyUpdate(update)) post({ type: "update", noteId: p.noteId, update });
      if (markdown !== undefined) post({ type: "markdown", noteId: p.noteId, markdown });
    },
    onRemote(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    openLink(url) {
      post({ type: "openLink", url });
    },
  };
}

function Page(props: { params: LoadParams }) {
  const p = props.params;
  const host = useMemo(() => bridgeHost(p), [p]);
  return (
    <div className="nm-page">
      <NoteEditor
        key={p.noteId}
        ref={editor}
        host={host}
        noteId={p.noteId}
        theme={p.theme === "dark" ? "dark" : "light"}
        editable={p.editable !== false}
        touch={matchMedia("(pointer: coarse)").matches || /iPhone|iPad/.test(navigator.userAgent)}
      />
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);

window.melonNotes = {
  load(p) {
    current = { ...p, updates: [...(p.updates ?? [])] };
    const html = document.documentElement;
    html.dataset.theme = p.theme === "dark" ? "dark" : "light";
    const accent = toolAccent(p.accent);
    if (accent) html.style.setProperty("--accent", accent);
    else html.style.removeProperty("--accent");
    root.render(<Page params={current} />);
  },
  remote(updates) {
    for (const u of updates ?? []) {
      if (!u) continue;
      current?.updates.push(u); // a later snapshot() before the editor is up still includes it
      for (const l of listeners) l(u);
    }
  },
  snapshot() {
    if (!current) return;
    const state = editor.current?.snapshot() ?? mergedState(current.updates);
    post({ type: "snapshot", noteId: current.noteId, state });
  },
};

// Leaving the app or the note: push what's pending now.
const flush = () => void editor.current?.flush();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flush();
});
window.addEventListener("pagehide", flush);

post({ type: "ready" });
