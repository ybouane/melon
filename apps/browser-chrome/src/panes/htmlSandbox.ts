/**
 * Previewing an HTML file (an agent's artifact, a saved page) safely. The file is NOT trusted, so it runs in a sandboxed
 * iframe (scripts allowed, but no same-origin: an opaque origin that can reach nothing of Melon's, no cookies, no
 * storage, no popups, no top navigation) under a Content-Security-Policy that lets it draw itself but not call out:
 *
 *  - inline scripts, styles, images, fonts and media may be remote (a page needs pictures and web fonts);
 *  - no fetch / XHR / WebSocket / EventSource (`connect-src 'none'`), no frames, objects or workers, no form posts;
 *  - remote SCRIPTS are not loaded either (they could not call out, but the preview stays self-contained and predictable).
 *
 * Local files the page names (`./logo.png`, `style.css`, `app.js`) are read from the Space and inlined, so they work
 * though the iframe itself has no address to resolve them against.
 */

export const HTML_PREVIEW_SANDBOX = "allow-scripts";

export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline' https: data:",
  "img-src https: http: data: blob:",
  "font-src https: http: data:",
  "media-src https: http: data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "worker-src 'none'",
  "form-action 'none'",
].join("; ");

/**
 * A path in the page that names a file beside it. The page is not trusted and may send what it is given away through
 * an image address, so only relative paths count: never `/…`, `~…`, `file:` or a drive letter.
 */
export function isLocalRef(ref: string | null | undefined): ref is string {
  if (!ref) return false;
  const r = ref.trim();
  if (!r || r.startsWith("#") || r.startsWith("/") || r.startsWith("\\") || r.startsWith("~")) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(r);
}

/** What each kind of reference may name. */
const EXTENSIONS = {
  media: /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|apng|mp4|m4v|webm|mov|mp3|wav|ogg|m4a|aac|flac|vtt)$/i,
  style: /\.css$/i,
  script: /\.m?js$/i,
};

/**
 * The file a page's (decoded) reference stands for, read from the HTML file at `from`; null when it may not be read.
 * It stays inside the Space (for a page outside it, inside the page's own folder) and never names anything hidden.
 * `within` is the folder the Core holds the read to, links followed.
 */
export function assetPath(ref: string, from: string | undefined): { path: string; within: string } | null {
  if (!from || !isLocalRef(ref)) return null;
  const parts = ref.split(/[\\/]/);
  if (parts.some((p) => p.startsWith(".") && p !== "." && p !== "..")) return null;
  const outside = from.startsWith("/") || from.startsWith("~") || /^[a-z]:\//i.test(from);
  const base = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
  const out = base ? base.split("/") : [];
  const floor = outside ? out.length : 0;
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (out.length > floor) out.pop();
    else return null;
  }
  if (out.length <= floor) return null;
  return { path: out.join("/"), within: outside ? base || "/" : "." };
}

export interface LocalAssets {
  /** The file's bytes as a data: URL, or null when it isn't there. */
  dataUrl(ref: string): Promise<string | null>;
  /** The file's text, or null when it isn't there. */
  text(ref: string): Promise<string | null>;
}

const cleanRef = (ref: string) => ref.trim().split(/[?#]/)[0]!;

const decoded = (ref: string): string => {
  try {
    return decodeURIComponent(ref);
  } catch {
    return ref;
  }
};

/** `ref` as a file of the right kind, or null. */
const assetRef = (ref: string | null, kind: keyof typeof EXTENSIONS): string | null =>
  isLocalRef(ref) && EXTENSIONS[kind].test(decoded(cleanRef(ref))) ? cleanRef(ref) : null;

/** The page ready for the sandboxed iframe's `srcDoc`: policy first, local files inlined, navigation tricks removed. */
export async function sandboxedHtml(source: string, assets?: LocalAssets): Promise<string> {
  const doc = new DOMParser().parseFromString(source, "text/html");
  // A refresh or a <base> would send the frame (or its relative links) somewhere else.
  for (const el of Array.from(doc.querySelectorAll('meta[http-equiv], base'))) {
    if (el.tagName === "BASE" || /refresh|content-security-policy/i.test(el.getAttribute("http-equiv") ?? "")) el.remove();
  }
  if (assets) {
    const jobs: Promise<void>[] = [];
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>("img[src], source[src], video[src], audio[src], video[poster], input[src]"))) {
      for (const attr of ["src", "poster"]) {
        const ref = assetRef(el.getAttribute(attr), "media");
        if (!ref) continue;
        jobs.push(assets.dataUrl(ref).then((url) => url && el.setAttribute(attr, url)).then(() => undefined));
      }
    }
    for (const el of Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]'))) {
      const ref = assetRef(el.getAttribute("href"), "style");
      if (!ref) continue;
      jobs.push(
        assets.text(ref).then((css) => {
          if (css == null) return;
          const style = doc.createElement("style");
          style.textContent = css;
          el.replaceWith(style);
        }),
      );
    }
    for (const el of Array.from(doc.querySelectorAll<HTMLScriptElement>("script[src]"))) {
      const ref = assetRef(el.getAttribute("src"), "script");
      if (!ref) continue;
      jobs.push(
        assets.text(ref).then((js) => {
          if (js == null) return;
          el.removeAttribute("src");
          el.textContent = js.replace(/<\/script/gi, "<\\/script");
        }),
      );
    }
    await Promise.all(jobs);
  }
  // Links never navigate the frame (it has no popups either: nothing happens).
  for (const a of Array.from(doc.querySelectorAll("a[href], area[href]"))) a.setAttribute("target", "_blank");
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", HTML_PREVIEW_CSP);
  doc.head.insertBefore(csp, doc.head.firstChild);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}
