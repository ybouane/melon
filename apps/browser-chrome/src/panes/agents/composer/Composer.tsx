/**
 * The agent composer (docs/AGENT-SESSIONS.md §16.4, D1): a Tiptap 3 editor where markdown styles itself as you type,
 * configured like T3's `ComposerPromptEditorTiptap.tsx`, with a plain-textarea fallback behind a setting. Both share
 * the keys and the menus:
 *
 * - Enter sends (the parent decides queue or steer while a turn runs); ⌘Enter sends the other way. Shift+Enter is a new
 *   line and continues a list; Tab / Shift+Tab nest list items; "```lang" + Enter opens a code block.
 * - ArrowUp at the start walks back through sent prompts; ArrowDown at the end walks forward.
 * - "/" at the start opens the command menu, "@" the file menu; picks become chips (serialized as their text).
 * - Pasting text over 32 KiB attaches it as pasted-text.txt; pasted images and dropped images attach.
 * - Esc closes a menu first, then goes to the parent (which stops the agent).
 *
 * What it sends is `docToMarkdown(doc)`: exactly the markdown on screen (markdownDoc.ts).
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { Slice, Fragment } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { baseName } from "../../agentModel.js";
import { fileIconName, LineIcon } from "../../gitIcons.js";
import { schemaExtensions } from "./schema.js";
import { LiveMarkdown } from "./plugins.js";
import { docToMarkdown, markdownToDoc, plainIndent, plainNewline } from "./markdownDoc.js";
import {
  atDocEnd,
  atDocStart,
  caretTo,
  convertFenceOnEnter,
  inCodeBlock,
  indent,
  newline,
  unwrapAtStart,
} from "./keys.js";
import { pasteBecomesAttachment } from "./drafts.js";
import { t } from "@melon/i18n";

export interface ComposerHandle {
  focus(): void;
  /** Replace the content (history, a restored draft); the caret goes to the end unless told otherwise. */
  setMarkdown(md: string, caret?: "start" | "end"): void;
  getMarkdown(): string;
  clear(): void;
}

export interface SlashCommand {
  cmd: string;
  desc?: string;
}

export interface ComposerProps {
  mode: "rich" | "plain";
  initialMarkdown?: string;
  placeholder: string;
  onChange(md: string): void;
  /** The text field gained or lost focus (shared drafts never replace text while it's focused). */
  onFocusChange?(focused: boolean): void;
  /** Enter ("primary") or ⌘Enter ("alternate"). */
  onSubmit(kind: "primary" | "alternate"): void;
  /** Esc with no menu open; true when the parent used it. */
  onEscape?(): boolean;
  history?: {
    prev(current: string): string | null;
    next(): string | null;
    readonly browsing?: boolean;
    reset?(): void;
  };
  onPasteFiles?(files: File[]): void;
  onLargePaste?(text: string): void;
  slashCommands: SlashCommand[];
  searchFiles?(query: string): Promise<string[]>;
  ariaLabel?: string;
}

type MenuState =
  | { kind: "slash"; query: string; from: number; to: number; items: SlashCommand[]; sel: number }
  | { kind: "mention"; query: string; from: number; to: number; items: string[]; sel: number };

const MENTION_RE = /(^|\s)@([\w./~-]*)$/;
const SLASH_RE = /^\/(\S*)$/;
const imageFiles = (dt: DataTransfer | null): File[] => {
  if (!dt) return [];
  const files = Array.from(dt.files).filter((f) => f.type.startsWith("image/"));
  if (files.length) return files;
  return Array.from(dt.items)
    .filter((it) => it.type.startsWith("image/"))
    .map((it) => it.getAsFile())
    .filter((f): f is File => !!f);
};

