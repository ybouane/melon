/**
 * Previewing an HTML file (an agent's artifact, a saved page) safely. The file is NOT trusted, so it runs in a sandboxed
 * iframe (scripts allowed, but no same-origin: an opaque origin that can reach nothing of Melon's, no cookies, no
 * storage of its own, no popups, no top navigation) under a Content-Security-Policy that lets it draw itself but not call out:
 *
 *  - inline scripts, styles, images, fonts and media may be remote (a page needs pictures and web fonts);
 *  - no fetch / XHR / WebSocket / EventSource (`connect-src 'none'`), no frames, objects or workers, no form posts;
 *  - remote SCRIPTS are not loaded either.
 *
 * The person can allow web content (once, or always in this Space): scripts and data over https then load too. Plain
 * http stays refused, which is what devices on the local network speak.
 *
 * Local files the page names (`./logo.png`, `/img/a.png`, `style.css`, `app.js`) are read from the Space and inlined, so they work
 * though the iframe itself has no address to resolve them against.
 *
 * A small script of ours runs first in the page (`previewHelper`): it hands clicked links to Melon, gives the page a
 * storage that lasts as long as the preview, and says when something from the web was refused.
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

/** The policy once web content is allowed (the Core's header for that frame says the same). */
export const HTML_PREVIEW_WEB_CSP = HTML_PREVIEW_CSP.replace("script-src 'unsafe-inline' 'unsafe-eval'", "script-src 'unsafe-inline' 'unsafe-eval' https: blob:")
  .replace("connect-src 'none'", "connect-src https: wss: data: blob:")
  .replace("worker-src 'none'", "worker-src blob:");

/**
 * The script put first in a previewed page (iOS and Android carry the same one: HTMLAssets.swift). It takes its own
 * element out of the page, so the page's scripts never learn `token` and can't pass their messages off as its own; a
 * link is only reported for a real click or key press (`isTrusted`).
 */
export const previewHelper = (token: string): string => `(function (T) {
  var me = document.currentScript;
  if (me) me.remove();
  var w = window, ios = w.webkit && w.webkit.messageHandlers && w.webkit.messageHandlers.melonPreview, droid = w.melonPreview, send;
  if (ios) send = ios.postMessage.bind(ios);
  else if (droid && droid.post) { var post = droid.post.bind(droid), json = JSON.stringify; send = function (m) { post(json(m)); }; }
  else { var up = parent.postMessage.bind(parent); send = function (m) { up(m, "*"); }; }

  ["localStorage", "sessionStorage"].forEach(function (name) {
    try { w[name].length; } catch (e) {
      var kept = Object.create(null);
      var store = {
        getItem: function (k) { return k in kept ? kept[k] : null; },
        setItem: function (k, v) { kept[k] = String(v); },
        removeItem: function (k) { delete kept[k]; },
        clear: function () { kept = Object.create(null); },
        key: function (i) { var k = Object.keys(kept)[i]; return k === undefined ? null : k; },
        get length() { return Object.keys(kept).length; }
      };
      try { Object.defineProperty(w, name, { configurable: true, value: store }); } catch (_) {}
    }
  });
  try { document.cookie; } catch (e) {
    var jar = {};
    try {
      Object.defineProperty(document, "cookie", {
        configurable: true,
        get: function () { return Object.keys(jar).map(function (k) { return k + "=" + jar[k]; }).join("; "); },
        set: function (v) { var pair = String(v).split(";")[0], i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
      });
    } catch (_) {}
  }

  function jump(to) {
    try { to = decodeURIComponent(to); } catch (_) {}
    var el = document.getElementById(to) || document.getElementsByName(to)[0];
    if (el) el.scrollIntoView();
    else if (!to || to === "top") w.scrollTo(0, 0);
  }
  function click(e) {
    if (!e.isTrusted || e.defaultPrevented || e.button > 1) return;
    var path = e.composedPath(), a = null;
    for (var i = 0; i < path.length && !a; i++) {
      var n = path[i];
      if ((n.localName === "a" || n.localName === "area") && n.getAttribute("href") !== null) a = n;
    }
    if (!a) return;
    var href = a.getAttribute("href").trim();
    if (!href || /^javascript:/i.test(href)) return;
    if (href.charAt(0) === "#") {
      // The desktop's frame goes to a heading by itself; the phones' page has no address to do it with.
      if (ios || droid) { e.preventDefault(); jump(href.slice(1)); }
      return;
    }
    e.preventDefault();
    send({ melonPreview: T, link: href });
  }
  w.addEventListener("click", click);
  w.addEventListener("auxclick", click);
  // Windows and Linux print this frame by asking it to.
  if (!ios && !droid) w.addEventListener("message", function (e) { if (e.source === parent && e.data && e.data.melonPrint) w.print(); });

  var told = false;
  document.addEventListener("securitypolicyviolation", function (e) {
    var rule = e.effectiveDirective || e.violatedDirective, at = e.blockedURI;
    var web = /^(script-src|connect-src)/.test(rule) && /^(https|wss)(:|$)/.test(at);
    var worker = /^(script-src|worker-src)/.test(rule) && at === "blob";
    if (!told && (web || worker)) { told = true; send({ melonPreview: T, blocked: true }); }
  });
})(${JSON.stringify(token)});`;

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
  /** A link to another file: any file, opened when clicked rather than put in the page. */
  link: /[^\\/]$/,
};
export type AssetKind = keyof typeof EXTENSIONS;

