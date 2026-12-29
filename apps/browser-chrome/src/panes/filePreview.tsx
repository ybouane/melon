/**
 * File classification + preview renderers for the editor pane. Images / PDFs / audio /
 * video / unknown-binary open in a non-editable PREVIEW (never Monaco — feeding binary bytes to Monaco
 * triggers the "unusual line terminators" warning and corrupts the file). Markdown / SVG / HTML are text,
 * so they edit in Monaco but also render a live preview (Code · Preview · Split). Everything else is text.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Marked, Renderer } from "marked";
import { locateTokens, tableRowLines, withSourceLines, type LineSpan } from "./mdSourceMap.js";
import { linkHref, sanitizeHtml, svgImageUrl } from "./safeHtml.js";
import { FileTypeIcon } from "./filesIcons.js";
import { formatBytes, kindLabel } from "./filesModel.js";
import { toolURL } from "../toolUrl.js";
import { useClient } from "@melon/client";
import type { SpaceId } from "@melon/types";
import { getHljs, loadHljs } from "./agents/hljs.js";
import { assetPaths, HTML_PREVIEW_SANDBOX, readInPieces, sandboxedHtml, type AssetAt, type LocalAssets } from "./htmlSandbox.js";
import { PRINT_CSS, previewSandbox } from "./printPreview.js";
import { codeLanguage, copyButtonHtml, copyCodeFrom, highlightCode } from "./codeBlock.js";
import { t as tr } from "@melon/i18n";

/** The preview's own Markdown renderer (not the shared `marked`, which agent replies configure their own way): code
 *  fences highlighted (once highlight.js has loaded) with a copy button. */
const md = new Marked({ gfm: true });
md.use({
  renderer: {
    code({ text, lang }) {
      const hljs = getHljs();
      const l = codeLanguage(lang, text, hljs);
      return `<div class="ed-pre">${copyButtonHtml("ed-codecopy")}<pre><code class="hljs${l ? ` language-${l}` : ""}">${highlightCode(text, l, hljs)}</code></pre></div>`;
    },
    // An image in the project (`![](img/shot.png)`, relative to the file) has no URL the preview could load: it's marked
    // for TextPreview to read from the Space. A web or data image keeps its src.
    image({ href, title, text }) {
      const attr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
      const t = title ? ` title="${attr(title)}"` : "";
      if (!href || /^(https?|data|blob):/i.test(href)) return `<img src="${attr(href ?? "")}" alt="${attr(text)}"${t}>`;
      return `<img data-local-src="${attr(href)}" alt="${attr(text)}"${t}>`;
    },
  },
});

/** A file's bytes as base64 from a computer that holds the read to `at.within`; null when it can't be read. */
function readPieces(client: ReturnType<typeof useClient>, spaceId: string, at: AssetAt): Promise<string | null> {
  return readInPieces((offset, length) => client.call("fs.readRange", { spaceId: spaceId as SpaceId, path: at.path, within: at.within, offset, length })).catch(() => null);
}

/** A local image named in a Markdown file, as a data URL; cached per Space and path while the page is open. */
const localImages = new Map<string, Promise<string | null>>();
function readLocalImage(client: ReturnType<typeof useClient>, spaceId: string, at: string | AssetAt): Promise<string | null> {
  // `within` is the folder the Core holds the read to (an HTML page's assets).
  const { path, within, absolute } = typeof at === "string" ? { path: at, within: undefined, absolute: undefined } : at;
  const key = `${spaceId}\n${within ?? ""}\n${path}`;
  let hit = localImages.get(key);
  if (!hit) {
    // A full path is only read by a computer that says it held it to the folder, which the piecewise read does.
    const whole = absolute
      ? readPieces(client, spaceId, at as AssetAt).then((data) => data ?? Promise.reject(new Error("not read")))
      : client
          .call("fs.readBase64", { spaceId: spaceId as SpaceId, path, ...(within ? { within } : {}) })
          .then((r) => r.dataBase64)
          .catch(async (e: { code?: string }) => {
            if (e?.code !== "too_large" || !within) throw e;
            const data = await readPieces(client, spaceId, { path, within });
            if (data == null) throw e;
            return data;
          });
    hit = whole
      .then((data) => `data:${mimeForExt(path)};base64,${data}`)
      .catch(() => {
        localImages.delete(key); // missing now, maybe there later: don't keep the failure
        return null;
      });
    if (localImages.size > 200) localImages.delete(localImages.keys().next().value!);
    localImages.set(key, hit);
  }
  return hit;
}