/** The "/" and "@" menus, shared by both editors: they report the text before the caret, the menu does the rest. */
function useMenus(props: Pick<ComposerProps, "slashCommands" | "searchFiles">) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const dismissed = useRef<string | null>(null);
  const seq = useRef(0);
  const propsRef = useRef(props);
  propsRef.current = props;
  /** `docBefore`: everything before the caret; `lineBefore`: the current line before it; `caret`: its position. */
  const update = useCallback((docBefore: string, lineBefore: string, caret: number) => {
    const s = SLASH_RE.exec(docBefore);
    if (s) {
      const q = s[1]!.toLowerCase();
      const items = propsRef.current.slashCommands.filter((c) => c.cmd.slice(1).toLowerCase().startsWith(q));
      const key = `slash:${docBefore}`;
      if (items.length && dismissed.current !== key) {
        setMenu((m) => ({
          kind: "slash",
          query: q,
          from: caret - s[0].length,
          to: caret,
          items,
          sel: m?.kind === "slash" ? Math.min(m.sel, items.length - 1) : 0,
        }));
        return;
      }
    }
    const m = MENTION_RE.exec(lineBefore);
    if (m && propsRef.current.searchFiles) {
      const query = m[2]!;
      const from = caret - query.length - 1;
      const key = `mention:${from}:${query}`;
      if (dismissed.current === key) return setMenu(null);
      const my = ++seq.current;
      setMenu((cur) => (cur?.kind === "mention" ? { ...cur, query, from, to: caret } : null));
      if (!query) return;
      void propsRef.current
        .searchFiles(query)
        .then((hits) => {
          if (my !== seq.current) return;
          setMenu(hits.length ? { kind: "mention", query, from, to: caret, items: hits, sel: 0 } : null);
        })
        .catch(() => {});
      return;
    }
    seq.current++;
    setMenu(null);
  }, []);
  const dismiss = useCallback(() => {
    setMenu((m) => {
      if (m) dismissed.current = m.kind === "slash" ? `slash:/${m.query}` : `mention:${m.from}:${m.query}`;
      return null;
    });
  }, []);
  return { menu, setMenu, update, dismiss };
}

function MenuView(props: { menu: MenuState; onPick: (i: number) => void; onHover: (i: number) => void }): ReactNode {
  const { menu } = props;
  const list = useRef<HTMLDivElement>(null);
  // The arrows move the highlight past what's visible: the list follows it. A row under the pointer is already in view.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    // The first row shows the group's label above it too.
    if (menu.sel === 0) el.scrollTop = 0;
    else el.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [menu.sel, menu.items]);
  return (
    <div ref={list} className="ag-suggest mln-pop" role="listbox" aria-label={menu.kind === "slash" ? t("Commands") : t("Files")}>
      {menu.kind === "mention" && <div className="mln-pop__label">{t("Files")}</div>}
      {menu.kind === "slash" &&
        menu.items.map((s, i) => (
          <button
            key={s.cmd}
            role="option"
            aria-selected={i === menu.sel}
            className={`mln-pop__item ${i === menu.sel ? "is-active" : ""}`}
            onMouseMove={() => i !== menu.sel && props.onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              props.onPick(i);
            }}
          >
            <span className="ag-suggest__cmd">{s.cmd}</span>
            {s.desc && <span className="ag-suggest__desc">{s.desc}</span>}
          </button>
        ))}
      {menu.kind === "mention" &&
        menu.items.map((h, i) => (
          <button
            key={h}
            role="option"
            aria-selected={i === menu.sel}
            className={`mln-pop__item ${i === menu.sel ? "is-active" : ""}`}
            onMouseMove={() => i !== menu.sel && props.onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              props.onPick(i);
            }}
          >
            <LineIcon name={fileIconName(h)} size={14} />
            <span className="ag-suggest__cmd">{baseName(h)}</span>
            <span className="ag-suggest__desc">{h}</span>
          </button>
        ))}
    </div>
  );
}

/** Arrow / Enter / Tab / Escape while a menu is open. True when the menu used the key. */
function menuKey(
  e: { key: string; preventDefault(): void },
  menus: ReturnType<typeof useMenus>,
  pick: (i: number) => void,
): boolean {
  const m = menus.menu;
  if (!m || !m.items.length) return false;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const d = e.key === "ArrowDown" ? 1 : -1;
    menus.setMenu({ ...m, sel: (m.sel + d + m.items.length) % m.items.length } as MenuState);
    return true;
  }
  if (e.key === "Enter" || e.key === "Tab") {
    e.preventDefault();
    pick(m.sel);
    return true;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    menus.dismiss();
    return true;
  }
  return false;
}

// ── Rich (Tiptap) ──────────────────────────────────────────────────────────────────────────────

