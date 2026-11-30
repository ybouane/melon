/**
 * The Notes pane against a mocked Core, for screenshots and UI work: no Core, the real pane and client.
 * `?scene=tree|empty|loading|error|search|picker|confirm|split|narrow|nothing&theme=light|dark&accent=…`
 * (`npx vite -c vite.notes-fixture.config.ts`, or build it and serve the output).
 */
import { createRoot } from "react-dom/client";
import type { IDockviewPanelProps } from "dockview";
import { ClientProvider } from "@melon/client";
import type { NoteNode } from "@melon/types";
import "@melon/ui/tokens.css";
import "../../styles.css";
import { NotesPane } from "../../panes/NotesPane.js";
import { installMockCore } from "./mockCore.js";

const q = new URLSearchParams(location.search);
const scene = q.get("scene") ?? "tree";
document.documentElement.dataset.theme = q.get("theme") === "dark" ? "dark" : "light";
document.documentElement.style.setProperty("--accent", q.get("accent") ?? "hsl(152 52% 40%)");
const SPACE = "space_fixture";
try {
  localStorage.clear();
} catch {
  /* ignore */
}

const T = Date.now() - 86_400_000;
const n = (
  id: string,
  parentId: string | null,
  kind: "note" | "folder",
  title: string,
  icon: string | null,
  order: number,
): NoteNode => ({
  id,
  spaceId: SPACE,
  parentId,
  kind,
  title,
  icon,
  order,
  createdAt: T,
  updatedAt: T,
});

const ROADMAP = `Melon's notes are **pages**: write, link and organise them per Space. They sync to your phone, end-to-end encrypted.

## This week

- [x] Tree with folders and drag to move
- [x] Milkdown editor bound to Yjs
- [ ] Phone editor page
- [ ] Import the v1 notes

## Notes

> Keep the document the source of truth; Markdown is derived for search and export.

> [!TIP]
> Type \`/\` for blocks: to-dos, toggles, callouts, code and more.

Ship the editor first, then sync. See [the design doc](https://melon.surf/docs/notes) for the record format.

\`\`\`ts
const session = new NoteSession(host, noteId);
await session.open();
\`\`\`

| Part | Owner | State |
| --- | --- | --- |
| Core | notes module | building |
| Web tool | browser-chrome | review |

1. Open a note
2. Type \`/\` for blocks
3. Select text for the toolbar
`;

const nodes: NoteNode[] =
  scene === "empty"
    ? []
    : [
        n("n_roadmap", null, "note", "Roadmap", "🚀", 1),
        n("n_proj", null, "folder", "Projects", "📁", 2),
        n("n_notes", "n_proj", "note", "Notes v2 launch", "📝", 1),
        n("n_sync", "n_proj", "note", "Sync protocol", null, 2),
        n("n_design", "n_proj", "folder", "Design", null, 3),
        n("n_tokens", "n_design", "note", "Tokens and themes", "🎨", 1),
        n("n_meet", null, "folder", "Meetings", null, 3),
        n("n_standup", "n_meet", "note", "Standup, Monday", null, 1),
        n("n_untitled", null, "note", "", null, 4),
        n("n_reading", null, "note", "Reading list", "📚", 5),
        // An orphan (its folder is gone) and a loop: both show at the root.
        n("n_orphan", "n_missing", "note", "Recovered note", null, 6),
        n("n_loopa", "n_loopb", "folder", "Loop A", null, 7),
        n("n_loopb", "n_loopa", "folder", "Loop B", null, 1),
      ];

const seeds: Record<string, string> = {
  n_roadmap: ROADMAP,
  n_notes: "Launch checklist for **Notes v2**.\n\n- [ ] Release notes\n- [ ] Screenshots\n",
  n_reading: "1. *Local-first software* — Kleppmann et al.\n2. Yjs internals\n",
  n_untitled: "",
};

const mock = installMockCore({
  nodes,
  seeds,
  hang: scene === "loading" ? ["notes.tree"] : scene === "opening" ? ["notes.open"] : [],
  fail: scene === "error" ? ["notes.tree"] : scene === "openerror" ? ["notes.open"] : [],
});
(window as unknown as { __notesMock: unknown }).__notesMock = mock;

const expandAll = () =>
  localStorage.setItem(`melon.notes.expanded.${SPACE}`, JSON.stringify(["n_proj", "n_design", "n_meet"]));
if (scene !== "empty") expandAll();
if (!["nothing", "empty"].includes(scene)) {
  const open = q.get("note") ?? "n_roadmap";
  localStorage.setItem(`melon.notes.last.${SPACE}`, open);
}

const paneProps = { params: { spaceId: SPACE } } as unknown as IDockviewPanelProps;
const Pane = () => (
  <ClientProvider>
    <NotesPane {...paneProps} />
  </ClientProvider>
);

const root = document.getElementById("root")!;
if (scene === "narrow") root.style.width = "420px";
createRoot(root).render(
  scene === "split" ? (
    <div
      style={{ display: "grid", gridTemplateColumns: "1fr 1fr", height: "100%", gap: 1, background: "var(--border)" }}
    >
      <div style={{ position: "relative", overflow: "hidden" }}>
        <Pane />
      </div>
      <div style={{ position: "relative", overflow: "hidden" }}>
        <Pane />
      </div>
    </div>
  ) : (
    <Pane />
  ),
);

// Scenes that need a little driving once the pane has drawn.
const later = (ms: number, fn: () => void) => setTimeout(fn, ms);
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T & HTMLElement>(s);
if (scene === "search")
  later(600, () => {
    const input = $<HTMLInputElement>(".nt-search__input")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(input, q.get("q") ?? "sync");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
if (scene === "picker") later(1200, () => $(".nt-bigicon")?.click());
if (scene === "confirm")
  later(800, () => {
    const row = $('[data-id="n_proj"]')!;
    row.focus();
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", metaKey: true, bubbles: true }));
  });
if (scene === "rename")
  later(800, () => $('[data-id="n_sync"]')?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
if (scene === "split" || scene === "type")
  later(1800, () => {
    // Type into the first editor: the second shows it live (through the mock Core's notes.update).
    const pm = $(".ProseMirror")!;
    pm.focus();
    const sel = getSelection()!;
    sel.selectAllChildren(pm.querySelector("p")!);
    sel.collapseToEnd();
    document.execCommand("insertText", false, " Typed here, shows there.");
  });
if (scene === "slash")
  later(1800, () => {
    const pm = $(".ProseMirror")!;
    pm.focus();
    const last = [...pm.querySelectorAll("p")].at(-1)!;
    const sel = getSelection()!;
    sel.selectAllChildren(last);
    sel.collapseToEnd();
    document.execCommand("insertParagraph");
    document.execCommand("insertText", false, "/");
  });
if (scene === "toolbar")
  later(1800, () => {
    const pm = $(".ProseMirror")!;
    pm.focus();
    const p = pm.querySelector("p")!;
    const r = document.createRange();
    r.setStart(p.firstChild!, 0);
    r.setEnd(p.firstChild!, 13);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    pm.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
