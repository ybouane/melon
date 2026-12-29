/**
 * The "/" menu (docs/NOTES.md §5.1), Notion-like: type `/` at the start of a line or after a space, then a few
 * letters ("todo", "check", "h2", "toggle"…) to filter; ↑/↓ move, Return or Tab turns the block into the choice,
 * Escape closes. It also opens from the block handle's +. It replaces Crepe's slash menu, which only matched labels
 * and never opened inside a list.
 */
import type { Ctx } from "@milkdown/kit/ctx";
import { imageBlockSchema } from "@milkdown/kit/component/image-block";
import { commandsCtx } from "@milkdown/kit/core";
import { addBlockTypeCommand, selectTextNearPosCommand } from "@milkdown/kit/preset/commonmark";
import { createTable } from "@milkdown/kit/preset/gfm";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@milkdown/kit/prose/state";
import { ReplaceStep } from "@milkdown/kit/prose/transform";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { currentBlockKind, toggleTodo, turnInto, type BlockKind } from "./blockCommands.js";
import { t } from "@melon/i18n";

export interface SlashItem {
  id: BlockKind | "table" | "image";
  label: string;
  description: string;
  keywords: string[];
  /** The Markdown shortcut, shown on the right. */
  hint?: string;
  group: "Basic" | "Lists" | "Blocks" | "Media";
  /** 16px line icon path(s). */
  icon: string;
}

export const SLASH_ITEMS: SlashItem[] = [
  {
    id: "text",
    label: t("Text"),
    description: t("Plain writing"),
    keywords: ["paragraph", "plain", "body"],
    group: "Basic",
    icon: "M3.5 3.5h9M8 3.5v9M6 12.5h4",
  },
  {
    id: "h1",
    label: t("Heading 1"),
    description: t("Big section heading"),
    keywords: ["h1", "title", "header", "#"],
    hint: "#",
    group: "Basic",
    icon: "M2.5 4v8M7.5 4v8M2.5 8h5M10.5 6l2-1.5V12",
  },
  {
    id: "h2",
    label: t("Heading 2"),
    description: t("Medium section heading"),
    keywords: ["h2", "subtitle", "header", "##"],
    hint: "##",
    group: "Basic",
    icon: "M2.5 4v8M7 4v8M2.5 8H7M10 6.2c.3-.9 1-1.4 1.8-1.4 1 0 1.7.7 1.7 1.6 0 1.6-3.5 3.2-3.5 5.6h3.5",
  },
  {
    id: "h3",
    label: t("Heading 3"),
    description: t("Small section heading"),
    keywords: ["h3", "subheading", "header", "###"],
    hint: "###",
    group: "Basic",
    icon: "M2.5 4v8M7 4v8M2.5 8H7M10 5.2h3.4l-1.9 2.5c1.2 0 2 .7 2 1.8s-.9 1.9-2 1.9c-.8 0-1.4-.3-1.7-.9",
  },
  {
    id: "todo",
    label: t("To-do list"),
    description: t("Track tasks with a checkbox"),
    keywords: ["todo", "task", "checkbox", "check", "checklist", "[]"],
    hint: "[]",
    group: "Lists",
    icon: "M3 3.5h4v4H3zM4 5.6l.9.9 1.4-1.6M9.5 5.5h4M3 9.5h4v3.5H3zM9.5 11.2h4",
  },
  {
    id: "bullet",
    label: t("Bulleted list"),
    description: t("A simple bulleted list"),
    keywords: ["bullet", "unordered", "ul", "list", "-"],
    hint: "-",
    group: "Lists",
    icon: "M4 4.5h.01M4 8h.01M4 11.5h.01M7 4.5h6M7 8h6M7 11.5h6",
  },
  {
    id: "numbered",
    label: t("Numbered list"),
    description: t("A list with numbers"),
    keywords: ["number", "ordered", "ol", "list", "1."],
    hint: "1.",
    group: "Lists",
    icon: "M3 3.5h1v3M3 6.5h2M3 9.6c.2-.4.6-.6 1-.6.5 0 .9.4.9.9 0 .8-1.9 1.4-1.9 2.6h2M7.5 4.5h5.5M7.5 8h5.5M7.5 11.5h5.5",
  },
  {
    id: "toggle",
    label: t("Toggle list"),
    description: t("Fold content under a line"),
    keywords: ["toggle", "collapse", "collapsible", "fold", "expand", "details", "accordion"],
    group: "Lists",
    icon: "M3 4l2.5 2.5L3 9M8 6.5h5.5M8 11h5.5",
  },
  {
    id: "quote",
    label: t("Quote"),
    description: t("Capture a quote"),
    keywords: ["blockquote", "citation", ">"],
    hint: ">",
    group: "Blocks",
    icon: "M3.5 4v8M6.5 5.5h6.5M6.5 8h6.5M6.5 10.5h4",
  },
  {
    id: "callout",
    label: t("Callout"),
    description: t("Make writing stand out"),
    keywords: ["note", "tip", "info", "warning", "alert", "box", "admonition", "important"],
    group: "Blocks",
    icon: "M3 3.5h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1zM5 6v.01M5 8v2.2M7.5 6.5h4.5M7.5 9.5h3",
  },
  {
    id: "divider",
    label: t("Divider"),
    description: t("Separate sections"),
    keywords: ["hr", "line", "separator", "rule", "---"],
    hint: "---",
    group: "Blocks",
    icon: "M2.5 8h11M5 4.5h6M5 11.5h6",
  },
  {
    id: "code",
    label: t("Code"),
    description: t("A code block with highlighting"),
    keywords: ["code", "snippet", "pre", "```"],
    hint: "```",
    group: "Blocks",
    icon: "M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3M9 3.5l-2 9",
  },
  {
    id: "table",
    label: t("Table"),
    description: t("Rows and columns"),
    keywords: ["grid", "rows", "columns", "spreadsheet"],
    group: "Media",
    icon: "M2.5 3.5h11v9h-11zM2.5 6.5h11M2.5 9.5h11M6.5 3.5v9",
  },
  {
    id: "image",
    label: t("Image"),
    description: t("Embed an image by link"),
    keywords: ["picture", "photo", "img", "media"],
    group: "Media",
    icon: "M2.5 3.5h11v9h-11zM2.5 10.5l3-3 3 3 2-2 3 3M10 6h.01",
  },
];

