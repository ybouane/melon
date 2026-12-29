/**
 * The shared note editor (docs/NOTES.md §5): Milkdown Crepe bound to a note's Yjs document through
 * `@milkdown/plugin-collab`, talking to whatever `NoteHost` it is given (the Mac Core, or Melon Mobile's bridge).
 * It knows nothing about the tree, titles or icons: the Notes pane and the mobile page put those around it.
 */
import { Crepe } from "@milkdown/crepe";
import { setCodeMirrorTheme } from "@milkdown/crepe/feature/code-mirror";
import { editorViewCtx } from "@milkdown/kit/core";
import { history } from "@milkdown/kit/plugin/history";
import { uploadConfig } from "@milkdown/kit/plugin/upload";
import { Selection } from "@milkdown/kit/prose/state";
import { collab, collabServiceCtx } from "@milkdown/plugin-collab";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from "react";
import { noteBlocks } from "./blocks.js";
import { NoteSession, type NoteHost, type SaveStatus } from "./session.js";
import { openSlashAt, openTurnInto, slashKey, slashMenu } from "./slash.js";
import "./editor.css";
import { t } from "@melon/i18n";

// Task-list checkboxes (editor.css `.nte-check`): a rounded square, filled with the accent when done.
const UNCHECKED =
  '<svg class="nte-check" viewBox="0 0 18 18" aria-hidden="true"><rect x="1.75" y="1.75" width="14.5" height="14.5" rx="4.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
const CHECKED =
  '<svg class="nte-check is-on" viewBox="0 0 18 18" aria-hidden="true"><rect x="1" y="1" width="16" height="16" rx="5" fill="currentColor"/><path d="M5.3 9.2l2.5 2.5 4.9-5.2" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export interface NoteEditorHandle {
  /** Put the caret in the editor (at the start, or where it was). */
  focus(atStart?: boolean): void;
  /** The note's Markdown right now (null before it loaded). */
  getMarkdown(): string | null;
  /** Push what's pending now. */
  flush(): Promise<void>;
  /** The full Yjs state (base64), for a snapshot. */
  snapshot(): string | null;
}

export interface NoteEditorProps {
  host: NoteHost;
  noteId: string;
  theme: "light" | "dark";
  editable?: boolean;
  /** Touch device: no hover-only block handle, and a tap on a link opens it. */
  touch?: boolean;
  placeholder?: string;
  onStatus?: (s: SaveStatus) => void;
  /** Loaded (or failed). */
  onPhase?: (phase: "loading" | "ready" | "error", error?: string) => void;
  /** Leaving the top of the document with ArrowUp (the title sits above). */
  onExitTop?: () => void;
}

type CodeTheme = Parameters<typeof setCodeMirrorTheme>[0];

