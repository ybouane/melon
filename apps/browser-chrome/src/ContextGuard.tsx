/**
 * Locks down browser-chrome behaviours inside a TOOL surface (the screenshot studio, terminal, editor,
 * …): the native right-click menu (Inspect Element / Reload / Back …) is suppressed everywhere, and a
 * minimal editing menu (Cut · Copy · Paste · Select All) is shown ONLY when right-clicking a text field.
 * Mounted by SinglePane so every tool tab/modal gets it; normal web pages are unaffected.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

interface MenuState { x: number; y: number; el: HTMLElement; kind: "editable" | "terminal" }
// A terminal pane exposes these (window.__melonTerm) so the shared tool context menu can drive xterm —
// whose selection lives on a canvas, not the DOM, so document.execCommand can't reach it.
declare global {
  interface Window {
    __melonTerm?: { hasSelection(): boolean; copy(): void; paste(): void; selectAll(): void; clear(): void };
  }
}
const EDITABLE = "input:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled]), [contenteditable=''], [contenteditable=true]";

export function ContextGuard(): ReactNode {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      e.preventDefault(); // kill the engine's page context menu (no Inspect/Reload in tools)
      const target = e.target as HTMLElement | null;
      const term = target?.closest(".xterm") as HTMLElement | null;
      const editable = target?.closest(EDITABLE) as HTMLElement | null;
      if (term && window.__melonTerm) setMenu({ x: e.clientX, y: e.clientY, el: term, kind: "terminal" });
      else if (editable) setMenu({ x: e.clientX, y: e.clientY, el: editable, kind: "editable" });
      else setMenu(null);
    };
    const dismiss = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    document.addEventListener("contextmenu", onCtx, true);
    document.addEventListener("mousedown", dismiss, true);
    window.addEventListener("blur", () => setMenu(null));
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("contextmenu", onCtx, true);
      document.removeEventListener("mousedown", dismiss, true);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  if (!menu) return null;
  const el = menu.el;
  const hasSelection = "selectionStart" in el && (el as HTMLInputElement).selectionStart !== (el as HTMLInputElement).selectionEnd;

  const run = (fn: () => unknown) => { el.focus(); void fn(); setMenu(null); };
  const selectAll = () => {
    if (typeof (el as HTMLInputElement).select === "function") (el as HTMLInputElement).select();
    else document.execCommand("selectAll");
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      document.execCommand("insertText", false, text);
    } catch {
      document.execCommand("paste");
    }
  };

  const term = window.__melonTerm;
  const item = (label: string, key: string, enabled: boolean, fn: () => unknown) => (
    <button disabled={!enabled} onClick={() => run(fn)}>{label}<span className="ctx-key">{key}</span></button>
  );
  return (
    <div
      ref={ref}
      className="ctx-menu mln-scroll"
      style={{ left: Math.min(menu.x, window.innerWidth - 190), top: Math.min(menu.y, window.innerHeight - 170) }}
    >
      <style>{CSS}</style>
      {menu.kind === "terminal" && term ? (
        <>
          {item("Copy", "⌘C", term.hasSelection(), () => term.copy())}
          {item("Paste", "⌘V", true, () => term.paste())}
          {item("Select All", "⌘A", true, () => term.selectAll())}
          <div className="ctx-sep" />
          {item("Clear", "⌘K", true, () => term.clear())}
        </>
      ) : (
        <>
          {item("Cut", "⌘X", hasSelection, () => document.execCommand("cut"))}
          {item("Copy", "⌘C", hasSelection, () => document.execCommand("copy"))}
          {item("Paste", "⌘V", true, paste)}
          <div className="ctx-sep" />
          {item("Select All", "⌘A", true, selectAll)}
        </>
      )}
    </div>
  );
}

const CSS = `
.ctx-menu{position:fixed;z-index:99999;min-width:178px;background:var(--bg-raised);border:1px solid var(--border);
  border-radius:10px;box-shadow:var(--shadow-lg);padding:5px;font:13px/1 var(--font-ui)}
.ctx-menu button{display:flex;align-items:center;justify-content:space-between;gap:18px;width:100%;text-align:left;
  padding:7px 10px;border:0;background:transparent;color:var(--text);border-radius:7px;cursor:pointer}
.ctx-menu button:hover:not(:disabled){background:var(--bg-hover)}
.ctx-menu button:disabled{opacity:.4;cursor:default}
.ctx-key{color:var(--text-muted);font-size:12px}
.ctx-sep{height:1px;background:var(--border-subtle);margin:5px 6px}
`;