/** What a block can become from its handle ("Turn into"): the slash menu's kinds that convert the block in place. */
const TURN_IDS = new Set<SlashItem["id"]>(["text", "h1", "h2", "h3", "todo", "bullet", "numbered", "toggle", "quote", "callout", "code"]);
export const TURN_ITEMS: SlashItem[] = SLASH_ITEMS.filter((i) => TURN_IDS.has(i.id));

const norm = (s: string) => s.toLowerCase().replace(/[\s\-_]+/g, "");

/** Items for a query, best first (all of them, in menu order, for an empty query). */
export function filterSlashItems(query: string, items: SlashItem[] = SLASH_ITEMS): SlashItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const nq = norm(q);
  const scored: { item: SlashItem; score: number; i: number }[] = [];
  items.forEach((item, i) => {
    const label = item.label.toLowerCase();
    const words = label.split(/[\s-]+/);
    let score = -1;
    if (label.startsWith(q) || norm(label).startsWith(nq)) score = 0;
    else if (words.some((w) => w.startsWith(q))) score = 1;
    else if (item.keywords.some((k) => k.startsWith(q) || (nq && norm(k).startsWith(nq)))) score = 2;
    else if (label.includes(q) || (nq && norm(label).includes(nq))) score = 3;
    else if (item.keywords.some((k) => k.includes(q))) score = 4;
    if (score >= 0) scored.push({ item, score, i });
  });
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map((s) => s.item);
}

// ── State ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface SlashState {
  /** Where the menu's text starts: the `/` (when `slash`) or the caret it was opened at. */
  from: number;
  slash: boolean;
  /** "Turn into" from the block handle: the block's own kinds, no typed query; any edit closes it. */
  turn?: boolean;
}

type SlashMeta = { open: SlashState } | { close: true };

export const slashKey = new PluginKey<SlashState | null>("melon-note-slash");