export type FileKind = "image" | "svg" | "markdown" | "html" | "pdf" | "video" | "audio" | "binary" | "text";
/** Text kinds that also have a rendered preview (Code · Preview · Split toggle in the status bar).
 *  HTML has the toggle too, but it's source first: it always opens as code, and Preview runs it in a sandbox. */
export const PREVIEWABLE_TEXT: FileKind[] = ["markdown", "svg", "html"];
/** Kinds that open in Preview rather than Code. */
export const PREVIEW_FIRST: FileKind[] = ["markdown", "svg"];
/** Kinds that are NOT editable — shown only as a preview, loaded as base64 bytes. */
export const MEDIA_KINDS: FileKind[] = ["image", "pdf", "video", "audio", "binary"];

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "apng"]);
const VIDEO = new Set(["mp4", "webm", "mov", "m4v", "mkv", "ogv"]);
const AUDIO = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"]);
const BINARY = new Set([
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "dmg",
  "pkg",
  "iso",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "wasm",
  "exe",
  "dll",
  "so",
  "dylib",
  "bin",
  "o",
  "a",
  "class",
  "jar",
  "node",
  "pyc",
  "pyd",
  "sqlite",
  "db",
  "dat",
  "lib",
  "obj",
]);
const MIME: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/mp4",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  opus: "audio/opus",
};

export function extOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export function classifyByExt(path: string): FileKind {
  const e = extOf(path);
  if (IMAGE.has(e)) return "image";
  if (e === "svg") return "svg";
  if (e === "md" || e === "markdown" || e === "mdx") return "markdown";
  if (e === "html" || e === "htm") return "html";
  if (e === "pdf") return "pdf";
  if (VIDEO.has(e)) return "video";
  if (AUDIO.has(e)) return "audio";
  if (BINARY.has(e)) return "binary";
  return "text";
}

export function mimeForExt(path: string): string {
  return MIME[extOf(path)] ?? "application/octet-stream";
}

/** A string read as UTF-8 that contains a NUL byte is binary (the editor must not touch it). */
export function looksBinary(text: string): boolean {
  return text.includes(String.fromCharCode(0));
}

/** Sniff an image MIME from the first bytes of a base64 blob (for extension-less files like "1"). */
export function imageMimeFromBase64(b64: string): string | null {
  let head = "";
  try {
    head = atob(b64.slice(0, 24));
  } catch {
    return null;
  }
  const b = (i: number) => head.charCodeAt(i);
  if (b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) return "image/png";
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "image/jpeg";
  if (head.startsWith("GIF8")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  if (head.startsWith("BM")) return "image/bmp";
  if (head.startsWith("%PDF")) return "application/pdf";
  return null;
}

/** Source lines of the tokens being rendered right now, read by the list-item renderer below. */
let renderingSpans: Map<object, LineSpan> | null = null;
md.use({
  renderer: {
    listitem(item) {
      return withSourceLines(Renderer.prototype.listitem.call(this, item), renderingSpans?.get(item));
    },
  },
});

/**
 * Markdown as sanitized HTML. Each block, list item and table row carries `data-source-line` / `data-source-end` (its
 * lines in `text`), which the editor's split view uses to keep the preview and the source in step.
 */
export function renderMarkdown(text: string): string {
  const src = text.replace(/\r\n?/g, "\n");
  const tokens = md.lexer(src);
  const spans = locateTokens(tokens, src);
  renderingSpans = spans;
  try {
    const html = tokens
      .map((tok) => {
        const one = md.parser(Object.assign([tok], { links: tokens.links }));
        return tok.type === "table" ? tableRowLines(one, spans.get(tok)) : withSourceLines(one, spans.get(tok));
      })
      .join("");
    return sanitizeHtml(html);
  } finally {
    renderingSpans = null;
  }
}

/** Resolve a link written in a file at `from` the way a Markdown viewer would: relative to that file's folder (`..` and
 *  `.` folded, a leading `/` or `~` kept as is). Works for absolute and Space-relative `from` paths alike. */
export function resolveFromFile(link: string, from: string | undefined): string {
  if (!from || link.startsWith("/") || link.startsWith("~")) return link;
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const out: string[] = [];
  for (const part of `${dir}/${link}`.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!from.startsWith("/")) out.push("..");
    } else out.push(part);
  }
  return (from.startsWith("/") ? "/" : "") + out.join("/");
}

