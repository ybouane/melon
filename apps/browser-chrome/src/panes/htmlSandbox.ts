/**
 * Previewing an HTML file (an agent's artifact, a saved page) safely. The file is NOT trusted, so it runs in a sandboxed
 * iframe (scripts allowed, but no same-origin: an opaque origin that can reach nothing of Melon's, no cookies, no
 * storage, no popups, no top navigation) under a Content-Security-Policy that lets it draw itself but not call out:
 *
 *  - inline scripts, styles, images, fonts and media may be remote (a page needs pictures and web fonts);
 *  - no fetch / XHR / WebSocket / EventSource (`connect-src 'none'`), no frames, objects or workers, no form posts;
 *  - remote SCRIPTS are not loaded either (they could not call out, but the preview stays self-contained and predictable).
 *
 * Local files the page names (`./logo.png`, `/img/a.png`, `style.css`, `app.js`) are read from the Space and inlined, so they work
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
  media: /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|apng|mp4|m4v|webm|mov|mp3|wav|ogg|m4a|aac|flac|vtt|woff2?|ttf|otf|eot)$/i,
  style: /\.css$/i,
  script: /\.m?js$/i,
};
export type AssetKind = keyof typeof EXTENSIONS;

export interface AssetAt {
  path: string;
  /** The folder the Core holds the read to, links followed. */
  within: string;
}

/** `start` followed by `parts`, never climbing above its first `floor` folders; null when it would, or names nothing. */
function walk(start: string[], parts: string[], floor: number): string[] | null {
  const out = [...start];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (out.length > floor) out.pop();
    else return null;
  }
  return out.length > floor ? out : null;
}

/**
 * The files a page's reference may stand for, best first, read for the HTML file at `from`; none when it may not be read.
 * It stays inside the Space (for a page outside it, inside the page's own folder) and never names anything hidden.
 *
 * A path starting with `/` means "the site's root", which a file doesn't say: the page's folder, then each folder above
 * it up to the Space's, and the `public` folder of each. It never means the computer's root.
 *
 * Scripts come from the page's folder or below only: a page that runs script could send what it loads elsewhere.
 *
 * `base` is the folder a relative reference starts from when it isn't the page's (a stylesheet's own).
 */
export function assetPaths(ref: string, from: string | undefined, kind: AssetKind = "media", base?: string): AssetAt[] {
  if (!from || !ref) return [];
  const bare = decoded(cleanRef(ref));
  const rooted = bare.startsWith("/") && !bare.startsWith("//");
  if (!isLocalRef(rooted ? bare.slice(1) : bare) || !EXTENSIONS[kind].test(bare)) return [];
  const parts = bare.split(/[\\/]/);
  if (parts.some((p) => p.startsWith(".") && p !== "." && p !== "..")) return [];
  const outside = from.startsWith("/") || from.startsWith("~") || /^[a-z]:\//i.test(from);
  const folder = dirOf(from);
  const page = folder ? folder.split("/") : [];
  const floor = outside ? page.length : 0;
  let found: (string[] | null)[];
  if (rooted) {
    found = [];
    for (let n = page.length; n >= floor; n--) {
      for (const root of [page.slice(0, n), [...page.slice(0, n), "public"]]) found.push(walk(root, parts, root.length));
    }
  } else {
    found = [walk(base === undefined ? page : base ? base.split("/") : [], parts, floor)];
  }
  const within = outside ? folder || "/" : ".";
  return found
    .filter((at): at is string[] => !!at && (kind !== "script" || page.every((p, i) => at[i] === p)))
    .map((at) => ({ path: at.join("/"), within }));
}

const dirOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** The largest file fetched in pieces (one too big to be answered in one message, from another computer). */
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const PIECE = 2 * 1024 * 1024;

/**
 * A large asset's bytes as base64, piece by piece; null when it's over the limit, or the computer's Melon is too old to
 * hold the read to the folder asked (it must say it did).
 */
export async function readInPieces(read: (offset: number, length: number) => Promise<{ dataBase64: string; size: number; held?: boolean }>): Promise<string | null> {
  const pieces: string[] = [];
  for (let offset = 0; ; ) {
    const r = await read(offset, PIECE);
    if (!r.held || r.size > MAX_ASSET_BYTES) return null;
    const bytes = atob(r.dataBase64);
    pieces.push(bytes);
    offset += bytes.length;
    if (offset >= r.size) return btoa(pieces.join(""));
    if (!bytes.length) return null; // it shrank while being read
  }
}

export interface LocalAssets {
  /** The HTML file's path, which its references are read against. */
  from: string | undefined;
  /** The file's bytes as a data: URL, or null when it isn't there. */
  dataUrl(at: AssetAt): Promise<string | null>;
  /** The file's text, or null when it isn't there. */
  text(at: AssetAt): Promise<string | null>;
}

