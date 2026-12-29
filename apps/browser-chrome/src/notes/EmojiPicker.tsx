/**
 * A note's icon picker (a `.mln-pop`), Notion-like: search every emoji by name, jump between categories, recent picks
 * first, Random and Remove. Arrow keys move through the grid (from the search field too), Return picks, Escape and an
 * outside click close it, and it stays inside the viewport. The data (names and groups) is Unicode's, from
 * `unicode-emoji-json` (MIT), generated into emoji-data.json.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import DATA from "./emoji-data.json";
import { NIcon } from "./icons.js";
import { t, tn } from "@melon/i18n";

type Group = { group: string; emoji: [string, string][] };
const GROUPS = DATA as Group[];
const TABS: Record<string, string> = {
  Recent: "🕘", Smileys: "😀", People: "👋", Nature: "🌿", Food: "🍎", Travel: "✈️", Activities: "⚽", Objects: "💡", Symbols: "🔣", Flags: "🏳️",
};
const NAMES = new Map(GROUPS.flatMap((g) => g.emoji.map(([e, n]) => [e, n] as const)));
const RECENT_KEY = "melon.notes.recentEmoji";
const COLS = 9;

/** Every emoji, for tests and the iPhone's parity. */
export const EMOJI: readonly string[] = GROUPS.flatMap((g) => g.emoji.map(([e]) => e));

function recent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, COLS * 2) : [];
  } catch {
    return [];
  }
}
function remember(e: string): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...recent().filter((x) => x !== e)].slice(0, COLS * 2)));
  } catch {
    /* private storage: no recents */
  }
}

/** Emoji whose name has a word starting with every word typed ("red he" → red heart). */
export function searchEmoji(query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const q = words.join(" ");
  const out: { e: string; rank: number; at: number }[] = [];
  for (const g of GROUPS)
    for (const [e, raw] of g.emoji) {
      const name = raw.toLowerCase();
      const parts = name.split(/[\s:,-]+/);
      if (!words.every((w) => parts.some((p) => p.startsWith(w)))) continue;
      // The closest names first ("heart" → the hearts, then faces with hearts), else Unicode's order.
      const rank = name === q ? 0 : parts.includes(q) && parts.length <= 2 ? 1 : name.startsWith(q) ? 2 : parts.includes(words[0]!) ? 3 : 4;
      out.push({ e, rank, at: out.length });
    }
  return out.sort((a, b) => a.rank - b.rank || a.at - b.at).map((x) => x.e);
}