/** A link in rendered markdown never navigates the tool (it would lose the buffer): a web link opens a tab, `#heading`
 *  scrolls the preview, and a file link (relative to the open file's folder; `#L12` picks a line) opens in Melon. */
function previewLinkHandler(filePath: string | undefined, spaceId: string | undefined) {
  return (e: ReactMouseEvent<HTMLElement>): void => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const raw = linkHref(a).trim();
    if (!raw) return;
    if (/^(https?|mailto):/i.test(raw)) {
      window.open(raw, "_blank");
      return;
    }
    if (raw.startsWith("#")) {
      const id = decodeURIComponent(raw.slice(1));
      const root = e.currentTarget;
      const el = root.querySelector(`[id="${CSS.escape(id)}"]`) ??
        [...root.querySelectorAll("h1,h2,h3,h4,h5,h6")].find((h) => slug(h.textContent ?? "") === slug(id));
      el?.scrollIntoView({ block: "start", behavior: "smooth" });
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^file:/i.test(raw)) return; // other schemes: nothing to open here
    let target = raw.replace(/^file:\/\//i, "");
    let line: number | undefined;
    const hash = target.indexOf("#");
    if (hash >= 0) {
      const m = /^L(\d+)/i.exec(target.slice(hash + 1));
      if (m) line = Number(m[1]);
      target = target.slice(0, hash);
    }
    target = target.split("?")[0]!;
    try {
      target = decodeURI(target);
    } catch {
      /* keep it as written */
    }
    if (!target) return;
    const params: Record<string, string> = { path: resolveFromFile(target, filePath), peek: "1" };
    if (spaceId) params.spaceId = spaceId;
    if (line) params.line = String(line);
    window.open(toolURL("editor", params), "_blank");
  };
}
/** Where "always allow web content" is kept: this device's editor, per Space. */
const webKey = (spaceId: string) => `melon.htmlPreview.web.${spaceId}`;
const webAlways = (spaceId: string | undefined): boolean => {
  try {
    return !!spaceId && localStorage.getItem(webKey(spaceId)) === "1";
  } catch {
    return false;
  }
};
const keepWebAlways = (spaceId: string, on: boolean): void => {
  try {
    if (on) localStorage.setItem(webKey(spaceId), "1");
    else localStorage.removeItem(webKey(spaceId));
  } catch {
    /* no storage: it lasts as long as the preview */
  }
};

