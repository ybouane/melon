/**
 * A bookmarks file the person picked: the Netscape HTML every browser exports, or a Chromium `Bookmarks` JSON file (macOS
 * reads the same two in BookmarksFile.swift). The file is untrusted: it is only scanned as text (nothing renders or runs it,
 * nothing it points at is fetched), only http(s) addresses come out, and its size, entry count, folder depth and text
 * lengths are capped.
 */

export const BOOKMARKS_FILE_LIMITS = {
  chars: 32 * 1024 * 1024,
  items: 10_000,
  folders: 2_000,
  /** Deeper folders' bookmarks stay in the folder at this depth. */
  depth: 16,
  title: 500,
  folderName: 200,
  url: 8_192,
} as const;

export interface FileBookmark {
  url: string;
  title: string;
  /** The folders it sat in, outermost first. The toolbar's own folder is left out: its contents sit at the top. */
  path: string[];
}
export interface BookmarksFileRead {
  bookmarks: FileBookmark[];
  /** Entries left out because their address isn't a web page's. */
  skipped: number;
  /** More than the limit: the rest were left out. */
  truncated: boolean;
}

const L = BOOKMARKS_FILE_LIMITS;

/** Text for a sidebar row: one line, without control or direction-override characters, cut at `max`. */
function clean(text: string, max: number): string {
  return text
    .slice(0, max * 4)
    .replace(/[\s\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ")
    .trim()
    .slice(0, max)
    .replace(/[\ud800-\udbff]$/, "");
}

function webAddress(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > L.url) return null;
  const s = raw.trim();
  if (!/^https?:\/\//i.test(s) || /[\u0000-\u001f\u007f]/.test(s)) return null;
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname && u.href.length <= L.url ? u.href : null;
  } catch {
    return null;
  }
}

class Collector {
  readonly out: FileBookmark[] = [];
  skipped = 0;
  truncated = false;
  private readonly folders = new Set<string>();

  add(address: unknown, title: string, path: readonly string[]): void {
    const url = webAddress(address);
    if (!url) {
      this.skipped++;
      return;
    }
    if (this.out.length >= L.items) {
      this.truncated = true;
      return;
    }
    this.out.push({ url, title: clean(title, L.title) || url, path: [...path] });
  }

  /** `path` with `name` under it, or `path` itself past the depth or folder limits. */
  enter(path: readonly string[], name: string): string[] {
    if (path.length >= L.depth) return [...path];
    const next = [...path, clean(name, L.folderName) || "Folder"];
    const key = next.join("\u001f");
    if (!this.folders.has(key)) {
      if (this.folders.size >= L.folders) return [...path];
      this.folders.add(key);
    }
    return next;
  }
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,6});/g, (all, e: string) => {
    if (e[0] !== "#") return NAMED[e] ?? all;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : all;
  });
}

/** The index of the `>` closing the tag that opens at `from` (one inside a quoted attribute value doesn't), or -1. */
function tagEnd(s: string, from: number): number {
  let quote = "";
  let last = "";
  for (let i = from + 1; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    if (c === ">") return i;
    if ((c === '"' || c === "'") && last === "=") quote = c;
    if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") last = c;
  }
  return -1;
}

function attribute(tag: string, name: string): string | undefined {
  const re = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  re.exec(tag); // the tag's own name
  for (let m = re.exec(tag); m; m = re.exec(tag)) if (m[1]!.toLowerCase() === name) return decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return undefined;
}

/** A scan of the Netscape format: `<H3>` names a folder, the `<DL>` after it holds it, `<A HREF>` is a bookmark. */
function parseHtml(s: string, c: Collector): void {
  let path: string[] = [];
  const stack: string[][] = [];
  let beyond = 0;
  // Cast: they are set inside `close`, which the compiler does not follow.
  let folder = null as { name: string; toolbar: boolean } | null;
  let capture = null as { kind: "a"; href: string | undefined } | { kind: "h3"; toolbar: boolean } | null;
  let text = "";
  const take = (piece: string) => {
    if (capture && text.length < 4_000) text += piece.slice(0, 4_000 - text.length);
  };
  const close = () => {
    if (capture?.kind === "a") c.add(capture.href, decodeEntities(text), path);
    else if (capture?.kind === "h3") folder = { name: decodeEntities(text), toolbar: capture.toolbar };
    capture = null;
    text = "";
  };
  const opening = /<(\/?)([A-Za-z][A-Za-z0-9]*)/y;
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) {
      take(s.slice(i));
      break;
    }
    take(s.slice(i, lt));
    if (s.startsWith("<!--", lt)) {
      const end = s.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (!/[A-Za-z/!?]/.test(s[lt + 1] ?? "")) {
      take("<");
      i = lt + 1;
      continue;
    }
    const end = tagEnd(s, lt);
    if (end < 0) break;
    i = end + 1;
    opening.lastIndex = lt;
    const m = opening.exec(s);
    if (!m) continue;
    const closing = m[1] === "/";
    const name = m[2]!.toLowerCase();
    if (name === "a") {
      close();
      if (!closing) capture = { kind: "a", href: attribute(s.slice(lt + 1, end), "href") };
    } else if (name === "h3") {
      close();
      if (!closing) capture = { kind: "h3", toolbar: attribute(s.slice(lt + 1, end), "personal_toolbar_folder")?.toLowerCase() === "true" };
    } else if (name === "dl") {
      close();
      if (!closing) {
        // Past any real nesting, only count, so a file of opening tags can't grow the stack.
        if (stack.length >= 256) beyond++;
        else {
          stack.push(path);
          if (folder && !folder.toolbar) path = c.enter(path, folder.name);
        }
        folder = null;
      } else if (beyond) beyond--;
      else path = stack.pop() ?? [];
    } else if (name === "dt" || name === "dd") close();
  }
  close();
}

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : undefined);

/** Chromium's `Bookmarks` file, walked without recursion. */
function parseJson(text: string, c: Collector): void {
  let roots: J | undefined;
  try {
    roots = obj(obj(JSON.parse(text))?.roots);
  } catch {
    roots = undefined;
  }
  if (!roots) throw new Error("That file isn't a bookmarks file.");
  const todo: { node: J; path: string[] }[] = [];
  for (const [key, title] of [["synced", "Mobile Bookmarks"], ["other", "Other Bookmarks"], ["bookmark_bar", ""]] as const) {
    const node = obj(roots[key]);
    if (node) todo.push({ node, path: title ? [title] : [] });
  }
  while (todo.length) {
    const { node, path } = todo.pop()!;
    if (node.type === "url") c.add(node.url, typeof node.name === "string" ? node.name : "", path);
    if (!Array.isArray(node.children)) continue;
    for (let i = node.children.length - 1; i >= 0; i--) {
      const kid = obj(node.children[i]);
      if (!kid) continue;
      todo.push({ node: kid, path: kid.type === "folder" ? c.enter(path, typeof kid.name === "string" ? kid.name : "") : path });
    }
  }
}

export function parseBookmarksFile(text: string): BookmarksFileRead {
  if (text.length > L.chars) throw new Error("That file is too big to be a bookmarks file.");
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const c = new Collector();
  if (/^\s{0,1000}\{/.test(s)) parseJson(s, c);
  else parseHtml(s, c);
  if (!c.out.length) throw new Error("No web bookmarks were found in that file.");
  return { bookmarks: c.out, skipped: c.skipped, truncated: c.truncated };
}
