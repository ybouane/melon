import { IS_PRIVATE, PRIVATE_FOOTNOTE } from "./windowRole.js";
import type { Archived, Tab } from "@melon/shell-model";
import { useEffect, useState } from "react";

/** The start page, as macOS's StartPage: the date, a greeting, a search / address field and the sites visited last. */
interface Props {
  search: string;
  tabs: readonly Tab[];
  archive: readonly Archived[];
  open(url: string): void;
  /** A Space with no tabs, as macOS's EmptyContentView: no field, just the way to the command bar. */
  empty?: boolean;
  /** Where a start tab's pane is, in the content area; without one the page fills it. */
  frame?: { left: number; top: number; width: number; height: number };
}

const greeting = (now: Date) => {
  const h = now.getHours();
  return h >= 5 && h < 12 ? "Good morning" : h >= 12 && h < 18 ? "Good afternoon" : h >= 18 && h < 23 ? "Good evening" : "Working late";
};
const dateLine = (now: Date) => now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

interface Site {
  url: string;
  title: string;
  name: string;
  letter: string;
  hue: number;
  icon?: string;
}

/** The most recently used sites, one per host (web pages only). */
function recentSites(tabs: readonly Tab[], archive: readonly Archived[], limit: number): Site[] {
  const seen = new Set<string>();
  const out: Site[] = [];
  const all = [
    ...tabs.map((t) => ({ url: t.url, title: t.title, icon: t.icon, at: t.seen ?? 0 })),
    ...archive.map((a) => ({ url: a.url, title: a.title, icon: a.icon, at: a.at })),
  ].sort((a, b) => b.at - a.at);
  for (const e of all) {
    let u: URL;
    try {
      u = new URL(e.url);
    } catch {
      continue;
    }
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) continue;
    const host = u.hostname.replace(/^www\./, "");
    if (seen.has(host)) continue;
    seen.add(host);
    const parts = host.split(".");
    const twoPart = parts.length >= 3 && parts[parts.length - 2]!.length <= 3 && parts[parts.length - 1]!.length === 2;
    const label = parts.length >= 2 ? parts[parts.length - (twoPart ? 3 : 2)]! : host;
    const local = host === "localhost" || /^[\d.:]+$/.test(host);
    const name = local ? host + (u.port ? `:${u.port}` : "") : siteName(e.title, label);
    const letter = (local ? (e.title.match(/\p{L}/u)?.[0] ?? "•") : label.slice(0, 1)).toUpperCase();
    let h = 7;
    for (const c of host) h = (Math.imul(h, 31) + c.codePointAt(0)!) >>> 0;
    out.push({ url: `${u.protocol}//${u.host}/`, title: e.title || host, name, letter, hue: h % 360, icon: e.icon });
    if (out.length === limit) break;
  }
  return out;
}

/** How the site names itself: the title segment that spells the domain label, else a short last segment, else the label. */
function siteName(title: string, label: string) {
  const segs = title
    .split(/[|·—–:]/)
    .flatMap((s) => s.split(" - "))
    .map((s) => s.trim())
    .filter(Boolean);
  const flat = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const match = segs.find((s) => flat(s) === flat(label));
  if (match) return match;
  const last = segs[segs.length - 1];
  if (last && last.length <= 18 && (segs.length > 1 || last.split(" ").length <= 2)) return last;
  return label.slice(0, 1).toUpperCase() + label.slice(1);
}

const isAddress = (q: string) =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(q) || (!/\s/.test(q) && (/^localhost(:\d+)?(\/|$)/i.test(q) || /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(q)));

export function StartPage({ search, tabs, archive, open, empty, frame }: Props) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  const [query, setQuery] = useState("");
  const sites = recentSites(tabs, archive, 6);
  if (empty)
    return (
      <div className="start empty">
        <div className="start-main">
          <div className="date">{dateLine(now)}</div>
          <h1>{greeting(now)}</h1>
          <p className="none">This Space has no tabs yet.</p>
          <div className="hints">
            <span>
              <kbd>Ctrl T</kbd> Command bar
            </span>
            <span>
              <kbd>Ctrl L</kbd> Open a URL
            </span>
          </div>
        </div>
      </div>
    );
  return (
    <div className={frame ? "start tab" : "start"} style={frame}>
      <div className="start-main">
        {IS_PRIVATE ? (
          <>
            <h1>Private window</h1>
            <p className="private-note">{PRIVATE_FOOTNOTE} Downloads are kept.</p>
          </>
        ) : (
          <>
            <div className="date">{dateLine(now)}</div>
            <h1>{greeting(now)}</h1>
          </>
        )}
        <form
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            const q = query.trim();
            if (!q) return;
            open(isAddress(q) ? (/^[a-z][a-z0-9+.-]*:\/\//i.test(q) ? q : `https://${q}`) : search.replace("%s", encodeURIComponent(q)));
            setQuery("");
          }}
        >
          <svg viewBox="0 0 24 24">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="M15.5 15.5 20 20" />
          </svg>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            spellCheck={false}
            placeholder="Search or enter address"
            aria-label="Search or enter address"
          />
          <kbd>Ctrl L</kbd>
        </form>
        {sites.length > 0 && (
          <nav className="tiles" aria-label="Recently visited">
            {sites.map((s) => (
              <a
                key={s.url}
                className="tile"
                href={s.url}
                title={s.title}
                onClick={(e) => {
                  e.preventDefault();
                  open(s.url);
                }}
              >
                {s.icon ? (
                  <span className="ic plate">
                    <img alt="" src={s.icon} />
                  </span>
                ) : (
                  <span className="ic" style={{ "--h": s.hue } as React.CSSProperties}>
                    {s.letter}
                  </span>
                )}
                <span className="nm">{s.name}</span>
              </a>
            ))}
          </nav>
        )}
      </div>
      <div className="hints">
        <span>
          <kbd>Ctrl T</kbd> Command bar
        </span>
        <span>
          <kbd>Ctrl Shift N</kbd> Private window
        </span>
      </div>
    </div>
  );
}
