/**
 * Agent prose: marked + DOMPurify + highlight.js (docs/AGENT-SESSIONS.md D6), lazy mermaid, and the block-split
 * streaming render. A reply is split into top-level blocks; each finished block is rendered once and cached by its text
 * (module-level, so a virtualized row that remounts doesn't re-parse), and only the open last block re-parses while it
 * streams (T3 `ChatMarkdown.tsx`: "a streamed reply rescans only its open last block").
 */
import { memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
// Mermaid's own prebuilt browser bundle (loaded on first diagram): its ESM build split by our bundler loses the diagram
// detectors ("No diagram type detected").
import mermaidBundleUrl from "mermaid/dist/mermaid.min.js?url";
import { baseName, splitMarkdownBlocks } from "../agentModel.js";
import { CopyButton, ImageStrip, imagePathsIn } from "./ui.js";
import { ProseCtx } from "./context.js";
import { getHljs, loadHljs } from "./hljs.js";
import { codeLanguage, copyButtonHtml, copyCodeFrom, highlightCode } from "../codeBlock.js";
import { drawsRemote, loadImage, sanitizeReply } from "./safeHtml.js";

export { ProseCtx, getHljs, loadHljs };

marked.setOptions({ gfm: true, breaks: true });

// Syntax highlighting loads on first use (it's large); prose re-renders once it's ready.
export function useHljs(): boolean {
  const [ready, setReady] = useState(getHljs() != null);
  useEffect(() => {
    if (!ready) void loadHljs().then(() => setReady(true));
  }, [ready]);
  return ready;
}
export const escapeHtml = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);


marked.use({
  renderer: {
    code({ text, lang: lang0 }) {
      const l = (lang0 ?? "").trim().split(/\s+/)[0]!.toLowerCase();
      // Diagrams are drawn after render (see AssistantText); the source stays as the fallback text.
      if (l === "mermaid") return `<div class="ag-mermaid"><pre><code>${escapeHtml(text)}</code></pre></div>`;
      // The label (or an alias), else a confident read of the content (codeBlock.ts); shell has its own highlighter.
      const hljs = getHljs();
      const lang = codeLanguage(lang0, text, hljs);
      const body = highlightCode(text, lang, hljs);
      return `<div class="ag-pre">${copyButtonHtml("ag-codecopy")}<pre><code class="hljs${lang ? ` language-${escapeHtml(lang)}` : ""}">${body}</code></pre></div>`;
    },
  },
  hooks: {
    // Wide tables scroll inside their own box instead of widening the conversation.
    postprocess: (html) =>
      html.replace(/<table>/g, '<div class="ag-table"><table>').replace(/<\/table>/g, "</table></div>"),
  },
});

export function renderMarkdown(text: string): string {
  return sanitizeReply(marked.parse(text, { async: false }) as string);
}

/** Rendered finished blocks by text (an LRU): a block is parsed once, however often its row mounts. */
const BLOCK_CACHE = new Map<string, string>();
const BLOCK_CACHE_MAX = 600;
let blockCacheHl = false;
export function renderBlockCached(text: string): string {
  // Highlighting arriving changes every code block's HTML: start over once.
  const hl = getHljs() != null;
  if (hl !== blockCacheHl) {
    BLOCK_CACHE.clear();
    blockCacheHl = hl;
  }
  const hit = BLOCK_CACHE.get(text);
  if (hit != null) {
    BLOCK_CACHE.delete(text);
    BLOCK_CACHE.set(text, hit);
    return hit;
  }
  const html = renderMarkdown(text);
  BLOCK_CACHE.set(text, html);
  if (BLOCK_CACHE.size > BLOCK_CACHE_MAX) BLOCK_CACHE.delete(BLOCK_CACHE.keys().next().value!);
  return html;
}
/** Cache size (tests). */
export const blockCacheSize = (): number => BLOCK_CACHE.size;

/** A link target in agent prose that names a local file (relative, absolute or file://), with an optional line. */
export function fileTarget(href: string): { path: string; line?: number } | null {
  if (!href || /^(https?|mailto|tel|melon|data|blob|javascript):/i.test(href) || href.startsWith("#")) return null;
  let p = href.replace(/^file:\/\//i, "");
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep as typed */
  }
  const m = /^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)$/.exec(p);
  const path = m ? m[1]! : p;
  const line = m ? Number(m[2] ?? m[3]) : undefined;
  return path ? { path, ...(line ? { line } : {}) } : null;
}