const RichComposer = forwardRef<ComposerHandle, ComposerProps>(function RichComposer(props, ref) {
  const propsRef = useRef(props);
  propsRef.current = props;
  const menus = useMenus(props);
  const menusRef = useRef(menus);
  menusRef.current = menus;
  const placeholderRef = useRef(props.placeholder);
  placeholderRef.current = props.placeholder;

  const refreshMenus = (editor: Editor): void => {
    const { $from, empty, from } = editor.state.selection;
    if (!empty || $from.parent.type.name === "codeBlock") return menusRef.current.update("", "", from);
    const docBefore = editor.state.doc.textBetween(0, from, "\n", "￼");
    const lineBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼");
    menusRef.current.update(docBefore, lineBefore, from);
  };

  const editorRef = useRef<Editor | null>(null);
  const editor: Editor = useEditor({
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    extensions: [
      ...schemaExtensions(),
      UndoRedo.configure({ newGroupDelay: 600 }),
      Placeholder.configure({ placeholder: () => placeholderRef.current, showOnlyWhenEditable: false }),
      LiveMarkdown,
    ],
    content: markdownToDoc(props.initialMarkdown ?? ""),
    editorProps: {
      attributes: {
        class: "cmp",
        "aria-label": props.ariaLabel ?? t("Message"),
        role: "textbox",
        "aria-multiline": "true",
        spellcheck: "true",
      },
      // Copying out of the composer gives the markdown, not the rendered text.
      clipboardTextSerializer: (slice): string => {
        const ed = editorRef.current;
        if (!ed) return slice.content.textBetween(0, slice.content.size, "\n");
        const schema = ed.schema;
        const inline = slice.content.firstChild?.isInline;
        const doc = schema.topNodeType.create(
          null,
          inline ? schema.nodes.paragraph!.create(null, slice.content) : slice.content,
        );
        return docToMarkdown(doc);
      },
      handlePaste: (view, event) => {
        const imgs = imageFiles(event.clipboardData);
        if (imgs.length) {
          propsRef.current.onPasteFiles?.(imgs);
          return true;
        }
        // Text only: the plain-text version, else the HTML's text (never its markup, styles, scripts or links).
        const text = clipboardText(event.clipboardData);
        if (!text) return true;
        if (pasteBecomesAttachment(text) && propsRef.current.onLargePaste) {
          propsRef.current.onLargePaste(text);
          return true;
        }
        // Text pastes as markdown (never as the source page's HTML): lists stay lists, code stays code.
        const ed = editorRef.current;
        if (!ed || view.state.selection.$from.parent.type.name === "codeBlock" || !text.includes("\n")) {
          view.dispatch(view.state.tr.insertText(text.replace(/\r\n?/g, "\n")).scrollIntoView());
          return true;
        }
        const json = markdownToDoc(text.replace(/\r\n?/g, "\n"));
        const frag = Fragment.fromJSON(ed.schema, json.content ?? []);
        view.dispatch(view.state.tr.replaceSelection(new Slice(frag, 1, 1)).scrollIntoView());
        return true;
      },
      handleDrop: (view, event) => {
        const dt = (event as DragEvent).dataTransfer;
        const imgs = imageFiles(dt);
        if (imgs.length) {
          event.preventDefault();
          propsRef.current.onPasteFiles?.(imgs);
          return true;
        }
        // Dropped text goes in as text at the drop point, like a paste (a dragged page selection carries HTML).
        if (dt?.types.includes("text/html") || dt?.types.includes("text/plain")) {
          const text = clipboardText(dt);
          event.preventDefault();
          if (!text) return true;
          const at = view.posAtCoords({ left: (event as DragEvent).clientX, top: (event as DragEvent).clientY });
          const tr = view.state.tr;
          if (at) tr.setSelection(TextSelection.create(tr.doc, at.pos));
          view.dispatch(tr.insertText(text.replace(/\r\n?/g, "\n")).scrollIntoView());
          return true;
        }
        return false;
      },
      // Whatever HTML still reaches the editor keeps only the composer's own blocks, with no attributes.
      transformPastedHTML: (html) => sanitizePastedHtml(html),
      handleKeyDown: (_view, e): boolean => {
        const ed = editorRef.current;
        if (!ed) return false;
        if (e.isComposing || e.keyCode === 229) return false;
        const p = propsRef.current;
        if (menuKey(e, menusRef.current, (i) => pickRef.current(i))) return true;
        if (e.key === "Escape") {
          if (p.onEscape?.()) {
            e.preventDefault();
            return true;
          }
          return false;
        }
        if (e.key === "Enter") {
          if (e.metaKey || e.ctrlKey) {
            e.preventDefault();
            p.onSubmit("alternate");
            return true;
          }
          if (e.shiftKey) {
            e.preventDefault();
            return newline(ed);
          }
          if (inCodeBlock(ed)) return newline(ed);
          if (convertFenceOnEnter(ed)) {
            e.preventDefault();
            return true;
          }
          e.preventDefault();
          p.onSubmit("primary");
          return true;
        }
        if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
          if (indent(ed, e.shiftKey)) {
            e.preventDefault();
            return true;
          }
          return false;
        }
        if (e.key === "Backspace" && unwrapAtStart(ed)) {
          e.preventDefault();
          return true;
        }
        if (e.key === "ArrowUp" && p.history && !e.shiftKey && atDocStart(ed)) {
          const prev = p.history.prev(docToMarkdown(ed.state.doc));
          if (prev != null) {
            e.preventDefault();
            setContent(ed, prev, "start");
            return true;
          }
        }
        if (e.key === "ArrowDown" && p.history?.browsing && !e.shiftKey && atDocEnd(ed)) {
          const next = p.history.next();
          if (next != null) {
            e.preventDefault();
            setContent(ed, next, "end");
            return true;
          }
        }
        return false;
      },
    },
    onUpdate: ({ editor: ed }) => {
      propsRef.current.onChange(docToMarkdown(ed.state.doc));
      refreshMenus(ed);
    },
    onSelectionUpdate: ({ editor: ed }) => refreshMenus(ed),
    onFocus: () => propsRef.current.onFocusChange?.(true),
    onBlur: () => propsRef.current.onFocusChange?.(false),
  });
  editorRef.current = editor;

  const setContent = (ed: Editor, md: string, caret: "start" | "end" = "end"): void => {
    ed.commands.setContent(markdownToDoc(md), { emitUpdate: true });
    caretTo(ed, caret);
  };

  // Placeholder text follows the turn state ("Queue a follow-up…"): redraw its decoration.
  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta("placeholder", props.placeholder));
  }, [editor, props.placeholder]);

  const pick = (i: number): void => {
    const ed = editorRef.current;
    const m = menusRef.current.menu;
    if (!ed || !m) return;
    const chip =
      m.kind === "slash"
        ? { type: "chip", attrs: { source: m.items[i]!.cmd, kind: "command", label: m.items[i]!.cmd } }
        : { type: "chip", attrs: { source: `@${m.items[i]!}`, kind: "file", label: baseName(m.items[i]!) } };
    ed.chain()
      .focus()
      .deleteRange({ from: m.from, to: m.to })
      .insertContent([chip, { type: "text", text: " " }])
      .run();
    menusRef.current.setMenu(null);
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;

  // The editor can be destroyed while this is still mounted: Tiptap drops one whose first render reaches the screen late
  // (a pane that arrives through Suspense) and makes another a render later. A destroyed editor throws on any command,
  // so text meant for it waits for the next one.
  const pending = useRef<{ md: string; caret: "start" | "end" } | null>(null);
  const live = (): Editor | null => (editorRef.current && !editorRef.current.isDestroyed ? editorRef.current : null);
  useEffect(() => {
    const p = pending.current;
    if (!p || !editor || editor.isDestroyed) return;
    pending.current = null;
    setContent(editor, p.md, p.caret);
  }, [editor]);

  useImperativeHandle(ref, () => {
    const set = (md: string, caret: "start" | "end"): void => {
      const ed = live();
      if (ed) setContent(ed, md, caret);
      else pending.current = { md, caret };
    };
    return {
      focus: () => live()?.commands.focus(),
      setMarkdown: (md, caret = "end") => set(md, caret),
      getMarkdown: () => {
        const ed = live();
        return ed ? docToMarkdown(ed.state.doc) : (pending.current?.md ?? propsRef.current.initialMarkdown ?? "");
      },
      clear: () => set("", "start"),
    };
  }, []);

  return (
    <>
      {menus.menu && menus.menu.items.length > 0 && (
        <MenuView
          menu={menus.menu}
          onPick={pick}
          onHover={(i) => menus.setMenu({ ...menus.menu!, sel: i } as MenuState)}
        />
      )}
      <EditorContent editor={editor} className="cmp-wrap" />
    </>
  );
});

