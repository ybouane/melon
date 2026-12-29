/**
 * Right-click on any image in a tool pane (agent messages and attachments, the lightbox, file previews, rendered
 * Markdown): Copy Image, Save Image As…, and Copy Image Path (files) or Address (web images). One document-level listener, so every pane gets it; a
 * pane that handles the click itself (the Files preview) calls preventDefault first and is left alone.
 */
import { nativeMenu, type MenuItem } from "./nativeMenu.js";
import { t } from "@melon/i18n";

/** An image as a PNG-able blob (data:, blob: and same-origin/CORS-open URLs). */
async function imageBlob(img: HTMLImageElement): Promise<Blob> {
  const src = img.currentSrc || img.src;
  try {
    const r = await fetch(src);
    if (r.ok) return await r.blob();
  } catch {
    /* fall through to the canvas */
  }
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  c.getContext("2d")!.drawImage(img, 0, 0);
  return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("no image"))), "image/png"));
}

/** PNG from the element itself (decodes SVG too); null when the canvas is tainted or empty. */
async function pngFromElement(img: HTMLImageElement): Promise<Blob | null> {
  if (!img.naturalWidth) return null;
  try {
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext("2d")!.drawImage(img, 0, 0);
    return await new Promise<Blob | null>((res) => c.toBlob((b) => res(b), "image/png"));
  } catch {
    return null;
  }
}

async function copyImage(img: HTMLImageElement): Promise<void> {
  let png = await pngFromElement(img);
  if (!png) {
    const blob = await imageBlob(img);
    png = blob;
    if (blob.type !== "image/png") {
      const bmp = await createImageBitmap(blob);
      const c = document.createElement("canvas");
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext("2d")!.drawImage(bmp, 0, 0);
      png = await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("no image"))), "image/png"));
    }
  }
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "image/avif": "avif" };

function fileName(img: HTMLImageElement, blob: Blob): string {
  const ext = EXT[blob.type] ?? "png";
  let base = "";
  const src = img.currentSrc || img.src;
  if (!src.startsWith("data:") && !src.startsWith("blob:")) {
    try {
      base = decodeURIComponent(new URL(src).pathname.split("/").pop() ?? "");
    } catch {
      /* none */
    }
  }
  if (!base) base = (img.alt || "image").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 60) || "image";
  return /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.${ext}`;
}

function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function onContextMenu(ev: MouseEvent): Promise<void> {
  if (ev.defaultPrevented) return;
  const img = ev.target instanceof HTMLImageElement ? ev.target : null;
  if (!img || !(img.currentSrc || img.src) || !img.complete) return;
  ev.preventDefault();
  const src = img.currentSrc || img.src;
  // A file in the Space has a path; a picture on the web has an address; an agent's image has neither.
  const path = img.dataset.path;
  const remote = /^https?:/i.test(src);
  const items: MenuItem[] = [
    { id: "copy", label: t("Copy Image") },
    { id: "save", label: t("Save Image As…") },
    ...(path ? [{ id: "path", label: t("Copy Image Path") } as MenuItem] : remote ? [{ id: "addr", label: t("Copy Image Address") } as MenuItem] : []),
  ];
  const pick = await nativeMenu(items, ev.clientX, ev.clientY);
  try {
    if (pick === "copy") await copyImage(img);
    else if (pick === "save") {
      const blob = await imageBlob(img);
      save(blob, fileName(img, blob));
    } else if (pick === "path" && path) await navigator.clipboard.writeText(path);
    else if (pick === "addr") await navigator.clipboard.writeText(src);
  } catch (err) {
    console.warn("image menu failed", err);
    window.alert(t(pick === "save" ? "Couldn't save the image: {error}" : "Couldn't copy the image: {error}", { error: err instanceof Error ? err.message : String(err) }));
  }
}

export function installImageMenu(): void {
  document.addEventListener("contextmenu", (e) => void onContextMenu(e));
}