/** `path` made absolute against the conversation's folder (the agent's cwd), `..` and `.` folded; absolute paths and
 *  `~` stay. Relative links in agent prose are relative to where the agent works, not to the Space's folder. */
export function resolveAgainst(path: string, cwd: string | null | undefined): string {
  // A Windows folder (`C:\Users\me\proj`, as the Core reports it there): the drive stays the first segment and the
  // result uses forward slashes, which every Windows API and the Core's file calls accept.
  const drive = /^([A-Za-z]:)[\\/]/.exec(cwd ?? "")?.[1];
  const winAbs = /^[A-Za-z]:[\\/]|^\\\\/.test(path);
  if (!cwd || path.startsWith("/") || path.startsWith("~") || winAbs) return winAbs ? path.replaceAll("\\", "/") : path;
  // A folder under the home directory (`~/proj`, as a remote server reports it) stays home-relative: it used to come
  // out as `/~/proj/…`, a path that doesn't exist, so the link opened nothing.
  const home = cwd === "~" || cwd.startsWith("~/");
  const out: string[] = [];
  const base = drive ? cwd.slice(drive.length) : home ? cwd.slice(1) : cwd;
  for (const part of `${base}/${path}`.split(drive ? /[\\/]/ : "/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return drive ? `${drive}/${out.join("/")}` : `${home ? "~/" : "/"}${out.join("/")}`;
}

/** `full` relative to the folder `cwd` when it is inside it (both as `resolveAgainst` writes them), else `full` itself. */
export function relativeTo(full: string, cwd: string | null | undefined): string {
  const root = (cwd ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
  return root && full.startsWith(root + "/") ? full.slice(root.length + 1) : full;
}

// Mermaid's own prebuilt browser bundle (loaded on first diagram): its ESM build split by our bundler loses the diagram
// detectors ("No diagram type detected").
type Mermaid = typeof import("mermaid").default;
let mermaidLoad: Promise<Mermaid> | null = null;
const loadMermaidScript = (): Promise<Mermaid> =>
  new Promise((resolve, reject) => {
    const w = window as unknown as { mermaid?: Mermaid };
    if (w.mermaid) return resolve(w.mermaid);
    const el = document.createElement("script");
    el.src = mermaidBundleUrl as string;
    el.onload = () => (w.mermaid ? resolve(w.mermaid) : reject(new Error("mermaid didn't load")));
    el.onerror = () => reject(new Error("mermaid didn't load"));
    document.head.appendChild(el);
  });
let mermaidSeq = 0;
async function drawMermaid(root: HTMLElement): Promise<void> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(".ag-mermaid:not([data-drawn])"));
  if (!blocks.length) return;
  for (const el of blocks) el.dataset.drawn = "1";
  // A diagram that can't be drawn keeps its source, with the reason underneath.
  const broken = (el: HTMLElement, e: unknown): void => {
    el.classList.add("is-broken");
    const note = document.createElement("div");
    note.className = "ag-mermaid__err";
    note.textContent = `Diagram not drawn: ${String((e as Error)?.message ?? e).split("\n")[0]}`;
    el.appendChild(note);
  };
  let mermaid: Mermaid;
  try {
    mermaid = await (mermaidLoad ??= loadMermaidScript().then((m) => {
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      // Plain SVG text labels (not HTML in foreignObject), so the sanitized SVG keeps them.
      m.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: dark ? "dark" : "neutral",
        fontFamily: "inherit",
        htmlLabels: false,
        flowchart: { htmlLabels: false },
      });
      return m;
    }));
  } catch (e) {
    mermaidLoad = null;
    for (const el of blocks) broken(el, e);
    return;
  }
  for (const el of blocks) {
    try {
      // The source is the block's own code text (the fallback that stays visible if drawing fails).
      const src = el.querySelector("code")?.textContent ?? "";
      if (drawsRemote(src)) throw new Error("it would load something from another site");
      const { svg } = await mermaid.render(`ag-mmd-${++mermaidSeq}`, src);
      el.innerHTML = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true, html: true },
        ADD_TAGS: ["foreignObject", "style"],
      });
      el.classList.add("is-drawn");
    } catch (e) {
      broken(el, e);
    }
  }
}