// ── Plain (textarea) ───────────────────────────────────────────────────────────────────────────

const PlainComposer = forwardRef<ComposerHandle, ComposerProps>(function PlainComposer(props, ref) {
  const [value, setValue] = useState(props.initialMarkdown ?? "");
  const ta = useRef<HTMLTextAreaElement>(null);
  const menus = useMenus(props);
  const caretAfter = useRef<number | null>(null);
  const set = (text: string, caret?: number): void => {
    setValue(text);
    props.onChange(text);
    caretAfter.current = caret ?? text.length;
  };
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    if (caretAfter.current != null) {
      el.setSelectionRange(caretAfter.current, caretAfter.current);
      caretAfter.current = null;
    }
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = Math.min(Math.max(el.scrollHeight, 24), 220) + "px";
  }, [value]);
  const refresh = (text: string, caret: number): void => {
    const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
    menus.update(text.slice(0, caret), text.slice(lineStart, caret), caret);
  };
  const pick = (i: number): void => {
    const m = menus.menu;
    if (!m) return;
    const insert = m.kind === "slash" ? `${m.items[i]!.cmd} ` : `@${m.items[i]!} `;
    const next = value.slice(0, m.from) + insert + value.slice(m.to);
    set(next, m.from + insert.length);
    menus.setMenu(null);
  };
  useImperativeHandle(ref, () => ({
    focus: () => ta.current?.focus(),
    setMarkdown: (md, caret = "end") => set(md, caret === "start" ? 0 : md.length),
    getMarkdown: () => value,
    clear: () => set("", 0),
  }));
  return (
    <>
      {menus.menu && menus.menu.items.length > 0 && (
        <MenuView
          menu={menus.menu}
          onPick={pick}
          onHover={(i) => menus.setMenu({ ...menus.menu!, sel: i } as MenuState)}
        />
      )}
      <textarea
        ref={ta}
        value={value}
        rows={1}
        aria-label={props.ariaLabel ?? t("Message")}
        placeholder={props.placeholder}
        onChange={(e) => {
          setValue(e.target.value);
          props.onChange(e.target.value);
          refresh(e.target.value, e.target.selectionStart);
        }}
        onSelect={(e) => refresh(e.currentTarget.value, e.currentTarget.selectionStart)}
        onFocus={() => props.onFocusChange?.(true)}
        onBlur={() => props.onFocusChange?.(false)}
        onPaste={(e) => {
          const imgs = imageFiles(e.clipboardData);
          if (imgs.length) {
            e.preventDefault();
            props.onPasteFiles?.(imgs);
            return;
          }
          const text = e.clipboardData.getData("text/plain");
          if (text && pasteBecomesAttachment(text) && props.onLargePaste) {
            e.preventDefault();
            props.onLargePaste(text);
          }
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (menuKey(e, menus, pick)) return;
          const el = e.currentTarget;
          if (e.key === "Escape") {
            if (props.onEscape?.()) e.preventDefault();
            return;
          }
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.metaKey || e.ctrlKey) props.onSubmit("alternate");
            else if (e.shiftKey) {
              const r = plainNewline(value, el.selectionStart);
              set(r.text, r.caret);
            } else props.onSubmit("primary");
            return;
          }
          if (e.key === "Tab" && el.selectionStart === el.selectionEnd) {
            const r = plainIndent(value, el.selectionStart, e.shiftKey);
            if (r) {
              e.preventDefault();
              set(r.text, r.caret);
            }
            return;
          }
          if (e.key === "ArrowUp" && props.history && el.selectionStart === 0 && el.selectionEnd === 0) {
            const prev = props.history.prev(value);
            if (prev != null) {
              e.preventDefault();
              set(prev, 0);
            }
          } else if (e.key === "ArrowDown" && props.history?.browsing && el.selectionStart === value.length) {
            const next = props.history.next();
            if (next != null) {
              e.preventDefault();
              set(next);
            }
          }
        }}
      />
    </>
  );
});

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(props, ref) {
  return props.mode === "plain" ? <PlainComposer ref={ref} {...props} /> : <RichComposer ref={ref} {...props} />;
});