const cleanRef = (ref: string) => ref.trim().split(/[?#]/)[0]!;

const decoded = (ref: string): string => {
  try {
    return decodeURIComponent(ref);
  } catch {
    return ref;
  }
};

/** The first of `at` that is there. */
async function first(at: AssetAt[], read: (at: AssetAt) => Promise<string | null>): Promise<string | null> {
  for (const one of at) {
    const got = await read(one);
    if (got != null) return got;
  }
  return null;
}

/** `//host/…` has no scheme to take from a page that has no address: it means https. Null for anything else. */
const webRef = (ref: string): string | null => (ref.trim().startsWith("//") ? `https:${ref.trim()}` : null);

/** What a picture, font or media reference becomes: the local file put in, or null to leave it as written. */
async function media(ref: string, assets?: LocalAssets, base?: string): Promise<string | null> {
  const web = webRef(ref);
  if (web || !assets) return web;
  return first(assetPaths(ref, assets.from, "media", base), (at) => assets.dataUrl(at));
}

/** `text` with each match of `pattern` swapped for what `swap` answers (null keeps it). */
async function replaceEach(text: string, pattern: RegExp, swap: (m: RegExpMatchArray) => Promise<string | null>): Promise<string> {
  const matches = [...text.matchAll(pattern)];
  const made = await Promise.all(matches.map(swap));
  let out = "";
  let end = 0;
  matches.forEach((m, i) => {
    out += text.slice(end, m.index) + (made[i] ?? m[0]);
    end = m.index! + m[0].length;
  });
  return out + text.slice(end);
}

/** A stylesheet's `url(…)` pictures and fonts. Unquoted in the result: a data: URL needs no quotes, in an attribute or out. */
const inCss = (css: string, assets?: LocalAssets, base?: string): Promise<string> =>
  replaceEach(css, /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi, async (m) => {
    const made = await media(m[1] ?? m[2] ?? m[3] ?? "", assets, base);
    return made && `url(${made.replace(/[\s()'"]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`)})`;
  });

/** `a.png 1x, b.png 2x`: each address is a run without spaces (a data: URL's commas included). */
const inSrcset = (set: string, assets?: LocalAssets): Promise<string> =>
  replaceEach(set, /([^\s,][^\s]*)(\s+[^,]*)?/g, async (m) => {
    const ref = m[1]!.replace(/,+$/, "");
    const made = await media(ref, assets);
    return made && made + m[1]!.slice(ref.length) + (m[2] ?? "");
  });

/** The page ready for the sandboxed iframe's `srcDoc`: policy first, local files inlined, navigation tricks removed. */
export async function sandboxedHtml(source: string, assets?: LocalAssets): Promise<string> {
  const doc = new DOMParser().parseFromString(source, "text/html");
  // A refresh or a <base> would send the frame (or its relative links) somewhere else.
  for (const el of Array.from(doc.querySelectorAll('meta[http-equiv], base'))) {
    if (el.tagName === "BASE" || /refresh|content-security-policy/i.test(el.getAttribute("http-equiv") ?? "")) el.remove();
  }
  const jobs: Promise<unknown>[] = [];
  const set = (el: Element, attr: string, made: Promise<string | null>) => jobs.push(made.then((v) => v != null && el.setAttribute(attr, v)));
  for (const el of Array.from(doc.querySelectorAll("img, source, video, audio, input"))) {
    for (const attr of ["src", "poster"]) {
      const ref = el.getAttribute(attr);
      if (ref) set(el, attr, media(ref, assets));
    }
    const srcset = el.getAttribute("srcset");
    if (srcset) set(el, "srcset", inSrcset(srcset, assets));
  }
  for (const el of Array.from(doc.querySelectorAll("[style]"))) set(el, "style", inCss(el.getAttribute("style")!, assets));
  for (const el of Array.from(doc.querySelectorAll("style"))) jobs.push(inCss(el.textContent ?? "", assets).then((css) => (el.textContent = css)));
  for (const el of Array.from(doc.querySelectorAll('link[rel~="stylesheet"][href]'))) {
    const href = el.getAttribute("href")!;
    const web = webRef(href);
    if (web) el.setAttribute("href", web);
    else if (assets) {
      jobs.push(
        (async () => {
          let base = "";
          const css = await first(assetPaths(href, assets.from, "style"), async (at) => {
            const got = await assets.text(at);
            if (got != null) base = dirOf(at.path);
            return got;
          });
          if (css == null) return;
          const style = doc.createElement("style");
          style.textContent = await inCss(css, assets, base);
          el.replaceWith(style);
        })(),
      );
    }
  }
  if (assets) {
    for (const el of Array.from(doc.querySelectorAll("script[src]"))) {
      jobs.push(
        first(assetPaths(el.getAttribute("src")!, assets.from, "script"), (at) => assets.text(at)).then((js) => {
          if (js == null) return;
          el.removeAttribute("src");
          el.textContent = js.replace(/<\/script/gi, "<\\/script");
        }),
      );
    }
  }
  await Promise.all(jobs);
  // Links never navigate the frame (it has no popups either: nothing happens).
  for (const a of Array.from(doc.querySelectorAll("a[href], area[href]"))) a.setAttribute("target", "_blank");
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", HTML_PREVIEW_CSP);
  doc.head.insertBefore(csp, doc.head.firstChild);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}