/** An HTML file run in a sandboxed frame (see htmlSandbox.ts): no reach into Melon; local files it names are inlined. */
function SandboxedHtml({ text, path, spaceId }: { text: string; path?: string; spaceId?: string }): ReactNode {
  const client = useClient();
  const [doc, setDoc] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const ready = useRef(false);
  const token = useRef("");
  const [ver, setVer] = useState(0); // a new frame for each version of the page: it starts clean
  const [always, setAlways] = useState(() => webAlways(spaceId));
  const [once, setOnce] = useState<string | null>(null); // the file allowed this time
  const [blocked, setBlocked] = useState(false);
  const web = always || (once !== null && once === (path ?? ""));
  const [frameWeb, setFrameWeb] = useState(web); // the frame's own policy is chosen with the page it shows
  useEffect(() => setAlways(webAlways(spaceId)), [spaceId]);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      const assets: LocalAssets | undefined = spaceId
        ? {
            from: path,
            dataUrl: (at) => readLocalImage(client, spaceId, at),
            text: (at) =>
              at.absolute
                ? readPieces(client, spaceId, at).then((b64) => (b64 == null ? null : new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))))
                : client
                    .call("fs.read", { spaceId: spaceId as SpaceId, path: at.path, within: at.within })
                    .then((r) => r.content)
                    .catch(() => null),
          }
        : undefined;
      const signed = crypto.randomUUID();
      void sandboxedHtml(text, assets, { web, token: signed }).then((d) => {
        if (!live) return;
        ready.current = false;
        token.current = signed;
        setBlocked(false);
        setFrameWeb(web);
        setDoc(d);
        setVer((v) => v + 1);
      });
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [text, path, spaceId, client, web]);
  const send = useCallback(() => {
    if (ready.current && doc != null) frame.current?.contentWindow?.postMessage({ doc }, "*");
  }, [doc]);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || !e.data) return;
      // Once per frame: a page asking again would be handed the helper's token.
      if (e.data.ready) {
        if (ready.current) return;
        ready.current = true;
        send();
      } else if (token.current && e.data.melonPreview === token.current) {
        if (e.data.blocked) setBlocked(true);
        else if (typeof e.data.link === "string") void openPreviewLink(client, e.data.link, path, spaceId);
      }
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [send, client, path, spaceId]);
  useEffect(send, [send]);
  const stop = () => {
    if (spaceId) keepWebAlways(spaceId, false);
    setAlways(false);
    setOnce(null);
  };
  // Its own document (with its own policy: a frame made from a string would inherit this page's, which allows no
  // inline script), told what to show.
  return (
    <div className="ed-preview-html">
      {blocked && !web ? (
        <div className="ed-preview-web">
          <span>{tr("This page tried to load content from the web.")}</span>
          <button className="mln-btn" onClick={() => setOnce(path ?? "")}>{tr("Allow once")}</button>
          {spaceId && (
            <button
              className="mln-btn"
              onClick={() => {
                keepWebAlways(spaceId, true);
                setAlways(true);
              }}
            >{tr("Always in this Space")}</button>
          )}
        </div>
      ) : web ? (
        <div className="ed-preview-web">
          <span>{always ? tr("Web content is allowed in this Space.") : tr("Web content is allowed.")}</span>
          <button className="mln-btn" onClick={stop}>{tr("Stop allowing")}</button>
        </div>
      ) : null}
      <iframe
        key={ver}
        ref={frame}
        className="ed-preview-frame"
        sandbox={previewSandbox(HTML_PREVIEW_SANDBOX)}
        referrerPolicy="no-referrer"
        src={new URL(frameWeb ? "html-sandbox.html?web=1" : "html-sandbox.html", window.location.href).toString()}
        title={tr("preview")}
      />
    </div>
  );
}

/** A link clicked in an HTML preview: a web one opens a tab, one naming a file of the Space opens it in Melon. */
async function openPreviewLink(client: ReturnType<typeof useClient>, raw: string, from: string | undefined, spaceId: string | undefined): Promise<void> {
  const href = raw.startsWith("//") ? `https:${raw}` : raw;
  if (/^(https?|mailto):/i.test(href)) {
    window.open(href, "_blank");
    return;
  }
  if (!spaceId) return;
  for (const at of assetPaths(href, from, "link")) {
    const there = await client
      .call("fs.readRange", { spaceId: spaceId as SpaceId, path: at.path, within: at.within, offset: 0, length: 1 })
      .then((r) => !!r.held)
      .catch(() => false);
    if (!there) continue;
    window.open(toolURL("editor", { path: at.path, peek: "1", spaceId }), "_blank");
    return;
  }
}

const slug = (s: string) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");

