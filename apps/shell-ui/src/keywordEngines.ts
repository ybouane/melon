/** Tab-to-search, as macOS's KeywordEngine (CommandBar.swift): which site's search Tab turns the command bar into. */
export interface KeywordEngine {
  name: string;
  keyword: string;
  faviconURL?: string;
  isDefault?: boolean;
  /** Found by Chrome on a site rather than built in or added by you. */
  detected?: boolean;
  /** The results page, `%s` (Melon's) or `{searchTerms}` (Chrome's) for the query. */
  template: string;
}

/** A host without "www." (OpenSearchDiscovery.bare). */
const bare = (h: string) => {
  const l = h.toLowerCase();
  return l.startsWith("www.") ? l.slice(4) : l;
};

/** The same site: equal, or one a subdomain of the other (OpenSearchDiscovery.sameSite). */
const sameSite = (a: string, b: string) => {
  if (a === b) return true;
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return short.includes(".") && long.endsWith(`.${short}`);
};

/** The site the engine searches: its results page's host, else a keyword that is a host. */
export function engineHost(e: KeywordEngine): string | undefined {
  try {
    const h = new URL(e.template.replace(/\{[^}]*\}/g, "x").replace("%s", "x")).hostname;
    if (h) return bare(h);
  } catch {
    // Not an address: fall through to the keyword.
  }
  const k = e.keyword.toLowerCase();
  return k.includes(".") && !/[ /:]/.test(k) ? bare(k) : undefined;
}

/** The results page for a query. */
export function engineURL(e: KeywordEngine, q: string): string {
  const enc = encodeURIComponent(q);
  return e.template.includes("%s") ? e.template.replace("%s", enc) : e.template.replace(/\{searchTerms\}/g, enc).replace(/\{[^}]*\}/g, "");
}

/** The engines Melon offers when Chrome doesn't list them (KeywordEngine.list). */
const MELON: [string, string, string][] = [
  ["Google", "google.com", "https://www.google.com/search?q=%s"],
  ["Bing", "bing.com", "https://www.bing.com/search?q=%s"],
  ["DuckDuckGo", "duckduckgo.com", "https://duckduckgo.com/?q=%s"],
  ["Brave", "search.brave.com", "https://search.brave.com/search?q=%s"],
  // Sites that take a query in their address but declare no OpenSearch.
  ["ChatGPT", "chatgpt.com", "https://chatgpt.com/?q=%s"],
  ["Claude", "claude.ai", "https://claude.ai/new?q=%s"],
  ["Perplexity", "perplexity.ai", "https://www.perplexity.ai/search?q=%s"],
];

/** Chrome's list (its "No Search" placeholder left out) with Melon's engines added where Chrome lacks them. */
export function engineList(chrome: readonly KeywordEngine[] = []): KeywordEngine[] {
  const out = chrome.filter((e) => e.keyword !== "nosearch");
  for (const [name, keyword, template] of MELON) {
    if (!out.some((o) => o.keyword.toLowerCase() === keyword)) out.push({ name, keyword, template });
  }
  return out;
}

/** The engine of the site a page is on: the exact host first, then a site's own engine, then the shortest keyword. */
function forSite(pageURL: string | undefined, engines: readonly KeywordEngine[]): KeywordEngine | undefined {
  if (!pageURL) return undefined;
  let h: string;
  try {
    const u = new URL(pageURL);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    h = bare(u.hostname);
  } catch {
    return undefined;
  }
  if (!h) return undefined;
  const hits = engines.filter((e) => {
    const eh = engineHost(e);
    return eh ? sameSite(eh, h) : false;
  });
  return hits.sort((a, b) => {
    const ax = engineHost(a) === h, bx = engineHost(b) === h;
    if (ax !== bx) return ax ? -1 : 1;
    if (!!a.detected !== !!b.detected) return a.detected ? -1 : 1;
    return a.keyword.length - b.keyword.length;
  })[0];
}

/** The engine the typed text points at: the start of its keyword, its name, or a word of its name (two characters, no
 * spaces). An exact keyword wins, then built-in engines, then the shortest keyword. */
function match(text: string, engines: readonly KeywordEngine[]): KeywordEngine | undefined {
  const q = text.trim().toLowerCase();
  if (q.length < 2 || q.includes(" ")) return undefined;
  const exact = (e: KeywordEngine) => bare(e.keyword) === q || e.keyword.toLowerCase() === q;
  const hits = engines.filter((e) => {
    const name = e.name.toLowerCase();
    return (
      bare(e.keyword).startsWith(q) ||
      e.keyword.toLowerCase().startsWith(q) ||
      name.startsWith(q) ||
      name.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q))
    );
  });
  return hits.sort((a, b) => {
    if (exact(a) !== exact(b)) return exact(a) ? -1 : 1;
    if (!!a.detected !== !!b.detected) return a.detected ? 1 : -1;
    return a.keyword.length - b.keyword.length;
  })[0];
}

/** What Tab searches: a keyword typed exactly, else the engine of the site the highlighted result leads to, else an
 * engine whose keyword or name the text starts (KeywordEngine.tabTarget). */
export function tabTarget(text: string, siteURL: string | undefined, engines: readonly KeywordEngine[]): KeywordEngine | undefined {
  const q = text.trim().toLowerCase();
  if (!q) return undefined;
  const exact = engines.find((e) => e.keyword.toLowerCase() === q || bare(e.keyword) === q);
  return exact ?? forSite(siteURL, engines) ?? match(text, engines);
}

/** An engine whose keyword was typed exactly (a space after it enters its search too). */
export function exactEngine(text: string, engines: readonly KeywordEngine[]): KeywordEngine | undefined {
  const q = text.trim().toLowerCase();
  return q ? engines.find((e) => e.keyword.toLowerCase() === q || bare(e.keyword) === q) : undefined;
}
