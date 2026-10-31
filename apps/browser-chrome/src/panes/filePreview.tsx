/**
 * File classification + preview renderers for the editor pane (PLAN.md §9.1). Images / PDFs / audio /
 * video / unknown-binary open in a non-editable PREVIEW (never Monaco — feeding binary bytes to Monaco
 * triggers the "unusual line terminators" warning and corrupts the file). Markdown / SVG / HTML are text,
 * so they edit in Monaco but also render a live preview (Code · Preview · Split). Everything else is text.
 */
import { useMemo, type ReactNode } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";

export type FileKind = "image" | "svg" | "markdown" | "html" | "pdf" | "video" | "audio" | "binary" | "text";
/** Text kinds that also have a rendered preview (Code · Preview · Split toggle in the status bar).
 *  HTML is intentionally EXCLUDED — it's source first, so it always opens as code (user request). */
export const PREVIEWABLE_TEXT: FileKind[] = ["markdown", "svg"];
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

function fmtBytes(n?: number): string {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false }) as string);
}
export function sanitizeSvg(text: string): string {
  return DOMPurify.sanitize(text, { USE_PROFILES: { svg: true, svgFilters: true } });
}

/** Live preview for a previewable TEXT file (markdown / svg / html) given its source text. */
export function TextPreview({ kind, text }: { kind: FileKind; text: string }): ReactNode {
  const html = useMemo(() => {
    if (kind === "markdown") return renderMarkdown(text);
    if (kind === "svg") return sanitizeSvg(text);
    return "";
  }, [kind, text]);
  if (kind === "html") {
    return <iframe className="ed-preview-frame" sandbox="allow-same-origin" srcDoc={text} title="preview" />;
  }
  if (kind === "svg") {
    return (
      <div className="ed-preview ed-preview-svg">
        <div className="ed-svg-stage" dangerouslySetInnerHTML={{ __html: html }} />
      </div>
    );
  }
  return <div className="ed-preview ed-md" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Non-editable preview for media / binary, given base64 bytes + the resolved MIME. */
export function MediaPreview({
  kind,
  mime,
  dataBase64,
  name,
  size,
}: {
  kind: FileKind;
  mime: string;
  dataBase64: string;
  name: string;
  size?: number;
}): ReactNode {
  const url = `data:${mime};base64,${dataBase64}`;
  if (kind === "image") {
    return (
      <div className="ed-media ed-media-img">
        <img src={url} alt={name} />
        <div className="ed-media-meta">
          {name} · {fmtBytes(size)}
        </div>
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
      <div className="ed-media ed-media-audio">
        <audio src={url} controls />
        <div className="ed-media-meta">{name}</div>
      </div>
    );
  // Generic binary — no inline preview.
  return (
    <div className="ed-media ed-media-bin">
      <div className="ed-bin-card">
        <div className="ed-bin-title">Binary file</div>
        <div className="ed-bin-sub">{name}</div>
        <div className="ed-bin-sub">{fmtBytes(size)} · not shown</div>
      </div>
    </div>
  );
}
