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
 * though the iframe itself has no address to resolve them against. The page's scripts can read what is inlined and send it
 * out (in an image's address), so only its own project's styles, scripts and media are: the Core decides, with links
 * followed (core/src/modules/page-assets.ts), and `pageAssetPath` keeps the obvious ones from being asked for at all.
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

/** A path in the page that points at a file of the Space (not a URL, not an anchor). */
export function isLocalRef(ref: string | null | undefined): ref is string {
  if (!ref) return false;
  const r = ref.trim();
  if (!r || r.startsWith("#") || r.startsWith("//")) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(r) || /^file:/i.test(r);
}

const ASSET = /\.(?:css|m?js|png|jpe?g|gif|webp|bmp|ico|avif|apng|svg|woff2?|ttf|otf|mp4|m4v|webm|mov|mp3|m4a|wav|ogg)$/i;

/** `file` when the page `page` may ask for it, else null. Paths as the tools write them: relative to the Space's folder
 *  inside it, absolute outside. A server running an older Melon has only this check. */
export function pageAssetPath(file: string, page: string | undefined): string | null {
  if (!page || !ASSET.test(file)) return null;
  const absolute = /^(?:[/~]|[a-z]:)/i;
  const dir = absolute.test(page) ? page.slice(0, page.lastIndexOf("/") + 1) : "";
  if (dir ? !file.startsWith(dir) : absolute.test(file)) return null;
  return file.slice(dir.length).split("/").some((part) => part.startsWith(".")) ? null : file;
}

export interface LocalAssets {
  /** The file's bytes as a data: URL, or null when it isn't there. */
  dataUrl(ref: string): Promise<string | null>;
  /** The file's text, or null when it isn't there. */
  text(ref: string): Promise<string | null>;
}

const cleanRef = (ref: string) => ref.trim().replace(/^file:\/\//i, "").split(/[?#]/)[0]!;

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
        const ref = el.getAttribute(attr);
        if (!isLocalRef(ref)) continue;
        jobs.push(assets.dataUrl(cleanRef(ref)).then((url) => url && el.setAttribute(attr, url)).then(() => undefined));
      }
    }
    for (const el of Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]'))) {
      const ref = el.getAttribute("href");
      if (!isLocalRef(ref)) continue;
      jobs.push(
        assets.text(cleanRef(ref)).then((css) => {
          if (css == null) return;
          const style = doc.createElement("style");
          style.textContent = css;
          el.replaceWith(style);
        }),
      );
    }
    for (const el of Array.from(doc.querySelectorAll<HTMLScriptElement>("script[src]"))) {
      const ref = el.getAttribute("src");
      if (!isLocalRef(ref)) continue;
      jobs.push(
        assets.text(cleanRef(ref)).then((js) => {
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
