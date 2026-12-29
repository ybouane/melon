// melon://history, drawn by the shell (macOS MelonScheme.listPage): the Space's pages, newest first and grouped by day,
// with a search field, a button on each row that removes it, and Clear all.
import type { Host } from "@melon/bridge";
import type { Archived, Tab } from "@melon/shell-model";
import { useEffect, useState } from "react";
import { IS_PRIVATE } from "./windowRole.js";
import { locale, t as tr } from "@melon/i18n";

/** As many rows as the Mac's history keeps (HistoryStore.cap). */
const MAX = 2000;

type Entry = { url: string; title: string; time: number };

type Props = {
  host: Host;
  profile: string;
  /** Tabs and the archive lend their site icons to the rows. */
  tabs: readonly Tab[];
  archive: readonly Archived[];
  open(url: string): void;
  frame: React.CSSProperties;
};

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

const dayLabel = (time: number) => {
  const today = new Date();
  const day = new Date(time);
  if (today.toDateString() === day.toDateString()) return tr("Today");
  today.setDate(today.getDate() - 1);
  if (today.toDateString() === day.toDateString()) return tr("Yesterday");
  return day.toLocaleDateString(locale(), { weekday: "long", month: "short", day: "numeric" });
};

export function HistoryPage({ host, profile, tabs, archive, open, frame }: Props) {
  const [items, setItems] = useState<readonly Entry[]>();
  const [query, setQuery] = useState("");
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    setItems(undefined);
    if (IS_PRIVATE) return;
    const stop = host.listen((e) => {
      if (e.type === "history.recent" && e.profile === profile && e.max === MAX) setItems(e.items);
    });
    const ask = () => host.send({ type: "history.recent", profile, max: MAX });
    ask();
    // The profile's browser may not be up yet when the page is first drawn: ask once more.
    const again = setTimeout(ask, 1500);
    return () => {
      stop();
      clearTimeout(again);
    };
  }, [host, profile]);

  const icons = new Map([...archive, ...tabs].flatMap((t) => (t.icon && hostOf(t.url) ? [[hostOf(t.url), t.icon] as const] : [])));
  const q = query.trim().toLowerCase();
  const shown = (items ?? []).filter((r) => !q || r.title.toLowerCase().includes(q) || r.url.toLowerCase().includes(q));
  const days: { label: string; rows: Entry[] }[] = [];
  for (const row of shown) {
    const label = dayLabel(row.time);
    const last = days[days.length - 1];
    if (last?.label === label) last.rows.push(row);
    else days.push({ label, rows: [row] });
  }

  return (
    <div className="history-page" style={{ right: "auto", ...frame }}>
      <div className="wrap">
        <div className="hd">
          <h1>{tr("History")}</h1>
          <input className="search" aria-label={tr("Search history")} placeholder={tr("Search history…")} autoFocus value={query} onChange={(e) => setQuery(e.target.value)} />
          {asking ? (
            <span className="confirm">{tr("Clear all history?")}<button
                type="button"
                className="clearbtn danger"
                onClick={() => {
                  host.send({ type: "history.clear", profile });
                  setItems([]);
                  setAsking(false);
                }}
              >{tr("Clear")}</button>
              <button type="button" className="clearbtn" onClick={() => setAsking(false)}>{tr("Cancel")}</button>
            </span>
          ) : (
            <button type="button" className="clearbtn" disabled={!items?.length} onClick={() => setAsking(true)}>{tr("Clear all")}</button>
          )}
        </div>
        {IS_PRIVATE && <p className="none">{tr("Private windows keep no history.")}</p>}
        {days.map((day) => (
          <section key={day.label} aria-label={day.label}>
            <h2>{day.label}</h2>
            {day.rows.map((row) => {
              const icon = icons.get(hostOf(row.url));
              return (
                <div className="row" key={row.url}>
                  {icon ? <img src={icon} alt="" /> : <span className="globe">🌐</span>}
                  <a
                    className="t"
                    href={row.url}
                    onClick={(e) => {
                      e.preventDefault();
                      open(row.url);
                    }}
                  >
                    {row.title || row.url}
                  </a>
                  <span className="u">{row.url}</span>
                  <span className="tm">{new Date(row.time).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" })}</span>
                  <button
                    type="button"
                    className="del"
                    title={tr("Remove")}
                    aria-label={tr("Remove {value}", { value: row.title || row.url })}
                    onClick={() => {
                      host.send({ type: "history.delete", profile, url: row.url });
                      setItems((now) => now?.filter((r) => r.url !== row.url));
                    }}
                  >
                    ✕
                  </button>
                </div>
              );
            })}
          </section>
        ))}
        {items && !shown.length && <p className="none">{q ? tr("No matches.") : tr("No history yet.")}</p>}
      </div>
    </div>
  );
}