/** Live preview for a previewable TEXT file (markdown / svg / html) given its source text. */
export function TextPreview({
  kind,
  text,
  path,
  spaceId,
}: {
  kind: FileKind;
  text: string;
  /** The file being previewed: its links are relative to its folder. */
  path?: string;
  spaceId?: string;
}): ReactNode {
  const onLink = useMemo(() => previewLinkHandler(path, spaceId), [path, spaceId]);
  // Highlighting loads on first use; the preview renders again once it's there.
  const [hl, setHl] = useState(getHljs() != null);
  useEffect(() => {
    if (kind === "markdown" && !hl) void loadHljs().then(() => setHl(true));
  }, [kind, hl]);
  const html = useMemo(() => (kind === "markdown" ? renderMarkdown(text) : ""), [kind, text, hl]);
  const svgUrl = useMemo(() => (kind === "svg" ? svgImageUrl(text, getComputedStyle(document.body).color) : null), [kind, text]);
  // Local images: read from the Space, relative to the file's folder (as its links are).
  const client = useClient();
  const mdRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = mdRef.current;
    if (!el || kind !== "markdown") return;
    for (const img of Array.from(el.querySelectorAll<HTMLImageElement>("img[data-local-src]"))) {
      let src = img.dataset.localSrc!.replace(/^file:\/\//i, "").split(/[?#]/)[0]!;
      try {
        src = decodeURI(src);
      } catch {
        /* keep it as written */
      }
      const full = resolveFromFile(src, path);
      if (!spaceId || !full) continue;
      void readLocalImage(client, spaceId, full).then((url) => {
        if (url) {
          img.src = url;
          img.dataset.path = full;
        }
        else {
          img.alt = img.alt || full;
          img.title = tr("Not found: {full}", { full });
          img.classList.add("ed-img-missing");
        }
      });
    }
  }, [html, kind, path, spaceId, client]);
  const onClick = (e: ReactMouseEvent<HTMLElement>) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>(".ed-codecopy");
    if (btn) {
      e.preventDefault();
      copyCodeFrom(btn);
      return;
    }
    onLink(e);
  };
  if (kind === "html") return <SandboxedHtml text={text} path={path} spaceId={spaceId} />;
  if (kind === "svg") {
    return (
      <div className="ed-preview-svg">
        <div className="ed-svg-stage">{svgUrl && <img src={svgUrl} alt={path?.split("/").pop() ?? tr("SVG")} />}</div>
      </div>
    );
  }
  return <div ref={mdRef} className="ed-preview ed-md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Non-editable preview for media / binary, given base64 bytes + the resolved MIME. `actions` sit on the
 *  binary card, the only kind with nothing to look at. */
export function MediaPreview({
  kind,
  mime,
  dataBase64,
  blob,
  name,
  path,
  size,
  actions,
}: {
  kind: FileKind;
  mime: string;
  /** The bytes: base64 (small files), or a Blob read in pieces (any size). */
  dataBase64?: string;
  blob?: Blob;
  name: string;
  /** The file's path in the Space (what "Copy Image Path" gives). */
  path?: string;
  size?: number;
  actions?: ReactNode;
}): ReactNode {
  const blobUrl = useMemo(() => (blob ? URL.createObjectURL(blob.type ? blob : new Blob([blob], { type: mime })) : null), [blob, mime]);
  useEffect(() => () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }, [blobUrl]);
  const url = useMemo(() => blobUrl ?? `data:${mime};base64,${dataBase64 ?? ""}`, [blobUrl, mime, dataBase64]);
  const [dims, setDims] = useState<string | null>(null);
  if (kind === "image") {
    return (
      <div className="ed-media ed-media-check">
        <img
          src={url}
          alt={name}
          data-path={path}
          onLoad={(e) => setDims(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)}
        />
        <div className="ed-media-meta">{[dims, formatBytes(size)].filter(Boolean).join(" · ")}</div>
      </div>
    );
  }
  if (kind === "pdf") return <iframe className="ed-media-frame" src={url} title={name} />;
  if (kind === "video")
    return (
      <div className="ed-media">
        <video src={url} controls />
      </div>
    );
  if (kind === "audio")
    return (
      <div className="ed-media">
        <audio src={url} controls />
        <div className="ed-media-meta">{name}</div>
      </div>
    );
  // Generic binary: nothing to render, so say what it is and offer the way out.
  return (
    <div className="mln-empty">
      <div className="mln-empty__icon">
        <FileTypeIcon entry={{ name, kind: "file" }} size={22} />
      </div>
      <div className="mln-empty__title">{name}</div>
      <div className="mln-empty__hint">{tr("{value}. This is a binary file, so it can't be shown as text.", { value: [kindLabel({ name, kind: "file" }), formatBytes(size)].filter(Boolean).join(" · ") })}</div>
      {actions}
    </div>
  );
}