export const NoteEditor = forwardRef<NoteEditorHandle, NoteEditorProps>(function NoteEditor(props, ref): ReactNode {
  const rootEl = useRef<HTMLDivElement>(null);
  const crepeRef = useRef<Crepe | null>(null);
  const sessionRef = useRef<NoteSession | null>(null);
  const darkCodeTheme = useRef<CodeTheme | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const [ready, setReady] = useState(false);

  useImperativeHandle(
    ref,
    () => ({
      focus(atStart) {
        const crepe = crepeRef.current;
        if (!crepe) return;
        crepe.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          view.focus();
          if (atStart) view.dispatch(view.state.tr.setSelection(Selection.atStart(view.state.doc)).scrollIntoView());
        });
      },
      getMarkdown() {
        try {
          return crepeRef.current?.getMarkdown() ?? null;
        } catch {
          return null;
        }
      },
      flush() {
        return sessionRef.current?.flush() ?? Promise.resolve();
      },
      snapshot() {
        return sessionRef.current?.encodeState() ?? null;
      },
    }),
    [],
  );

  useEffect(() => {
    const el = rootEl.current;
    if (!el) return;
    let cancelled = false;
    const session = new NoteSession(props.host, props.noteId, { onStatus: (s) => propsRef.current.onStatus?.(s) });
    sessionRef.current = session;
    setReady(false);
    propsRef.current.onPhase?.("loading");
    let crepe: Crepe | null = null;

    void (async () => {
      try {
        const { seed } = await session.open();
        if (cancelled) return;
        const mount = document.createElement("div");
        el.replaceChildren(mount);
        crepe = new Crepe({
          root: mount,
          features: { [Crepe.Feature.Latex]: false },
          featureConfigs: {
            [Crepe.Feature.Placeholder]: { text: propsRef.current.placeholder ?? t("Type / for blocks"), mode: "block" },
            [Crepe.Feature.ImageBlock]: {
              blockUploadPlaceholderText: t("Paste an image link"),
              inlineUploadPlaceholderText: t("Paste an image link"),
              blockCaptionPlaceholderText: t("Caption"),
              // Links only: nothing is uploaded (a blob: URL would be lost with the page).
              onUpload: () => Promise.reject(new Error("Images are added by link")),
            },
            [Crepe.Feature.LinkTooltip]: { inputPlaceholder: t("Paste a link") },
            [Crepe.Feature.ListItem]: { checkBoxCheckedIcon: CHECKED, checkBoxUncheckedIcon: UNCHECKED },
          },
        });
        crepe.editor
          .config((ctx) => {
            // Dropped or pasted image files aren't uploaded either.
            ctx.update(uploadConfig.key, (prev) => ({ ...prev, uploader: async () => [] }));
            // Crepe's slash menu is off (an empty plugin spec): ours (slash.ts) replaces it.
            ctx.set<object, string>("CREPE_MENU_SLASH_SPEC", {});
          })
          // After Crepe's own plugins, so the schema extensions (toggle, callout) replace the base nodes.
          .use(noteBlocks)
          .use(slashMenu)
          .use(collab);
        // Undo is Yjs' (only this editor's own changes); ProseMirror's history would also undo other people's.
        await crepe.editor.remove(history);
        await crepe.create();
        if (cancelled) {
          void crepe.destroy();
          return;
        }
        crepeRef.current = crepe;
        crepe.editor.action((ctx) => {
          try {
            darkCodeTheme.current = ctx.get<CodeTheme, "CodeMirrorThemeCtx">("CodeMirrorThemeCtx");
          } catch {
            darkCodeTheme.current = null;
          }
          // The block handle's + opens our menu.
          ctx.set<{ show: (pos: number) => void; hide: () => void }, string>("menuAPICtx", {
            show: (pos) => openSlashAt(ctx.get(editorViewCtx), pos),
            hide: () => {
              const view = ctx.get(editorViewCtx);
              if (slashKey.getState(view.state)) view.dispatch(view.state.tr.setMeta(slashKey, { close: true }));
            },
          });
          const svc = ctx.get(collabServiceCtx);
          svc.bindDoc(session.doc);
          if (seed && session.isEmpty()) svc.applyTemplate(seed);
          svc.connect();
        });
        applyCodeTheme(crepe, propsRef.current.theme, darkCodeTheme.current);
        crepe.setReadonly(propsRef.current.editable === false);
        session.setMarkdownSource(() => crepe?.getMarkdown() ?? null);
        setReady(true);
        propsRef.current.onPhase?.("ready");
      } catch (e) {
        if (cancelled) return;
        propsRef.current.onPhase?.("error", e instanceof Error ? e.message : String(e));
      }
    })();

    // A closed or reloaded tab never unmounts: push what's pending while the page can still send it.
    const flush = () => void session.flush();
    const onHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", flush);

    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", flush);
      cancelled = true;
      sessionRef.current = null;
      crepeRef.current = null;
      // Last push first (it reads the Markdown from the editor), then the editor goes.
      void session.close();
      if (crepe) void crepe.destroy();
    };
  }, [props.host, props.noteId]);

  useEffect(() => {
    const crepe = crepeRef.current;
    if (crepe && ready) applyCodeTheme(crepe, props.theme, darkCodeTheme.current);
  }, [props.theme, ready]);

  useEffect(() => {
    if (ready) crepeRef.current?.setReadonly(props.editable === false);
  }, [props.editable, ready]);

  // Links never navigate the page: they go to the host (a new tab on the Mac, the app on the phone).
  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a[href]");
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    const inText = !!a.closest(".ProseMirror");
    e.preventDefault();
    // In the text, a plain click edits (like Notion on a Mac); ⌘-click, a tap on a phone or a read-only note opens.
    if (inText && !e.metaKey && !props.touch && props.editable !== false) return;
    if (!/^(https?:|mailto:|tel:)/i.test(href)) return;
    if (props.host.openLink) props.host.openLink(href);
    else window.open(href, "_blank", "noopener");
  };

  // A click (not a drag) on a block's grip opens "Turn into" for that block. The grip sits left of its block, level with
  // its first line: the block is found from that height.
  const onGripClick = (e: React.MouseEvent) => {
    const grip = (e.target as HTMLElement).closest(".milkdown-block-handle .operation-item:last-child");
    if (!grip || props.editable === false) return;
    const crepe = crepeRef.current;
    if (!crepe) return;
    e.preventDefault();
    e.stopPropagation();
    crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const g = grip.getBoundingClientRect();
      const box = view.dom.getBoundingClientRect();
      const hit = view.posAtCoords({ left: box.left + Math.min(40, box.width / 2), top: g.top + g.height / 2 });
      if (hit) openTurnInto(view, hit.pos);
    });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowUp" || !props.onExitTop || e.shiftKey || e.metaKey || e.altKey) return;
    const crepe = crepeRef.current;
    if (!crepe) return;
    crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { selection, doc } = view.state;
      if (!selection.empty) return;
      const first = Selection.atStart(doc);
      if (selection.from === first.from && view.endOfTextblock("up")) {
        e.preventDefault();
        props.onExitTop?.();
      }
    });
  };

  return (
    <div
      ref={rootEl}
      className={`nte-root${props.touch ? " is-touch" : ""}`}
      onClick={(e) => {
        onGripClick(e);
        if (!e.defaultPrevented) onClick(e);
      }}
      onKeyDown={onKeyDown}
      // A middle-click follows a link without onClick: only a web page may open that way.
      onAuxClick={(e) => {
        const a = (e.target as HTMLElement).closest("a[href]");
        if (a && !/^https?:\/\//i.test(a.getAttribute("href") ?? "")) e.preventDefault();
      }}
      data-ready={ready || undefined}
    />
  );
});

function applyCodeTheme(crepe: Crepe, theme: "light" | "dark", dark: CodeTheme | null): void {
  crepe.editor.action(setCodeMirrorTheme(theme === "dark" && dark ? dark : []));
}
