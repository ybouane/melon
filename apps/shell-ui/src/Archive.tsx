import type { Archived } from "@melon/shell-model";
import { forwardRef, useState } from "react";
import { Icon } from "./icons.js";
import { locale, t } from "@melon/i18n";

interface Props {
  /** Beside the Space tile, growing up (App's archiveAt). */
  at?: { left: number | "auto"; right: number | "auto"; bottom: number };
  /** The Space's archived tabs, newest first. */
  items: readonly Archived[];
  open(id: string): void;
  remove(id: string): void;
  clear(): void;
}

const host = (url: string) => {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
};

/** "1 hour ago", "2 days ago", as RelativeDateTimeFormatter writes it. */
const ago = (at: number) => {
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: "always" });
  const s = Math.round((at - Date.now()) / 1000);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [unit, size] of units) if (Math.abs(s) >= size) return rtf.format(Math.round(s / size), unit);
  return rtf.format(s, "second");
};

/** The Archive panel, as macOS's ArchivePopover: "Archive" and Clear, a search field, then the Space's archived tabs
 *  (globe, title, "host · when", ✕); choosing one opens it again. */
export const Archive = forwardRef<HTMLDivElement, Props>(function Archive({ at, items, open, remove, clear }, ref) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = q ? items.filter((a) => a.title.toLowerCase().includes(q) || a.url.toLowerCase().includes(q)) : items;
  return (
    <div ref={ref} className="downloads archive" role="dialog" aria-label={t("Archive")} style={at}>
      <header>
        <h3>{t("Archive")}</h3>
        {shown.length > 0 && (
          <button className="clear" onClick={clear}>{t("Clear")}</button>
        )}
      </header>
      <input autoFocus placeholder={t("Search archived tabs")} aria-label={t("Search archived tabs")} value={query} onChange={(e) => setQuery(e.target.value)} />
      <hr />
      {shown.length === 0 ? (
        <p className="empty">
          {query ? (
            t("No matches")
          ) : (
            <>{t("Nothing archived yet.")}<br />{t("Tabs you leave alone are archived automatically.")}</>
          )}
        </p>
      ) : (
        <ul>
          {shown.map((a) => (
            <li key={a.id}>
              <button className="what" aria-label={t("Reopen {value}", { value: a.title || a.url })} onClick={() => open(a.id)}>
                <Icon name="globe" size={13} />
                <span>
                  <strong>{a.title || a.url}</strong>
                  <small>
                    {host(a.url)} · {ago(a.at)}
                  </small>
                </span>
              </button>
              <button className="x" title={t("Remove from archive")} aria-label={t("Remove from archive")} onClick={() => remove(a.id)}>
                <Icon name="xmark" size={9} weight="semibold" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