/** A file being read in pieces: how far along, how fast. */
export interface LoadProgress {
  done: number;
  total: number;
  startedAt: number;
}

/** "about 15 s left" / "about 2 min left". */
function timeLeft(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `about ${Math.max(1, Math.round(seconds))} s left`;
  return tr("about {value} min left", { value: Math.round(seconds / 60) });
}

/**
 * Loading a file: the given placeholder at first (most files are there at once); after a moment, for one big enough
 * to take a while, a real progress bar with the amount read, the speed and the time left.
 */
export function FileLoadProgress({ progress, name, placeholder }: { progress: LoadProgress | null; name: string; placeholder: ReactNode }): ReactNode {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 1200);
    return () => clearTimeout(t);
  }, []);
  if (!late || !progress || progress.total < 4 * 1024 * 1024) return placeholder;
  const elapsed = Math.max(0.001, (Date.now() - progress.startedAt) / 1000);
  const speed = progress.done / elapsed;
  const pct = Math.min(100, (progress.done / progress.total) * 100);
  const left = speed > 0 ? (progress.total - progress.done) / speed : NaN;
  return (
    <div className="ed-load" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label={tr("Loading {name}", { name })}>
      <div className="ed-load__name">
        <FileTypeIcon entry={{ name, kind: "file" }} size={18} />
        <span>{name}</span>
      </div>
      <div className="ed-load__bar">
        <span style={{ width: `${Math.max(2, pct)}%` }} />
      </div>
      <div className="ed-load__meta">
        <span>{tr("{value} of {value2}", { value: formatBytes(progress.done), value2: formatBytes(progress.total) })}</span>
        <span>{[speed > 0 ? `${formatBytes(speed)}/s` : "", timeLeft(left)].filter(Boolean).join(" · ")}</span>
      </div>
    </div>
  );
}