/** The composer's styles (light and dark through tokens only). */
export const COMPOSER_CSS = `
.cmp-wrap{display:block;min-width:0}
.cmp{outline:none;min-height:24px;max-height:220px;overflow-y:auto;padding:0 2px;color:var(--text);font:14px/1.55 var(--font-ui);white-space:pre-wrap;overflow-wrap:anywhere;caret-color:var(--accent)}
.ag-welcome .cmp{min-height:48px}
.cmp p{margin:0}
.cmp p.is-editor-empty:first-child::before{content:attr(data-placeholder);color:var(--text-faint);float:left;height:0;pointer-events:none}
.cmp h1,.cmp h2,.cmp h3,.cmp h4,.cmp h5,.cmp h6{margin:2px 0;font-weight:650;line-height:1.35;color:var(--text)}
.cmp h1{font-size:19px}.cmp h2{font-size:17px}.cmp h3{font-size:15px}.cmp h4,.cmp h5,.cmp h6{font-size:14px}
.cmp-hmark{color:var(--text-faint);font-weight:500;user-select:none}
.cmp blockquote{margin:2px 0;padding-inline-start:10px;border-inline-start:2px solid var(--accent-line);color:var(--text-muted)}
.cmp ul,.cmp ol{margin:0;padding-inline-start:22px}
.cmp ul{list-style:disc}
.cmp ul ul{list-style:circle}
.cmp li{margin:0}
.cmp li::marker{color:var(--text-muted)}
.cmp ul[data-type="taskList"]{list-style:none;padding-inline-start:4px}
.cmp ul[data-type="taskList"] li{display:flex;align-items:flex-start;gap:7px}
.cmp ul[data-type="taskList"] li>label{flex:none;margin-top:4px;display:inline-flex}
.cmp ul[data-type="taskList"] li>label input{margin:0;width:13px;height:13px;accent-color:var(--accent)}
.cmp ul[data-type="taskList"] li>div{flex:1;min-width:0}
.cmp ul[data-type="taskList"] li[data-checked="true"]>div{color:var(--text-muted);text-decoration:line-through;text-decoration-color:var(--text-faint)}
.cmp hr{border:0;border-top:1px solid var(--border-strong);margin:9px 0}
.cmp hr.ProseMirror-selectednode{border-top-color:var(--accent)}
.cmp pre{position:relative;margin:4px 0;padding:8px 10px;border-radius:8px;background:var(--bg-sunken);box-shadow:inset 0 0 0 .5px var(--border);font:12.5px/1.5 var(--font-mono);white-space:pre;overflow-x:auto}
.cmp pre[data-lang]::after{content:attr(data-lang);position:absolute;top:4px;inset-inline-end:8px;font:500 10.5px/1 var(--font-ui);color:var(--text-faint);text-transform:none}
.cmp pre code{font:inherit;background:none;padding:0}
.cmp-b{font-weight:650}
.cmp-i{font-style:italic}
.cmp-s{text-decoration:line-through;text-decoration-color:var(--text-muted)}
.cmp-code{font:12.5px/1.4 var(--font-mono);background:var(--bg-sunken);border-radius:4px;padding:1px 0;box-shadow:inset 0 0 0 .5px var(--border)}
.cmp-link{color:var(--accent-text);text-decoration:underline;text-decoration-color:var(--accent-line);text-underline-offset:2px}
.cmp-mk{color:var(--text-faint)}
.cmp-mk.is-hid{font-size:0;letter-spacing:0}
.cmp-mention{color:var(--accent-text);background:var(--accent-soft);border-radius:4px;padding:1px 2px}
.cmp-chip{display:inline-flex;align-items:center;height:20px;padding:0 6px;margin:0 1px;border-radius:6px;background:var(--accent-soft);color:var(--accent-text);font:500 12.5px/20px var(--font-ui);vertical-align:baseline;cursor:default;user-select:all}
.cmp-chip--command{font-family:var(--font-mono);font-size:12px}
.cmp-chip.ProseMirror-selectednode{box-shadow:0 0 0 1.5px var(--accent)}
`;

/** The text of a paste or drop: its plain text, else its HTML's text, read in an inert document. */
function clipboardText(dt: DataTransfer | null | undefined): string {
  if (!dt) return "";
  const plain = dt.getData("text/plain");
  if (plain) return plain;
  const html = dt.getData("text/html");
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript,template,iframe,object,embed,svg,math").forEach((n) => n.remove());
  doc.querySelectorAll("br").forEach((n) => n.replaceWith("\n"));
  doc.querySelectorAll("p,div,li,h1,h2,h3,h4,h5,h6,pre,blockquote,tr").forEach((n) => n.append("\n"));
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

const ALLOWED_TAGS = new Set(["P", "BR", "UL", "OL", "LI", "PRE", "CODE", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "HR"]);

/** Pasted HTML reduced to the composer's blocks: other elements give up their text, every attribute goes. */
export function sanitizePastedHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript,template,iframe,object,embed,svg,math,img,video,audio,link,meta").forEach((n) => n.remove());
  const walk = (el: Element) => {
    for (const child of [...el.children]) {
      walk(child);
      if (!ALLOWED_TAGS.has(child.tagName)) child.replaceWith(...child.childNodes);
      else for (const a of [...child.attributes]) child.removeAttribute(a.name);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}
