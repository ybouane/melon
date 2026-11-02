/**
 * Notes pane (PLAN.md §9.5). Markdown vault, Obsidian-compatible. Left: searchable note list across the
 * Space's attached folders. Right: a **CodeMirror 6** markdown editor (the plan's notes editor) with
 * autosave, a rendered preview and live backlinks. Files are the source of truth.
 *
 * A Space with no attached folder keeps its notes in a `notes/` folder inside the Space, through fs.*
 * (the notes tool may call those, and they also work on remote Spaces).
 *
 * The title field edits the note's leading `# heading`, the same line the Core reads a note's title from, and the
 * editor shows the rest of the file. A note's file name is chosen once, when the note is first saved.
 */
import { markdown } from "@codemirror/lang-markdown";
import CodeMirror, { EditorView } from "@uiw/react-codemirror";
import DOMPurify from "dompurify";
import { Marked } from "marked";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useCoreEvent } from "@melon/client";
import { Segmented, Spinner } from "@melon/ui";
import type { Backlink, Note, Space, SpaceId } from "@melon/types";
import { nativeMenu } from "../nativeMenu.js";
import { getTheme, type Theme } from "../theme.js";
import { toolURL } from "../toolUrl.js";
import { paneParams } from "./util.js";
import {
  errorText,
  InlineError,
  LineIcon,
  openProseLink,
  PaneEmpty,
  PaneError,
  PROSE_CSS,
  relTime,
  RowSkeleton,
  SMALL_PANE_CSS,
} from "./WebPanes.js";

/** Where a Space with no attached folder keeps its notes, relative to the Space's folder. */
const SPACE_NOTES_DIR = "notes";
const AUTOSAVE_MS = 700;
const WIKILINK = /\[\[([^\]]+)\]\]/g;
const lastNoteKey = (spaceId: string) => `melon.notes.last.${spaceId}`;

type Client = ReturnType<typeof useClient>;
type SaveState = "saved" | "dirty" | "saving" | "error";

/** Where notes come from: attached folders through notes.*, or the Space's own folder through fs.*. */
interface Vault {
  /** Directory new notes are created in. */
  dir: string;
  /** Shown to the person, so they know where their files end up. */
  location: string;
  /** False when the Core can't reveal these paths (attached folders can sit outside the Space). */
  insideSpace: boolean;
  list(): Promise<Note[]>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  backlinks(path: string): Promise<Backlink[]>;
}

function titleFromContent(path: string, content: string): string {
  const h1 = /^#\s+(.+)$/m.exec(content);
  return h1?.[1]?.trim() ?? (path.split("/").pop() ?? path).replace(/\.md$/, "");
}