/** The text typed after the `/` (null when the menu isn't open). */
export function slashQuery(state: EditorState): string | null {
  const s = slashKey.getState(state);
  if (!s) return null;
  if (s.turn) return "";
  const start = s.from + (s.slash ? 1 : 0);
  return state.doc.textBetween(start, Math.max(start, state.selection.head), " ");
}

function inCodeOrTable(state: EditorState, pos: number): boolean {
  const $p = state.doc.resolve(pos);
  if ($p.parent.type.spec.code) return true;
  for (let d = $p.depth; d > 0; d--) if ($p.node(d).type.name === "table") return true;
  return false;
}

/** Whether `tr` typed one `/` at the caret, at the start of a line or after a space. */
function typedSlash(tr: Transaction, state: EditorState): number | null {
  if (tr.steps.length !== 1 || tr.getMeta("y-sync$")) return null;
  const st = tr.steps[0];
  if (!(st instanceof ReplaceStep)) return null;
  const slice = st.slice;
  if (slice.size !== 1 || slice.content.textBetween(0, slice.content.size) !== "/") return null;
  const sel = state.selection;
  if (!sel.empty) return null;
  const at = sel.head - 1;
  if (at < 0 || state.doc.textBetween(at, sel.head) !== "/") return null;
  const $at = state.doc.resolve(at);
  if (!$at.parent.isTextblock || inCodeOrTable(state, at)) return null;
  const before = $at.parentOffset === 0 ? "" : state.doc.textBetween(at - 1, at, " ", " ");
  return before === "" || /\s/.test(before) ? at : null;
}

function stillValid(s: SlashState, state: EditorState): boolean {
  const sel = state.selection;
  if (s.turn) return sel.$head.parent.isTextblock && state.doc.resolve(s.from).parent === sel.$head.parent;
  if (!sel.empty) return false;
  const start = s.from + (s.slash ? 1 : 0);
  if (sel.head < start) return false;
  const $from = state.doc.resolve(s.from);
  const $head = sel.$head;
  if ($from.parent !== $head.parent || !$head.parent.isTextblock) return false;
  if (s.slash && state.doc.textBetween(s.from, s.from + 1) !== "/") return false;
  const query = state.doc.textBetween(start, sel.head, " ");
  if (query.length > 40) return false;
  // Nothing matches and a space was typed: it's just text.
  if (/\s$/.test(query) && !filterSlashItems(query).length) return false;
  return true;
}

// ── Running an item ──────────────────────────────────────────────────────────────────────────────────────────────

export function runSlashItem(view: EditorView, ctx: Ctx | null, item: SlashItem): void {
  const s = slashKey.getState(view.state);
  const tr = view.state.tr.setMeta(slashKey, { close: true } satisfies SlashMeta);
  if (s) tr.delete(s.from, Math.max(s.from, view.state.selection.head));
  view.dispatch(tr);
  if (item.id === "table" || item.id === "image") {
    if (!ctx) return;
    const commands = ctx.get(commandsCtx);
    const { from } = view.state.selection;
    if (item.id === "table") {
      commands.call(addBlockTypeCommand.key, { nodeType: createTable(ctx, 3, 3) });
      commands.call(selectTextNearPosCommand.key, { pos: from });
    } else {
      commands.call(addBlockTypeCommand.key, { nodeType: imageBlockSchema.type(ctx) });
    }
  } else {
    turnInto(item.id)(view.state, view.dispatch);
  }
  view.focus();
}

// ── The menu ─────────────────────────────────────────────────────────────────────────────────────────────────────