export function EmojiPicker(props: {
  /** The element it opens from (it is placed below it). */
  anchor: DOMRect;
  current: string | null;
  onPick: (emoji: string | null) => void;
  onClose: () => void;
}): ReactNode {
  const el = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(-1);
  const [hover, setHover] = useState<string | null>(null);
  const [tab, setTab] = useState<string>("Recent");
  const recents = useMemo(recent, []);

  // What the grid shows: search results, or every section (recent picks first).
  const sections = useMemo((): { group: string; emoji: string[] }[] => {
    if (q.trim()) return [{ group: "Results", emoji: searchEmoji(q) }];
    const all = GROUPS.map((g) => ({ group: g.group, emoji: g.emoji.map(([e]) => e) }));
    return recents.length ? [{ group: "Recent", emoji: recents }, ...all] : all;
  }, [q, recents]);
  const flat = useMemo(() => sections.flatMap((s) => s.emoji), [sections]);

  useLayoutEffect(() => {
    const box = el.current?.getBoundingClientRect();
    const w = box?.width ?? 360;
    const h = box?.height ?? 400;
    const left = Math.min(Math.max(8, props.anchor.left), window.innerWidth - w - 8);
    let top = props.anchor.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, props.anchor.top - h - 6);
    setPos({ left, top });
  }, [props.anchor]);

  useEffect(() => {
    if (pos) input.current?.focus();
  }, [pos]);

  useEffect(() => {
    if (active < 0) return;
    const b = grid.current?.querySelector<HTMLElement>(`[data-i="${active}"]`);
    b?.focus();
    b?.scrollIntoView({ block: "nearest" });
  }, [active]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!el.current?.contains(e.target as Node)) props.onClose();
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [props.onClose]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (e: string | null): void => {
    if (e) remember(e);
    props.onPick(e);
  };

  const onKey = (e: React.KeyboardEvent): void => {
    const step: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLS, ArrowUp: -COLS };
    const inField = e.target === input.current;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (q && inField) setQ("");
      else props.onClose();
    } else if (e.key === "Enter") {
      const target = active >= 0 ? flat[active] : inField ? flat[0] : undefined;
      if (target) {
        e.preventDefault();
        pick(target);
      }
    } else if (e.key in step && !(inField && (e.key === "ArrowLeft" || e.key === "ArrowRight"))) {
      e.preventDefault();
      if (!flat.length) return;
      if (active < 0) return setActive(0);
      const next = active + step[e.key]!;
      if (next < 0 && e.key === "ArrowUp") {
        setActive(-1);
        input.current?.focus();
      } else setActive(Math.min(flat.length - 1, Math.max(0, next)));
    } else if (!inField && e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
      // Typing anywhere searches.
      input.current?.focus();
    }
  };

  const jump = (group: string): void => {
    setQ("");
    setTab(group);
    requestAnimationFrame(() => grid.current?.querySelector(`[data-g="${group}"]`)?.scrollIntoView({ block: "start" }));
  };

  // The tab under the grid's top edge follows scrolling.
  const onScroll = (): void => {
    const g = grid.current;
    if (!g || q) return;
    const top = g.getBoundingClientRect().top + 4;
    let cur = sections[0]?.group ?? "";
    for (const h of g.querySelectorAll<HTMLElement>("[data-g]")) if (h.getBoundingClientRect().top <= top) cur = h.dataset.g!;
    if (cur !== tab) setTab(cur);
  };

  let i = -1;
  const shown = hover ?? (active >= 0 ? flat[active] : props.current) ?? null;
  return (
    <div
      ref={el}
      className="mln-pop nt-emoji"
      role="dialog"
      aria-label={t("Choose an icon")}
      style={pos ? { right: "auto", left: pos.left, top: pos.top } : { right: "auto", left: -9999, top: -9999 }}
      onKeyDown={onKey}
    >
      <div className="nt-emoji__top">
        <label className="nt-emoji__search">
          <NIcon name="search" size={14} />
          <input
            ref={input}
            value={q}
            placeholder={t("Search emoji")}
            aria-label={t("Search emoji")}
            spellCheck={false}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(-1);
              grid.current?.scrollTo({ top: 0 });
            }}
          />
        </label>
        <button
          className="nt-emoji__btn"
          title={t("A random emoji")}
          onClick={() => pick(EMOJI[Math.floor(Math.random() * EMOJI.length)]!)}
        >{t("Random")}</button>
        <button className="nt-emoji__btn" disabled={!props.current} onClick={() => pick(null)}>{t("Remove")}</button>
      </div>
      {!q && (
        <div className="nt-emoji__tabs" role="tablist" aria-label={t("Categories")}>
          {sections.map((s) => (
            <button
              key={s.group}
              role="tab"
              aria-selected={tab === s.group}
              title={t(s.group)}
              className={`nt-emoji__tab${tab === s.group ? " is-on" : ""}`}
              onClick={() => jump(s.group)}
            >
              {TABS[s.group] ?? "•"}
            </button>
          ))}
        </div>
      )}
      <div ref={grid} className="nt-emoji__scroll" onScroll={onScroll} onMouseLeave={() => setHover(null)}>
        {sections.map((s) => (
          <section key={s.group} className="nt-emoji__sec">
            <div className="nt-emoji__label" data-g={s.group}>
              {s.group === "Results" ? s.emoji.length ? tn(s.emoji.length, "{count} match", "{count} matches") : t("No matches") : t(s.group)}
            </div>
            <div className="nt-emoji__grid" role="listbox" aria-label={t(s.group)}>
              {s.emoji.map((e) => {
                i++;
                const idx = i;
                return (
                  <button
                    key={`${s.group}:${e}`}
                    data-i={idx}
                    role="option"
                    aria-selected={e === props.current}
                    aria-label={NAMES.get(e) ?? e}
                    tabIndex={idx === active ? 0 : -1}
                    className={`nt-emoji__cell${e === props.current ? " is-on" : ""}`}
                    onMouseEnter={() => setHover(e)}
                    onClick={() => pick(e)}
                  >
                    {e}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
      <div className="nt-emoji__foot" aria-live="polite">
        {shown ? (
          <>
            <span className="nt-emoji__big">{shown}</span>
            <span className="nt-emoji__name">{NAMES.get(shown) ?? ""}</span>
          </>
        ) : (
          <span className="nt-emoji__name">{t("Pick an icon for this note")}</span>
        )}
      </div>
    </div>
  );
}

export const EMOJI_CSS = `
.nt-emoji{position:fixed;z-index:60;display:flex;flex-direction:column;width:372px;padding:0;overflow:hidden}
.nt-emoji__top{display:flex;align-items:center;gap:4px;padding:8px 8px 6px}
.nt-emoji__search{display:flex;align-items:center;gap:6px;flex:1;min-width:0;height:30px;padding:0 8px;border-radius:8px;background:var(--bg-sunken);box-shadow:inset 0 0 0 .5px var(--border);color:var(--text-faint);transition:box-shadow var(--dur) var(--ease)}
.nt-emoji__search:focus-within{box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
.nt-emoji__search input{flex:1;min-width:0;height:100%;border:0;outline:none;background:transparent;color:var(--text);font:13px/1 var(--font-ui)}
.nt-emoji__search input::placeholder{color:var(--text-faint)}
.nt-emoji__btn{flex:none;height:30px;padding:0 9px;border:0;border-radius:8px;background:transparent;color:var(--text-muted);font:500 12.5px/1 var(--font-ui);transition:background .12s var(--ease),color .12s var(--ease)}
.nt-emoji__btn:hover:not(:disabled){background:var(--bg-hover);color:var(--text)}
.nt-emoji__btn:active:not(:disabled){background:var(--bg-active)}
.nt-emoji__btn:disabled{opacity:.4}
.nt-emoji__btn:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.nt-emoji__tabs{display:flex;gap:1px;padding:0 8px 6px;border-bottom:1px solid var(--border-subtle)}
.nt-emoji__tab{flex:1;display:grid;place-items:center;height:28px;border:0;border-radius:7px;background:transparent;font-size:15px;line-height:1;filter:grayscale(1);opacity:.55;transition:background .12s var(--ease),opacity .12s var(--ease),filter .12s var(--ease)}
.nt-emoji__tab:hover{background:var(--bg-hover);opacity:.9;filter:none}
.nt-emoji__tab.is-on{background:var(--bg-active);opacity:1;filter:none}
.nt-emoji__tab:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.nt-emoji__scroll{height:272px;overflow-y:auto;scrollbar-gutter:stable;padding:0 6px 6px;overscroll-behavior:contain}
.nt-emoji__sec{content-visibility:auto;contain-intrinsic-size:auto 400px}
.nt-emoji__label{position:sticky;top:0;z-index:1;padding:8px 4px 4px;background:var(--bg-raised);color:var(--text-faint);font-size:11.5px;font-weight:500}
.nt-emoji__grid{display:grid;grid-template-columns:repeat(${COLS},1fr);gap:1px}
.nt-emoji__cell{display:grid;place-items:center;height:36px;border:0;border-radius:8px;background:transparent;font-size:21px;line-height:1;cursor:default;transition:background .1s var(--ease),transform .12s var(--ease)}
.nt-emoji__cell:hover{background:var(--bg-hover)}
.nt-emoji__cell:active{transform:scale(.9);background:var(--bg-active)}
.nt-emoji__cell.is-on{background:var(--accent-soft)}
.nt-emoji__cell:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
.nt-emoji__foot{display:flex;align-items:center;gap:8px;min-height:40px;padding:0 12px;border-top:1px solid var(--border-subtle)}
.nt-emoji__big{font-size:20px;line-height:1}
.nt-emoji__name{overflow:hidden;color:var(--text-muted);font-size:12px;white-space:nowrap;text-overflow:ellipsis}
.nt-emoji__name::first-letter{text-transform:uppercase}
`;