function openVault(client: Client, spaceId: SpaceId, space: Space): Vault {
  const folder = space.noteFolders[0];
  if (folder) {
    return {
      dir: folder,
      location: folder,
      insideSpace: false,
      list: async () => {
        // notes.list stamps every note with the time of the call rather than the file's. Such a stamp says nothing,
        // so it is dropped and the note just shows no time; real mtimes pass through once the Core sends them.
        const asked = Date.now();
        const notes = await client.call("notes.list", { spaceId });
        return notes.map((n) => (n.mtime >= asked ? { ...n, mtime: 0 } : n));
      },
      read: async (path) => (await client.call("notes.read", { spaceId, path })).content,
      write: (path, content) => client.call("notes.write", { spaceId, path, content }),
      backlinks: (path) => client.call("notes.backlinks", { spaceId, path }),
    };
  }

  // Read in list(), and what backlinks are worked out from: the same data the Core uses for attached folders.
  let contents = new Map<string, string>();
  let notes: Note[] = [];
  const walk = async (dir: string): Promise<Note[]> => {
    const entries = await client.call("fs.tree", { spaceId, dir });
    const found = await Promise.all(
      entries.map(async (e): Promise<Note[]> => {
        if (e.name.startsWith(".")) return [];
        if (e.kind === "dir") return walk(e.path);
        if (!e.name.endsWith(".md")) return [];
        const { content } = await client.call("fs.read", { spaceId, path: e.path });
        contents.set(e.path, content);
        return [
          {
            id: e.path as Note["id"],
            path: e.path,
            title: titleFromContent(e.path, content),
            links: [...content.matchAll(WIKILINK)].map((m) => (m[1] ?? "").split("|")[0]!.trim()),
            mtime: e.mtime ?? 0,
          },
        ];
      }),
    );
    return found.flat();
  };
  const root = space.folder?.path ?? "~";
  return {
    dir: SPACE_NOTES_DIR,
    location: `${root.replace(/\/$/, "")}/${SPACE_NOTES_DIR}`,
    insideSpace: !space.folder?.ssh,
    list: async () => {
      contents = new Map();
      try {
        notes = await walk(SPACE_NOTES_DIR);
      } catch (e) {
        // Over ssh a folder that doesn't exist yet is an error rather than an empty listing.
        if (!space.folder?.ssh) throw e;
        notes = [];
      }
      return notes;
    },
    read: async (path) => (await client.call("fs.read", { spaceId, path })).content,
    write: async (path, content) => {
      await client.call("fs.mkdir", { spaceId, path: path.slice(0, path.lastIndexOf("/")) });
      await client.call("fs.write", { spaceId, path, content });
    },
    backlinks: async (path) => {
      const target = notes.find((n) => n.path === path);
      const title = target?.title ?? titleFromContent(path, "");
      return notes
        .filter((n) => n.path !== path && n.links.some((l) => l === title || l === path))
        .map((n) => ({
          from: n.id,
          fromTitle: n.title,
          context:
            (contents.get(n.path) ?? "")
              .split("\n")
              .find((l) => l.includes(`[[${title}`))
              ?.trim()
              .slice(0, 240) ?? "",
        }));
    },
  };
}

/** The open note. `path` is null for a new note that has no file yet. */
interface Doc {
  id: number;
  path: string | null;
  title: string;
  body: string;
  /** The heading exactly as it is on disk, so opening and saving a note never reformats it. */
  head: string;
  headTitle: string;
  /** What is on disk: the note is dirty when serialize() differs from it. */
  saved: string;
}

let docSeq = 0;

function parseDoc(path: string | null, raw: string, fallbackTitle: string, id = ++docSeq): Doc {
  const m = /^#[ \t]+([^\r\n]+)(?:\r?\n)*/.exec(raw);
  if (m) {
    const title = m[1]!.trim();
    return { id, path, title, body: raw.slice(m[0].length), head: m[0], headTitle: title, saved: raw };
  }
  return { id, path, title: fallbackTitle, body: raw, head: "", headTitle: fallbackTitle, saved: raw };
}

function serialize(d: Doc): string {
  const title = d.title.trim();
  if (title === d.headTitle) {
    // A heading-only file may have no newline to separate it from text typed below it.
    const needsBreak = d.head && d.body && !d.head.endsWith("\n");
    return `${d.head}${needsBreak ? "\n\n" : ""}${d.body}`;
  }
  return title ? `# ${title}\n\n${d.body}` : d.body;
}

