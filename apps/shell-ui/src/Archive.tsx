import type { Archived } from "@melon/shell-model";
import { forwardRef, useState } from "react";
import { Favicon, Icon } from "./icons.js";

interface Props {
  items: readonly Archived[];
  open(id: string): void;
  clear(): void;
}

const host = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/.*$/, "");
const when = (at: number) => {
  const hours = Math.round((Date.now() - at) / 3600_000);
  return hours < 1 ? "Just now" : hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
};

/** Tabs put away, newest first; choosing one opens it again. */
export const Archive = forwardRef<HTMLDivElement, Props>(function Archive({ items, open, clear }, ref) {
  const [query, setQuery] = useState("");
  const shown = items.filter((a) => `${a.title} ${a.url}`.toLowerCase().includes(query.toLowerCase())).slice(0, 40);
  return (
    <div ref={ref} className="downloads archive" role="dialog" aria-label="Archived tabs">
      <h3>Archived tabs</h3>
      <input autoFocus placeholder="Search archived tabs" value={query} onChange={(e) => setQuery(e.target.value)} />
      {shown.length === 0 && <p className="empty">{items.length ? "No matches" : "Nothing archived yet"}</p>}
      <ul>
        {shown.map((a) => (
          <li key={a.id}>
            <Favicon src={a.icon} size={18} />
            <button className="what" onClick={() => open(a.id)}>
              <strong>{a.title || host(a.url)}</strong>
              <small>
                {host(a.url)} · {when(a.at)}
              </small>
            </button>
          </li>
        ))}
      </ul>
      {items.length > 0 && (
        <button className="wide" onClick={clear}>
          <Icon name="xmark" size={11} /> Clear archive
        </button>
      )}
    </div>
  );
});