/** One top-level markdown block. Memoised, so while a reply streams only its last block re-renders (T3). */
export const ProseBlock = memo(function ProseBlock(props: { text: string; streaming?: boolean }): ReactNode {
  const ready = useHljs();
  // An unclosed fence is still being written: highlight it once it's complete. `ready` re-renders once highlighting loads.
  const html = useMemo(
    () => (props.streaming ? renderMarkdown(props.text) : renderBlockCached(props.text)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.text, props.streaming, ready],
  );
  const prose = useContext(ProseCtx);
  const ref = useRef<HTMLDivElement>(null);
  // After each render: draw diagrams (once the block is complete) and load local images.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!props.streaming) void drawMermaid(el);
    for (const img of Array.from(el.querySelectorAll<HTMLImageElement>("img"))) {
      img.loading = "lazy";
      const src = img.getAttribute("src") ?? "";
      const t = fileTarget(src);
      if (!t || img.dataset.local || !prose.readImage) continue;
      img.dataset.local = "1";
      img.removeAttribute("src");
      void prose.readImage(t.path).then((url) => {
        if (url) img.src = url;
        else {
          // Missing: say which file instead of leaving a gap.
          const note = document.createElement("span");
          note.className = "ag-img ag-img--missing";
          note.textContent = baseName(t.path);
          note.title = t.path;
          img.replaceWith(note);
        }
      });
    }
  }, [html, props.streaming, prose]);
  return <div ref={ref} className="ag-prose__block" dangerouslySetInnerHTML={{ __html: html }} />;
});

// A token that looks like a project file path (optionally with :line) — clicked inline-code opens it.
export function AssistantText(props: {
  text: string;
  streaming?: boolean;
  onOpen: (p: string, line?: number) => void;
  /** Whole-message copy button (off for reasoning). */
  copy?: boolean;
  /** Thumbnails of the image files the text names (a reply: "saved the screenshot to /tmp/shot.png"). */
  imageThumbs?: boolean;
}): ReactNode {
  const prose = useContext(ProseCtx);
  const blocks = useMemo(() => splitMarkdownBlocks(props.text), [props.text]);
  const named = useMemo(() => (props.imageThumbs && !props.streaming ? imagePathsIn(props.text) : []), [props.imageThumbs, props.streaming, props.text]);
  const thumbs = useMemo(
    () => named.map((p) => ({ label: p.split("/").pop() ?? p, title: p, load: () => prose.readImage?.(p) ?? Promise.resolve(null) })),
    [named.join("\n"), prose], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const onClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const remote = target.closest(".ag-loadimg");
    if (remote) {
      e.preventDefault();
      loadImage(remote);
      return;
    }
    const copyBtn = target.closest<HTMLButtonElement>(".ag-codecopy");
    if (copyBtn) {
      copyCodeFrom(copyBtn);
      return;
    }
    // Images open full size, with every image in the message as one gallery.
    const img = target.closest("img");
    if (img && img.src && !img.closest(".ag-mermaid")) {
      const all = Array.from(e.currentTarget.querySelectorAll<HTMLImageElement>(".ag-prose__block img"))
        .map((x) => x.src)
        .filter(Boolean);
      prose.showImages?.(all, Math.max(0, all.indexOf(img.src)));
      return;
    }
    // Links never navigate the agent tab: web links open a new tab, file links open the file in the editor.
    const a = target.closest("a");
    if (a) {
      e.preventDefault();
      const href = a.getAttribute("href") ?? "";
      const t = fileTarget(href);
      if (t) props.onOpen(t.path, t.line);
      else if (/^https?:/i.test(href)) window.open(href, "_blank");
      return;
    }
    const code = target.closest("code");
    const t = code?.textContent?.trim();
    if (t && FILE_TOKEN.test(t) && !code?.closest("pre")) {
      e.preventDefault();
      const [p, line] = t.split(":");
      props.onOpen(p!, line ? Number(line) : undefined);
    }
  };
  return (
    <div className="ag-say">
      <div className="ag-prose" onClick={onClick}>
        {blocks.map((b, i) => (
          <ProseBlock key={i} text={b} streaming={props.streaming && i === blocks.length - 1} />
        ))}
      </div>
      {thumbs.length > 0 && <ImageStrip sources={thumbs} className="ag-say__images" hideMissing />}
      {props.streaming && <span className="ag-caret" aria-hidden />}
      {!props.streaming && props.copy !== false && <CopyButton text={props.text} className="ag-copy" />}
    </div>
  );
}

// A token that looks like a project file path (optionally with :line) — clicked inline-code opens it.
export const FILE_TOKEN = /^[~]?[\w./@-]+\.[A-Za-z0-9]{1,8}(:\d+)?$/;