function fileNameFor(title: string): string {
  return (
    title
      .replace(/[/\\:*?"<>|#^[\]]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+/, "")
      .trim()
      .slice(0, 80) || "Untitled"
  );
}

async function freePath(vault: Vault, title: string): Promise<string> {
  // Ask again rather than trust the list on screen: overwriting a file here would lose a note.
  const taken = new Set((await vault.list()).map((n) => n.path.toLowerCase()));
  const base = `${vault.dir.replace(/\/$/, "")}/${fileNameFor(title)}`;
  let path = `${base}.md`;
  for (let i = 2; taken.has(path.toLowerCase()); i++) path = `${base} ${i}.md`;
  return path;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

const WIKILINK_HREF = "#note:";

/** Markdown with [[wikilinks]]. As an extension, so links written inside code stay plain text. */
const notesMarked = new Marked({
  extensions: [
    {
      name: "wikilink",
      level: "inline",
      start: (src) => src.indexOf("[["),
      tokenizer(src) {
        const m = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(src);
        if (!m) return undefined;
        return { type: "wikilink", raw: m[0], target: m[1]!.trim(), label: (m[2] ?? m[1]!).trim() };
      },
      renderer: (token) =>
        `<a href="${WIKILINK_HREF}${encodeURIComponent(token.target as string)}">${escapeHtml(token.label as string)}</a>`,
    },
  ],
});

const currentTheme = (): Theme => (document.documentElement.dataset.theme as Theme | undefined) ?? getTheme();

const EDITOR_EXTENSIONS = [markdown(), EditorView.lineWrapping];
const EDITOR_SETUP = {
  lineNumbers: false,
  foldGutter: false,
  highlightActiveLine: false,
  highlightActiveLineGutter: false,
};

function rememberLast(spaceId: string, path: string | null): void {
  try {
    if (path) localStorage.setItem(lastNoteKey(spaceId), path);
    else localStorage.removeItem(lastNoteKey(spaceId));
  } catch {
    /* only a convenience: the pane just opens with nothing selected */
  }
}

function recallLast(spaceId: string): string | null {
  try {
    return localStorage.getItem(lastNoteKey(spaceId));
  } catch {
    return null;
  }
}

export function NotesPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId, path: requestedPath } = paneParams(props);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [location, setLocation] = useState("");
  const [insideSpace, setInsideSpace] = useState(false);
  const [filter, setFilter] = useState("");
  const [doc, setDoc] = useState<Doc | null>(null);
  const [opening, setOpening] = useState<Note | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [save, setSave] = useState<SaveState>("saved");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Record<string, number>>({});
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [mode, setMode] = useState<"write" | "preview">("write");
  const [theme, setTheme] = useState<Theme>(currentTheme);
  const [, setTick] = useState(0);

  const vault = useRef<Vault | null>(null);
  const docRef = useRef<Doc | null>(null);
  const notesRef = useRef<Note[]>([]);
  const timer = useRef<number | undefined>(undefined);
  const writes = useRef<Promise<boolean>>(Promise.resolve(true));
  const createdPaths = useRef(new Map<number, string>());
  const openSeq = useRef(0);
  const titleFocused = useRef(false);
  const focusTitleNext = useRef(false);
  const focusEditorNext = useRef(false);
  const restored = useRef(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const listEl = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);

  const showDoc = (d: Doc | null) => {
    docRef.current = d;
    setDoc(d);
  };

  const refresh = useCallback(async (): Promise<Note[] | null> => {
    if (!spaceId) return null;
    try {
      const space = await client.call("spaces.get", { id: spaceId });
      if (!space) throw new Error("This Space no longer exists.");
      const v = openVault(client, spaceId, space);
      vault.current = v;
      setLocation(v.location);
      setInsideSpace(v.insideSpace);
      const list = await v.list();
      notesRef.current = list;
      setNotes(list);
      setListError(null);
      return list;
    } catch (e) {
      setListError(errorText(e));
      return null;
    }
  }, [client, spaceId]);

  /** Write the open note if it changed. Writes run one at a time, in order. Resolves false if it failed. */
  const flush = useCallback((): Promise<boolean> => {
    window.clearTimeout(timer.current);
    const d = docRef.current;
    if (!d || !spaceId || serialize(d) === d.saved) return writes.current.then(() => true);
    const text = serialize(d);
    setSave("saving");
    setSaveError(null);
    writes.current = writes.current.then(async () => {
      const v = vault.current;
      if (!v) return false;
      try {
        const path = d.path ?? createdPaths.current.get(d.id) ?? (await freePath(v, d.title));
        createdPaths.current.set(d.id, path);
        await v.write(path, text);
        setSavedAt((m) => ({ ...m, [path]: Date.now() }));
        const cur = docRef.current;
        if (cur?.id === d.id) {
          const next = { ...cur, path, saved: text };
          docRef.current = next;
          setDoc(next);
          setSave(serialize(next) === text ? "saved" : "dirty");
          rememberLast(spaceId, path);
        }
        void refresh();
        return true;
      } catch (e) {
        if (docRef.current?.id === d.id) setSave("error");
        setSaveError(errorText(e));
        return false;
      }
    });
    return writes.current;
  }, [refresh, spaceId]);

  const edit = (patch: Partial<Doc>) => {
    const d = docRef.current;
    if (!d) return;
    const next = { ...d, ...patch };
    showDoc(next);
    const dirty = serialize(next) !== next.saved;
    setSave(dirty ? "dirty" : "saved");
    window.clearTimeout(timer.current);
    // A new note's file is named after its title, so wait until the title has been finished.
    if (dirty && !(next.path === null && titleFocused.current)) {
      timer.current = window.setTimeout(() => void flush(), AUTOSAVE_MS);
    }
  };

  const open = useCallback(
    async (n: Note) => {
      if (docRef.current?.path === n.path || !spaceId) return;
      if (!(await flush())) return; // never leave a note whose changes didn't reach the disk
      const v = vault.current;
      if (!v) return;
      const seq = ++openSeq.current;
      showDoc(null);
      setOpening(n);
      setOpenError(null);
      setBacklinks([]);
      setSave("saved");
      try {
        const [raw, links] = await Promise.all([v.read(n.path), v.backlinks(n.path).catch(() => [])]);
        if (seq !== openSeq.current) return;
        showDoc(parseDoc(n.path, raw, n.title));
        setBacklinks(links);
        setOpening(null);
        rememberLast(spaceId, n.path);
      } catch (e) {
        if (seq === openSeq.current) setOpenError(errorText(e));
      }
    },
    [flush, spaceId],
  );

  const newNote = async (title = "") => {
    if (!(await flush()) || !vault.current) return;
    openSeq.current++;
    focusTitleNext.current = true;
    setOpening(null);
    setOpenError(null);
    setBacklinks([]);
    setMode("write");
    setFilter("");
    setSave(title ? "dirty" : "saved");
    showDoc({ ...parseDoc(null, "", ""), title });
  };

  const close = async () => {
    if (!(await flush()) || !spaceId) return;
    openSeq.current++;
    showDoc(null);
    setOpening(null);
    setOpenError(null);
    setBacklinks([]);
    rememberLast(spaceId, null);
  };

  useEffect(() => {
    if (!focusTitleNext.current || !doc) return;
    focusTitleNext.current = false;
    titleInput.current?.focus();
  }, [doc]);

  // First load: open what was asked for (a search hit), else the note open last time.
  useEffect(() => {
    if (!spaceId) return;
    restored.current = false;
    void refresh().then((list) => {
      if (!list || restored.current) return;
      restored.current = true;
      const wanted = requestedPath
        ? list.find((n) => n.path === requestedPath || n.path.endsWith(`/${requestedPath}`))
        : list.find((n) => n.path === recallLast(spaceId));
      if (wanted) void open(wanted);
    });
  }, [refresh, spaceId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Changed on disk or by another tab: refresh the list, and the open note if it has nothing unsaved.
  const externalTimer = useRef<number | undefined>(undefined);
  const onExternalChange = () => {
    window.clearTimeout(externalTimer.current);
    externalTimer.current = window.setTimeout(async () => {
      await refresh();
      const d = docRef.current;
      if (!d?.path || serialize(d) !== d.saved) return;
      const raw = await vault.current?.read(d.path).catch(() => null);
      // Any edit or save while reading replaces the doc object, and then this read is already out of date.
      if (raw == null || docRef.current !== d || raw === d.saved) return;
      showDoc(parseDoc(d.path, raw, d.headTitle, d.id));
    }, 250);
  };
  useCoreEvent("notes.changed", (p) => {
    if (p.spaceId === spaceId) onExternalChange();
  });
  useCoreEvent("fs.changed", (p) => {
    if (
      p.spaceId === spaceId &&
      vault.current?.dir === SPACE_NOTES_DIR &&
      p.event.path.startsWith(`${SPACE_NOTES_DIR}/`)
    )
      onExternalChange();
  });
  useCoreEvent("space.updated", (p) => {
    if (p.space.id === spaceId) void refresh();
  });

  useEffect(() => {
    const onTheme = () => setTheme(currentTheme());
    const onLeave = () => void flush();
    const tick = window.setInterval(() => setTick((n) => n + 1), 30000);
    window.addEventListener("melon-theme", onTheme);
    window.addEventListener("pagehide", onLeave);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener("melon-theme", onTheme);
      window.removeEventListener("pagehide", onLeave);
      void flush();
    };
  }, [flush]);

  const previewHtml = useMemo(
    () => (mode === "preview" && doc ? DOMPurify.sanitize(notesMarked.parse(doc.body, { async: false })) : ""),
    [mode, doc],
  );

  const editedAt = (n: Note) => Math.max(savedAt[n.path] ?? 0, n.mtime);
  const visibleNotes = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    const matching = (notes ?? []).filter((n) => {
      const hay = `${n.title} ${n.path.split("/").pop()}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    return matching.sort((a, b) => editedAt(b) - editedAt(a) || a.title.localeCompare(b.title));
  }, [notes, filter, savedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const activePath = doc?.path ?? opening?.path ?? null;

  const focusRow = (path: string) =>
    [...(listEl.current?.querySelectorAll<HTMLElement>("[data-note]") ?? [])]
      .find((el) => el.dataset.note === path)
      ?.focus();

  const onRowKey = (e: KeyboardEvent, n: Note) => {
    const i = visibleNotes.indexOf(n);
    const go = (target: Note | undefined) => {
      e.preventDefault();
      if (!target) return;
      focusRow(target.path);
      void open(target);
    };
    if (e.key === "ArrowDown") go(visibleNotes[i + 1]);
    else if (e.key === "ArrowUp") {
      if (i === 0) {
        e.preventDefault();
        filterInput.current?.focus();
      } else go(visibleNotes[i - 1]);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (docRef.current?.path === n.path) editor.current?.focus();
      else {
        focusEditorNext.current = true;
        void open(n);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      filterInput.current?.focus();
    }
  };

  const onFilterKey = (e: KeyboardEvent) => {
    const first = visibleNotes[0];
    if (e.key === "ArrowDown" && first) {
      e.preventDefault();
      const target = visibleNotes.find((n) => n.path === activePath) ?? first;
      focusRow(target.path);
      void open(target);
    } else if (e.key === "Enter" && first) {
      e.preventDefault();
      void open(first);
    } else if (e.key === "Escape") {
      setFilter("");
    }
  };

  const onRowMenu = async (e: MouseEvent, n: Note) => {
    e.preventDefault();
    const picked = await nativeMenu(
      [
        { id: "open", label: "Open" },
        ...(insideSpace ? [{ id: "editor", label: "Open in Editor" }] : []),
        { type: "separator" as const },
        { id: "copy", label: "Copy path" },
        ...(insideSpace ? [{ id: "reveal", label: "Reveal in Finder" }] : []),
      ],
      e.clientX,
      e.clientY,
    );
    if (picked === "open") void open(n);
    else if (picked === "editor") window.open(toolURL("editor", { spaceId, path: n.path }), "_blank");
    else if (picked === "copy") void navigator.clipboard.writeText(n.path).catch(() => {});
    else if (picked === "reveal" && spaceId) void client.call("fs.reveal", { spaceId, path: n.path }).catch(() => {});
  };

  const onPreviewClick = (e: MouseEvent) => {
    const href = (e.target as HTMLElement).closest("a")?.getAttribute("href") ?? "";
    if (!href.startsWith(WIKILINK_HREF)) return openProseLink(e);
    e.preventDefault();
    const target = decodeURIComponent(href.slice(WIKILINK_HREF.length));
    const linked = notesRef.current.find((n) => n.title === target || n.path === target);
    // A link to a note that doesn't exist yet starts it, as in Obsidian.
    if (linked) void open(linked);
    else void newNote(target);
  };

  if (!spaceId)
    return (
      <div className="pane">
        <style>{SMALL_PANE_CSS}</style>
        <PaneEmpty icon="note" title="Open a Space to see its notes" />
      </div>
    );

  if (notes === null)
    return (
      <div className="pane">
        <style>{SMALL_PANE_CSS + CSS}</style>
        {listError ? (
          <PaneError title="Couldn't load notes" message={listError} onRetry={() => void refresh()} />
        ) : (
          <div className="nt-grid">
            <div className="nt-side">
              <div className="mln-bar" />
              <RowSkeleton rows={6} twoLine />
            </div>
            <div className="nt-main">
              <div className="mln-bar" />
            </div>
          </div>
        )}
      </div>
    );

  if (notes.length === 0 && !doc && !opening)
    return (
      <div className="pane">
        <style>{SMALL_PANE_CSS + CSS}</style>
        <PaneEmpty
          icon="note"
          title="No notes yet"
          hint={<>Notes are Markdown files, saved in <code>{location.split("/").slice(-2).join("/")}</code> in this project.</>}
          action={
            <button className="mln-btn mln-btn--primary" onClick={() => void newNote()}>
              <LineIcon name="plus" size={14} />
              New note
            </button>
          }
        />
      </div>
    );

  const docIsListed = !!doc?.path && notes.some((n) => n.path === doc.path);
  const words = doc ? (doc.body.trim().match(/\S+/g)?.length ?? 0) : 0;
  const docTime = doc?.path ? (savedAt[doc.path] ?? notes.find((n) => n.path === doc.path)?.mtime ?? 0) : 0;

  return (
    <div
      className="pane"
      onKeyDown={(e) => {
        if (e.metaKey && e.key === "s") {
          e.preventDefault();
          void flush();
        }
      }}
    >
      <style>{SMALL_PANE_CSS + PROSE_CSS + CSS}</style>
      <div className={`nt-grid${doc || opening ? " has-doc" : ""}`}>
        <div className="nt-side">
          <div className="mln-bar">
            <input
              ref={filterInput}
              className="sp-input"
              value={filter}
              aria-label="Search notes"
              placeholder="Search titles"
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={onFilterKey}
            />
            <button className="mln-icon-btn" title="New note" aria-label="New note" onClick={() => void newNote()}>
              <LineIcon name="plus" />
            </button>
          </div>
          {listError && (
            <InlineError message={listError} onRetry={() => void refresh()} onDismiss={() => setListError(null)} />
          )}
          <div
            ref={listEl}
            className="pane-body sp-rows"
            role="listbox"
            aria-label="Notes"
            style={{ display: "block" }}
          >
            {doc && !docIsListed && !filter && (
              <div className="mln-listrow nt-row is-on" aria-current="true">
                <span className="nt-rowmain">
                  <span className="nt-rowtitle">{doc.title.trim() || "New note"}</span>
                  <span className="nt-rowsub">Not saved yet</span>
                </span>
              </div>
            )}
            {visibleNotes.map((n, i) => {
              const at = editedAt(n);
              const isActive = n.path === activePath;
              return (
                <button
                  key={n.id}
                  data-note={n.path}
                  role="option"
                  aria-selected={isActive}
                  tabIndex={isActive || (!activePath && i === 0) ? 0 : -1}
                  className={`mln-listrow nt-row${isActive ? " is-on" : ""}`}
                  onClick={() => void open(n)}
                  onKeyDown={(e) => onRowKey(e, n)}
                  onContextMenu={(e) => void onRowMenu(e, n)}
                >
                  <span className="nt-rowmain">
                    <span className="nt-rowtitle">{isActive && doc?.title.trim() ? doc.title : n.title}</span>
                    <span className="nt-rowsub" title={at ? new Date(at).toLocaleString() : n.path}>
                      {at ? relTime(at) : n.path.split("/").pop()}
                    </span>
                  </span>
                </button>
              );
            })}
            {filter && visibleNotes.length === 0 && (
              <div className="nt-nomatch">
                <div>No notes match "{filter}".</div>
                <button className="sp-link" onClick={() => void newNote(filter)}>
                  Create this note
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="nt-main">
          {doc ? (
            <>
              <div className="mln-bar">
                <button
                  className="mln-icon-btn nt-back"
                  title="Back to notes"
                  aria-label="Back to notes"
                  onClick={() => void close()}
                >
                  <LineIcon name="back" />
                </button>
                <button
                  className={`nt-status nt-status--${save}`}
                  disabled={save === "saved" || save === "saving"}
                  title={save === "saved" ? (doc.path ?? "") : "Save now (Command-S)"}
                  onClick={() => void flush()}
                >
                  {save === "saving" ? (
                    <Spinner />
                  ) : (
                    <LineIcon name={save === "error" ? "alert" : save === "dirty" ? "pencil" : "check"} size={14} />
                  )}
                  {save === "saving"
                    ? "Saving"
                    : save === "dirty"
                      ? "Save"
                      : save === "error"
                        ? "Couldn't save. Retry"
                        : doc.path
                          ? docTime
                            ? `Saved ${relTime(docTime)}`
                            : "Saved"
                          : "New note"}
                </button>
                <span className="mln-bar__spacer" />
                <span className="nt-words">{words === 1 ? "1 word" : `${words} words`}</span>
                <Segmented
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: "write", label: "Write" },
                    { value: "preview", label: "Preview" },
                  ]}
                />
              </div>
              {saveError && (
                <InlineError message={saveError} onRetry={() => void flush()} onDismiss={() => setSaveError(null)} />
              )}
              <input
                ref={titleInput}
                className="nt-title"
                value={doc.title}
                placeholder="Title"
                aria-label="Title"
                spellCheck={false}
                onFocus={() => (titleFocused.current = true)}
                onBlur={() => {
                  titleFocused.current = false;
                  void flush();
                }}
                onChange={(e) => edit({ title: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === "ArrowDown") {
                    e.preventDefault();
                    if (mode === "write") editor.current?.focus();
                  } else if (e.key === "Escape") {
                    if (!doc.path && !serialize(doc)) void close();
                    else e.currentTarget.blur();
                  }
                }}
              />
              {mode === "write" ? (
                <div className="nt-editor">
                  <CodeMirror
                    key={doc.id}
                    className="nt-cm"
                    value={doc.body}
                    theme={theme}
                    extensions={EDITOR_EXTENSIONS}
                    basicSetup={EDITOR_SETUP}
                    placeholder="Start writing"
                    onCreateEditor={(view) => {
                      editor.current = view;
                      if (focusEditorNext.current) view.focus();
                      focusEditorNext.current = false;
                    }}
                    onChange={(body) => edit({ body })}
                    height="100%"
                  />
                </div>
              ) : (
                <div className="nt-preview">
                  {doc.body.trim() ? (
                    <div
                      className="mln-prose"
                      onClick={onPreviewClick}
                      dangerouslySetInnerHTML={{ __html: previewHtml }}
                    />
                  ) : (
                    <div className="nt-previewempty">Nothing to preview yet.</div>
                  )}
                </div>
              )}
              {backlinks.length > 0 && (
                <div className="nt-backlinks">
                  <div className="sp-section">
                    Linked from <span className="sp-section__n">{backlinks.length}</span>
                  </div>
                  {backlinks.map((b, i) => (
                    <button
                      key={i}
                      className="mln-listrow nt-backlink"
                      title={b.context}
                      onClick={() => {
                        const from = notesRef.current.find((n) => n.id === b.from);
                        if (from) void open(from);
                      }}
                    >
                      <LineIcon name="link" size={14} />
                      <span className="nt-backname">{b.fromTitle}</span>
                      <span className="nt-backctx">{b.context}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : opening ? (
            openError ? (
              <>
                <div className="mln-bar">
                  <button
                    className="mln-icon-btn nt-back"
                    title="Back to notes"
                    aria-label="Back to notes"
                    onClick={() => void close()}
                  >
                    <LineIcon name="back" />
                  </button>
                </div>
                <PaneError title="Couldn't open this note" message={openError} onRetry={() => void open(opening)} />
              </>
            ) : (
              <>
                <div className="mln-bar" />
                <div className="nt-loading" aria-busy="true" aria-label="Loading">
                  <span className="mln-skeleton" style={{ width: "40%", height: 20 }} />
                  <span className="mln-skeleton" style={{ width: "86%" }} />
                  <span className="mln-skeleton" style={{ width: "72%" }} />
                  <span className="mln-skeleton" style={{ width: "79%" }} />
                </div>
              </>
            )
          ) : (
            <PaneEmpty
              icon="note"
              title="Select a note"
              hint="Pick one from the list to keep writing, or start a new one."
              action={
                <button className="mln-btn" onClick={() => void newNote()}>
                  <LineIcon name="plus" size={14} />
                  New note
                </button>
              }
            />
          )}
        </div>
      </div>
    </div>
  );
}

const CSS = `
.nt-grid{display:grid;grid-template-columns:240px minmax(0,1fr);flex:1;min-height:0;container-type:inline-size}
.nt-side{display:flex;flex-direction:column;min-width:0;min-height:0;border-right:1px solid var(--border-subtle)}
.nt-main{display:flex;flex-direction:column;min-width:0;min-height:0}
.nt-back{display:none;width:26px;height:26px}
.nt-row{min-height:44px;padding:5px 8px;cursor:pointer}
.nt-rowmain{display:flex;flex:1;flex-direction:column;gap:3px;min-width:0}
.nt-rowtitle{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.nt-rowsub{overflow:hidden;color:var(--text-faint);font-size:12px;white-space:nowrap;text-overflow:ellipsis}
.nt-nomatch{display:flex;flex-direction:column;align-items:center;gap:6px;padding:20px 12px;color:var(--text-muted);font-size:12px;text-align:center;overflow-wrap:anywhere}
.nt-status{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 8px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:12px/1 var(--font-ui);transition:background .14s var(--ease),color .14s var(--ease)}
.nt-status:disabled{color:var(--text-faint)}
.nt-status:not(:disabled){cursor:pointer}
.nt-status:not(:disabled):hover{background:var(--bg-hover);color:var(--text)}
.nt-status:not(:disabled):active{background:var(--bg-active)}
.nt-status:focus-visible{outline:none;box-shadow:var(--ring)}
.nt-status--error{color:var(--danger)}
.nt-status--error:not(:disabled):hover{color:var(--danger)}
.nt-words{margin-right:6px;color:var(--text-faint);font-size:12px;white-space:nowrap}
.nt-title{flex:none;width:100%;height:52px;padding:12px 24px 4px;border:0;background:transparent;color:var(--text);font:650 22px/1.2 var(--font-ui)}
.nt-title:focus{outline:none}
.nt-title::placeholder{color:var(--text-faint)}
.nt-editor{position:relative;flex:1;min-height:0}
.nt-cm{position:absolute;inset:0}
.nt-cm .cm-editor{background:transparent}
.nt-cm .cm-editor.cm-focused{outline:none}
.nt-cm .cm-scroller{font:14px/1.65 var(--font-ui)}
.nt-cm .cm-content{padding:4px 0 40px;caret-color:var(--accent-text)}
.nt-cm .cm-line{padding:0 24px}
.nt-cm .cm-gutters{display:none}
.nt-cm .cm-cursor{border-left-color:var(--accent-text)}
.nt-cm .cm-placeholder{color:var(--text-faint)}
.nt-cm .cm-selectionBackground{background:color-mix(in srgb,var(--accent) 30%,transparent)!important}
.nt-preview{flex:1;min-height:0;overflow:auto;padding:4px 24px 40px}
.nt-previewempty{color:var(--text-faint)}
.nt-loading{display:flex;flex-direction:column;gap:14px;padding:18px 24px}
.nt-backlinks{flex:none;max-height:140px;overflow:auto;padding:0 6px 6px;border-top:1px solid var(--border-subtle)}
.nt-backlink{color:var(--text-muted);font-size:12px;cursor:pointer}
.nt-backname{flex:none;max-width:40%;overflow:hidden;color:var(--text);white-space:nowrap;text-overflow:ellipsis}
.nt-backctx{flex:1;min-width:0;overflow:hidden;color:var(--text-faint);white-space:nowrap;text-overflow:ellipsis}
@container (max-width: 560px){
  .nt-side,.nt-main{grid-column:1/-1;grid-row:1;border-right:0}
  .nt-grid .nt-main{display:none}
  .nt-grid.has-doc .nt-main{display:flex}
  .nt-grid.has-doc .nt-side{display:none}
  .nt-back{display:inline-flex}
}
`;