/** Styles for the previews above, shared by the Editor and the Files Quick Look panel. */
export const PREVIEW_CSS = `
.ed-load{display:flex;flex-direction:column;gap:10px;width:min(420px,80%);margin:18vh auto 0;font-size:12.5px;color:var(--text-muted)}
.ed-load__name{display:flex;align-items:center;gap:8px;color:var(--text);font-size:13.5px;font-weight:600;min-width:0}
.ed-load__name span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ed-load__bar{height:6px;border-radius:3px;background:var(--bg-sunken);overflow:hidden}
.ed-load__bar span{display:block;height:100%;border-radius:3px;background:var(--accent);transition:width .25s var(--ease)}
.ed-load__meta{display:flex;justify-content:space-between;gap:12px;font-variant-numeric:tabular-nums}
.ed-preview{padding:24px 28px;max-width:860px;margin:0 auto}
${PRINT_CSS}
.ed-preview-html{position:absolute;inset:0;display:flex;flex-direction:column}
.ed-preview-web{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--border-subtle);font-size:12px;color:var(--text-muted)}
.ed-preview-web span{flex:1;min-width:160px}
.ed-preview-frame{flex:1;min-height:0;width:100%;border:0;background:white}
.ed-md{clip-path:inset(0);line-height:1.6;font-size:14px;color:var(--text);user-select:text}
.ed-md>:first-child{margin-top:0}
.ed-md h1,.ed-md h2,.ed-md h3,.ed-md h4{font-weight:650;margin:1.3em 0 .5em;line-height:1.25}
.ed-md h1{font-size:1.65em;padding-bottom:.3em;border-bottom:1px solid var(--border-subtle)}
.ed-md h2{font-size:1.32em;padding-bottom:.25em;border-bottom:1px solid var(--border-subtle)}
.ed-md h3{font-size:1.12em}
.ed-md a{color:var(--accent-text);text-decoration:none}
.ed-md a:hover{text-decoration:underline}
.ed-md code{font:.88em var(--font-mono);background:var(--bg-raised);padding:.15em .4em;border-radius:5px}
.ed-md pre{background:var(--bg-sunken);border-radius:9px;padding:12px 14px;overflow:auto}
.ed-md .ed-pre{position:relative}
.ed-md .ed-codecopy{position:absolute;top:7px;inset-inline-end:7px;display:grid;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:7px;color:var(--text-muted);background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border);opacity:0;transition:opacity .12s,color .12s;cursor:default}
.ed-md .ed-pre:hover .ed-codecopy,.ed-md .ed-codecopy:focus-visible{opacity:1}
.ed-md .ed-codecopy:hover{color:var(--text)}
.ed-md .ed-codecopy.is-copied{opacity:1;color:var(--accent,#2f9e6a)}
.ed-md .hljs-keyword,.ed-md .hljs-selector-tag,.ed-md .hljs-built_in,.ed-md .hljs-type,.ed-md .hljs-meta .hljs-keyword{color:var(--accent-text)}
.ed-md .hljs-string,.ed-md .hljs-regexp,.ed-md .hljs-addition,.ed-md .hljs-attribute,.ed-md .hljs-template-tag{color:var(--diff-add-fg)}
.ed-md .hljs-number,.ed-md .hljs-literal,.ed-md .hljs-symbol,.ed-md .hljs-bullet,.ed-md .hljs-variable,.ed-md .hljs-template-variable{color:var(--warning)}
.ed-md .hljs-comment,.ed-md .hljs-quote,.ed-md .hljs-meta{color:var(--text-faint);font-style:italic}
.ed-md .hljs-title,.ed-md .hljs-section,.ed-md .hljs-name{color:var(--status-running)}
.ed-md .hljs-attr,.ed-md .hljs-property,.ed-md .hljs-params,.ed-md .hljs-selector-class{color:var(--text-muted)}
.ed-md .hljs-deletion{color:var(--diff-del-fg)}
.ed-md pre code{background:none;padding:0;font-size:12px}
.ed-md blockquote{margin:.8em 0;padding:.1em 1em;border-inline-start:2px solid var(--border-strong);color:var(--text-muted)}
.ed-md table{border-collapse:collapse;margin:.8em 0}
.ed-md th,.ed-md td{border:1px solid var(--border-subtle);padding:5px 9px}
.ed-md hr{border:0;border-top:1px solid var(--border-subtle);margin:1.6em 0}
.ed-md img{max-width:100%;border-radius:6px}
.ed-md img.ed-img-missing{display:inline-block;min-width:120px;min-height:28px;padding:6px 10px;border:1px dashed var(--border-strong,var(--border));color:var(--text-muted);font-size:12px}
.ed-preview-svg{display:flex;align-items:center;justify-content:center;min-height:100%;padding:18px;background:repeating-conic-gradient(var(--bg-hover) 0% 25%,var(--bg-panel) 0% 50%) 50%/20px 20px}
.ed-svg-stage{max-width:100%}
.ed-svg-stage img{display:block;max-width:100%;max-height:80vh;height:auto}
.ed-media{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:18px;overflow:auto}
/* The transparency checkerboard sits behind the picture only, not the whole stage. */
.ed-media-check img{background:repeating-conic-gradient(var(--bg-hover) 0% 25%,var(--bg-panel) 0% 50%) 50%/16px 16px}
.ed-media img{max-width:100%;max-height:calc(100% - 34px);object-fit:contain;border-radius:6px;box-shadow:var(--shadow-md);min-height:0}
.ed-media video{max-width:100%;max-height:100%;border-radius:8px}
.ed-media-meta{flex:none;padding:3px 9px;border-radius:6px;background:var(--bg-raised);color:var(--text-muted);font-size:12px}
.ed-media-meta:empty{display:none}
.ed-media-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:var(--bg-sunken)}
`;
