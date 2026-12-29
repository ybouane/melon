import { IS_PRIVATE, PRIVATE_FOOTNOTE } from "./windowRole.js";
import type { Host } from "@melon/bridge";
import type { Archived, Tab } from "@melon/shell-model";
import { useEffect, useState } from "react";
import { messageLink, paragraphs, type CloudMessage } from "./Diagnostics.js";
import { Icon } from "./icons.js";
import { locale, t as tr } from "@melon/i18n";

/** The start page, as macOS's StartPage: the date, a greeting, a search / address field and the sites visited last. */
interface Props {
  host: Host;
  /** The Space's profile: its history is where the sites visited last come from. */
  profile: string;
  /** Melon Cloud's start-page messages (not in a private window). */
  cloud?: { start: readonly CloudMessage[]; dismiss(m: CloudMessage): void; clicked(m: CloudMessage): void; markShown(m: CloudMessage): void };
  search: string;
  /** Tabs and the archive only lend their site icons to the history's tiles. */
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
  return h >= 5 && h < 12 ? tr("Good morning") : h >= 12 && h < 18 ? tr("Good afternoon") : h >= 18 && h < 23 ? tr("Good evening") : tr("Working late");
};
const dateLine = (now: Date) => now.toLocaleDateString(locale(), { weekday: "long", month: "long", day: "numeric" });

interface Site {
  url: string;
  title: string;
  name: string;
  letter: string;
  hue: number;
  icon?: string;
}

interface Visit {
  url: string;
  title: string;
}

/** The sites visited last, one per host (web pages only), from the history, newest first (StartPage.recentSites). */
function recentSites(history: readonly Visit[], icons: ReadonlyMap<string, string>, limit: number): Site[] {
  const seen = new Set<string>();
  const out: Site[] = [];
  for (const e of history) {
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
    out.push({ url: `${u.protocol}//${u.host}/`, title: e.title || host, name, letter, hue: h % 360, icon: icons.get(host) });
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

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** What each profile's history gave last time, so a new start page doesn't blink while it asks again. */
const asked = new Map<string, readonly Visit[]>();

function useHistory(host: Host, profile: string) {
  const [items, setItems] = useState<readonly Visit[]>(() => asked.get(profile) ?? []);
  useEffect(() => {
    setItems(asked.get(profile) ?? []);
    if (IS_PRIVATE) return;
    const stop = host.listen((e) => {
      if (e.type !== "history.recent" || e.profile !== profile || e.max !== 50) return;
      asked.set(profile, e.items);
      setItems(e.items);
    });
    const ask = () => host.send({ type: "history.recent", profile, max: 50 });
    ask();
    // The profile's browser may not be up yet when the first start page is: ask once more.
    const again = setTimeout(ask, 1500);
    return () => {
      stop();
      clearTimeout(again);
    };
  }, [host, profile]);
  return items;
}

/** A start-page message: a notice, or a signed https frame (StartPage.messageHTML). */
function Note({ message, cloud, open }: { message: CloudMessage; cloud: NonNullable<Props["cloud"]>; open(url: string): void }) {
  useEffect(() => cloud.markShown(message), [message.id]);
  const close = (message.dismissible ?? true) && (
    <button type="button" className="x" title={tr("Dismiss")} aria-label={tr("Dismiss")} onClick={() => cloud.dismiss(message)}>
      ×
    </button>
  );
  if (message.kind === "embed") {
    const embed = message.embed;
    if (!embed || !/^https:\/\//i.test(embed.url)) return null;
    return (
      <section className="msg embed">
        <iframe
          src={embed.url}
          height={Math.min(480, Math.max(120, embed.height))}
          sandbox="allow-scripts allow-forms allow-popups"
          referrerPolicy="no-referrer"
          loading="lazy"
          title={message.title || "Melon"}
        />
        {close}
      </section>
    );
  }
  const cta = messageLink(message);
  const tone = ["success", "warning", "critical"].includes(message.tone ?? "") ? ` tone-${message.tone}` : "";
  return (
    <section className={`msg${tone}`}>
      <span className="mi">
        <Icon name="sparkles" size={15} />
      </span>
      <div>
        {message.title && <h2>{message.title}</h2>}
        {paragraphs(message).map((p, i) => (
          <p key={i}>{p}</p>
        ))}
        {message.image && /^https:\/\//i.test(message.image) && <img className="art" alt="" src={message.image} />}
        {cta && (
          <a
            className="cta"
            href={cta.url}
            onClick={(e) => {
              e.preventDefault();
              cloud.clicked(message);
              open(cta.url);
            }}
          >
            {cta.label} →
          </a>
        )}
      </div>
      {close}
    </section>
  );
}

const isAddress = (q: string) =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(q) || (!/\s/.test(q) && (/^localhost(:\d+)?(\/|$)/i.test(q) || /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(q)));

export function StartPage({ host, profile, cloud, search, tabs, archive, open, empty, frame }: Props) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  const [query, setQuery] = useState("");
  const history = useHistory(host, profile);
  const icons = new Map([...archive, ...tabs].flatMap((t) => (t.icon && hostOf(t.url) ? [[hostOf(t.url), t.icon] as const] : [])));
  const sites = IS_PRIVATE ? [] : recentSites(history, icons, 6);
  if (empty)
    return (
      <div className="start empty">
        <div className="start-main">
          <div className="date">{dateLine(now)}</div>
          <h1>{greeting(now)}</h1>
          <p className="none">{tr("This Space has no tabs yet.")}</p>
          <div className="hints">
            <span>
              <kbd>Ctrl T</kbd>{" "}{tr("Command bar")}</span>
            <span>
              <kbd>Ctrl L</kbd>{" "}{tr("Open a URL")}</span>
          </div>
        </div>
      </div>
    );
  return (
    <div className={frame ? "start tab" : "start"} style={frame && { right: "auto", ...frame }}>
      <div className="start-main">
        {IS_PRIVATE ? (
          <>
            <h1>{tr("Private window")}</h1>
            <p className="private-note">{tr("{PRIVATE_FOOTNOTE} Downloads are kept.", { PRIVATE_FOOTNOTE })}</p>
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
            placeholder={tr("Search or enter address")}
            aria-label={tr("Search or enter address")}
          />
          <kbd>Ctrl L</kbd>
        </form>
        {sites.length > 0 && (
          <nav className="tiles" aria-label={tr("Recently visited")}>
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
        {!IS_PRIVATE && cloud && cloud.start.length > 0 && (
          <div className="msgs">
            {cloud.start.map((m) => (
              <Note key={m.id} message={m} cloud={cloud} open={open} />
            ))}
          </div>
        )}
      </div>
      <div className="hints">
        <span>
          <kbd>Ctrl T</kbd>{" "}{tr("Command bar")}</span>
        <span>
          <kbd>Ctrl Shift N</kbd>{" "}{tr("Private window")}</span>
      </div>
    </div>
  );
}