const svg = (d: string) =>
  `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

const GROUP_LABEL: Record<SlashItem["group"], string> = {
  Basic: t("Basic blocks"),
  Lists: t("Lists"),
  Blocks: t("Blocks"),
  Media: t("Media"),
};

class SlashMenuView {
  readonly el: HTMLDivElement;
  private items: SlashItem[] = [];
  private active = 0;
  private query: string | null = null;
  private shownFrom = -1;
  private turn = false;
  private current: BlockKind | null = null;

  constructor(
    private view: EditorView,
    private ctx: Ctx | null,
  ) {
    this.el = document.createElement("div");
    this.el.className = "nte-slash";
    this.el.setAttribute("role", "listbox");
    this.el.hidden = true;
    this.el.addEventListener("mousedown", (e) => e.preventDefault());
    this.el.addEventListener("mousemove", (e) => {
      const row = (e.target as Element).closest<HTMLElement>("[data-index]");
      if (row) this.setActive(Number(row.dataset.index), false);
    });
    this.el.addEventListener("click", (e) => {
      const row = (e.target as Element).closest<HTMLElement>("[data-index]");
      const item = row ? this.items[Number(row.dataset.index)] : undefined;
      if (item) runSlashItem(this.view, this.ctx, item);
    });
    this.host().appendChild(this.el);
    this.update(view);
  }

  private host(): HTMLElement {
    return (this.view.dom.closest(".nte-root") as HTMLElement | null) ?? this.view.dom.parentElement ?? document.body;
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  update(view: EditorView): void {
    this.view = view;
    const s = slashKey.getState(view.state);
    const query = slashQuery(view.state);
    if (!s || query === null || !view.editable) {
      this.hide();
      return;
    }
    if (query !== this.query || s.from !== this.shownFrom) {
      this.query = query;
      this.shownFrom = s.from;
      this.turn = !!s.turn;
      this.items = this.turn ? TURN_ITEMS : filterSlashItems(query);
      const now = this.turn ? currentBlockKind(view.state) : null;
      this.current = now;
      this.active = Math.max(0, this.turn ? this.items.findIndex((i) => i.id === now) : 0);
      this.render();
    }
    this.el.hidden = false;
    this.place(s.from);
  }

  private render(): void {
    const q = this.query ?? "";
    const parts: string[] = [];
    if (!this.items.length) {
      parts.push(`<div class="nte-slash__empty">No blocks match “${escapeHtml(q)}”</div>`);
    } else {
      let group: string | null = null;
      if (this.turn) parts.push(`<div class="nte-slash__group">Turn into</div>`);
      this.items.forEach((item, i) => {
        if (!this.turn && !q.trim() && item.group !== group) {
          group = item.group;
          parts.push(`<div class="nte-slash__group">${GROUP_LABEL[item.group]}</div>`);
        }
        parts.push(
          `<div class="nte-slash__item${i === this.active ? " is-active" : ""}" role="option" data-index="${i}" data-id="${item.id}" aria-selected="${i === this.active}">` +
            `<span class="nte-slash__icon">${svg(item.icon)}</span>` +
            `<span class="nte-slash__text"><span class="nte-slash__label">${escapeHtml(item.label)}</span>` +
            `<span class="nte-slash__desc">${escapeHtml(item.description)}</span></span>` +
            (this.turn && item.id === this.current
              ? `<span class="nte-slash__check">${svg("M3.5 8.5l3 3 6-7")}</span>`
              : !this.turn && item.hint
                ? `<kbd class="nte-slash__hint">${escapeHtml(item.hint)}</kbd>`
                : "") +
            `</div>`,
        );
      });
    }
    this.el.innerHTML = parts.join("");
  }

  private setActive(i: number, scroll: boolean): void {
    if (!this.items.length) return;
    const n = this.items.length;
    const next = ((i % n) + n) % n;
    if (next === this.active && !scroll) return;
    this.el.querySelector(".nte-slash__item.is-active")?.classList.remove("is-active");
    this.el.querySelector(`[data-index="${this.active}"]`)?.setAttribute("aria-selected", "false");
    this.active = next;
    const row = this.el.querySelector<HTMLElement>(`[data-index="${next}"]`);
    row?.classList.add("is-active");
    row?.setAttribute("aria-selected", "true");
    if (scroll && row) {
      const top = row.offsetTop - 6;
      const bottom = row.offsetTop + row.offsetHeight + 6;
      if (top < this.el.scrollTop) this.el.scrollTop = top;
      else if (bottom > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = bottom - this.el.clientHeight;
    }
  }

  private place(from: number): void {
    let coords: { left: number; top: number; bottom: number };
    try {
      coords = this.view.coordsAtPos(from);
    } catch {
      return;
    }
    const host = this.host();
    const box = host.getBoundingClientRect();
    const w = this.el.offsetWidth;
    const h = this.el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const below = coords.bottom + 6 + h <= vh - 8 || coords.top - 6 - h < 8;
    const top = below ? coords.bottom + 6 : coords.top - 6 - h;
    const left = Math.max(8, Math.min(coords.left - 10, vw - w - 8));
    this.el.style.left = `${left - box.left}px`;
    this.el.style.top = `${top - box.top}px`;
  }

  hide(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.query = null;
    this.shownFrom = -1;
  }

  /** Keys while open; true when handled. */
  key(e: KeyboardEvent): boolean {
    if (!this.isOpen) return false;
    const ctrl = e.ctrlKey && !e.metaKey && !e.altKey;
    if (e.key === "ArrowDown" || (ctrl && e.key === "n")) this.setActive(this.active + 1, true);
    else if (e.key === "ArrowUp" || (ctrl && e.key === "p")) this.setActive(this.active - 1, true);
    else if (e.key === "Enter" || e.key === "Tab") {
      if (e.shiftKey && e.key === "Tab") return false;
      const item = this.items[this.active];
      if (!item) {
        close(this.view);
        return e.key === "Tab";
      }
      runSlashItem(this.view, this.ctx, item);
    } else if (e.key === "Escape") close(this.view);
    else return false;
    return true;
  }

  destroy(): void {
    this.el.remove();
  }
}

function close(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(slashKey, { close: true } satisfies SlashMeta));
}

/** "Turn into" for the block at `pos` (the block handle's grip): the caret goes to that block's end, the menu opens. */
export function openTurnInto(view: EditorView, pos: number): void {
  const sel = TextSelection.near(view.state.doc.resolve(Math.max(0, Math.min(pos, view.state.doc.content.size))));
  const end = TextSelection.create(view.state.doc, sel.$head.end());
  if (!end.$head.parent.isTextblock) return;
  view.dispatch(view.state.tr.setSelection(end).setMeta(slashKey, { open: { from: end.head, slash: false, turn: true } } satisfies SlashMeta));
  view.focus();
}

/** Open the menu at `pos` without a `/` (the block handle's +). */
export function openSlashAt(view: EditorView, pos: number): void {
  view.dispatch(view.state.tr.setMeta(slashKey, { open: { from: pos, slash: false } } satisfies SlashMeta));
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** The ProseMirror plugin; `ctx` (Milkdown's) is needed for tables and images only. */
export function slashPlugin(ctx: Ctx | null): Plugin<SlashState | null> {
  let menu: SlashMenuView | null = null;
  return new Plugin<SlashState | null>({
    key: slashKey,
    state: {
      init: () => null,
      apply(tr, prev, _old, state) {
        const meta = tr.getMeta(slashKey) as SlashMeta | undefined;
        if (meta && "close" in meta) return null;
        if (meta && "open" in meta) return meta.open;
        if (prev?.turn && tr.docChanged) return null;
        let next = prev;
        if (next && tr.docChanged) next = { ...next, from: tr.mapping.map(next.from, -1) };
        if (!next && tr.docChanged) {
          const at = typedSlash(tr, state);
          if (at !== null) next = { from: at, slash: true };
        }
        return next && stillValid(next, state) ? next : null;
      },
    },
    view(view) {
      menu = new SlashMenuView(view, ctx);
      return {
        update: (v) => menu?.update(v),
        destroy: () => {
          menu?.destroy();
          menu = null;
        },
      };
    },
    props: {
      handleDOMEvents: {
        keydown(view, event) {
          if (event.isComposing || view.composing) return false;
          // ⌘↩ (Ctrl↩ elsewhere): check or uncheck the to-do the caret is in.
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && !menu?.isOpen) {
            if (!toggleTodo()(view.state, view.dispatch)) return false;
            event.preventDefault();
            return true;
          }
          if (!menu?.isOpen) return false;
          if (!menu.key(event)) return false;
          event.preventDefault();
          return true;
        },
        blur(view) {
          // Leaving the editor (not for a click in the menu, which keeps the focus) closes the menu.
          if (slashKey.getState(view.state)) setTimeout(() => !view.hasFocus() && !view.isDestroyed && close(view), 0);
          return false;
        },
      },
    },
  });
}

/** For Milkdown: `editor.use(slashMenu)`. */
export const slashMenu = $prose((ctx) => slashPlugin(ctx));