export interface AssetAt {
  path: string;
  /** The folder the Core holds the read to, links followed. */
  within: string;
  /** A full path on the computer: read only from a computer that says it held the read to `within`. */
  absolute?: true;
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
 * it up to the Space's, and the `public` folder of each. When none of those has it, it may be a full path on the
 * computer (as `file://` and `C:\\` ones are): the Core reads that only inside `within`.
 *
 * Scripts come from the page's folder or below only: a page that runs script could send what it loads elsewhere.
 *
 * `base` is the folder a relative reference starts from when it isn't the page's (a stylesheet's own).
 */
export function assetPaths(ref: string, from: string | undefined, kind: AssetKind = "media", base?: string): AssetAt[] {
  if (!from || !ref) return [];
  const bare = decoded(cleanRef(ref));
  if (!EXTENSIONS[kind].test(bare)) return [];
  if (bare.split(/[\\/]/).some((p) => p.startsWith(".") && p !== "." && p !== "..")) return [];
  const rooted = bare.startsWith("/") && !bare.startsWith("//");
  const named = fullPath(bare);
  if (!named && !isLocalRef(rooted ? bare.slice(1) : bare)) return [];

  const outside = from.startsWith("/") || from.startsWith("~") || /^[a-z]:\//i.test(from);
  const folder = dirOf(from);
  const within = outside ? folder || "/" : ".";
  // A script's full path is held to the page's own folder, as a relative one is.
  const disk = (path: string): AssetAt => ({ path, within: kind === "script" ? folder || "." : within, absolute: true });
  if (named) return [disk(named)];

  const parts = bare.split(/[\\/]/);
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
  const inSpace = found
    .filter((at): at is string[] => !!at && (kind !== "script" || page.every((p, i) => at[i] === p)))
    .map((at): AssetAt => ({ path: at.join("/"), within }));
  return rooted && /^\/[^/]+\//.test(bare) && !parts.includes("..") ? [...inSpace, disk(bare)] : inSpace;
}

/** The path a `file://` address or a drive letter names; null for anything else. */
function fullPath(ref: string): string | null {
  const file = /^file:\/\/(localhost)?(?=\/)/i;
  const path = file.test(ref) ? ref.replace(file, "").replace(/^\/(?=[a-z]:)/i, "") : /^[a-z]:[\\/]/i.test(ref) ? ref : null;
  return path && path.replace(/\\/g, "/");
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

export interface PreviewOptions {
  /** Web content is allowed. */
  web?: boolean;
  /** What `previewHelper` signs its messages with; without it the page gets no helper. */
  token?: string;
}

/** The page ready for the sandboxed frame: policy first, our helper, local files inlined, navigation tricks removed. */
export async function sandboxedHtml(source: string, assets?: LocalAssets, options: PreviewOptions = {}): Promise<string> {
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
  for (const el of Array.from(doc.querySelectorAll("script[src]"))) {
    const web = webRef(el.getAttribute("src")!);
    if (web) el.setAttribute("src", web);
    else if (assets) {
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
  // Links never navigate the frame: the helper reports a click, and one it misses asks for a popup, which the frame
  // hasn't got. `#heading` links stay as they are, to scroll the page.
  for (const a of Array.from(doc.querySelectorAll("a[href], area[href]"))) {
    if (!a.getAttribute("href")!.trim().startsWith("#")) a.setAttribute("target", "_blank");
  }
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", options.web ? HTML_PREVIEW_WEB_CSP : HTML_PREVIEW_CSP);
  if (options.token) {
    const helper = doc.createElement("script");
    helper.textContent = previewHelper(options.token);
    doc.head.insertBefore(helper, doc.head.firstChild);
  }
  doc.head.insertBefore(csp, doc.head.firstChild);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}
