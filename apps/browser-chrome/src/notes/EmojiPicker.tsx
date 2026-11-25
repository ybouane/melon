/**
 * A small emoji grid for a note's icon (a `.mln-pop`): a curated set, a "Remove" action, arrow keys, Escape and
 * outside click close it, and it stays inside the viewport.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export const EMOJI: readonly string[] = [
  "📝",
  "📄",
  "📓",
  "📔",
  "📒",
  "📚",
  "📖",
  "🔖",
  "📌",
  "📎",
  "🗂️",
  "📁",
  "✅",
  "☑️",
  "📋",
  "🗒️",
  "🗓️",
  "⏰",
  "⭐",
  "🌟",
  "✨",
  "🔥",
  "💡",
  "🎯",
  "🚀",
  "🛠️",
  "⚙️",
  "🔧",
  "🧪",
  "🧭",
  "🧩",
  "🔍",
  "🔒",
  "🔑",
  "🐛",
  "📦",
  "💬",
  "📣",
  "✉️",
  "📞",
  "🤝",
  "👋",
  "👀",
  "🧠",
  "❤️",
  "💚",
  "💙",
  "💜",
  "🎨",
  "🎬",
  "🎵",
  "📷",
  "🖥️",
  "📱",
  "⌨️",
  "🌐",
  "🗺️",
  "🏠",
  "🏢",
  "✈️",
  "🍉",
  "🍎",
  "☕",
  "🍕",
  "🌱",
  "🌳",
  "🌸",
  "🌊",
  "☀️",
  "🌙",
  "⚡",
  "❄️",
  "💰",
  "📈",
  "📉",
  "📊",
  "🧾",
  "🏷️",
  "🎁",
  "🏆",
  "🎉",
  "🧘",
  "🏃",
  "📅",
];

export function EmojiPicker(props: {
  /** The element it opens from (it is placed below it). */
  anchor: DOMRect;
  current: string | null;
  onPick: (emoji: string | null) => void;
  onClose: () => void;
}): ReactNode {
  const el = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [active, setActive] = useState(() => Math.max(0, props.current ? EMOJI.indexOf(props.current) : 0));
  const COLS = 8;

  useLayoutEffect(() => {
    const box = el.current?.getBoundingClientRect();
    const w = box?.width ?? 300;
    const h = box?.height ?? 300;
    const left = Math.min(Math.max(8, props.anchor.left), window.innerWidth - w - 8);
    let top = props.anchor.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, props.anchor.top - h - 6);
    setPos({ left, top });
  }, [props.anchor]);

  useEffect(() => {
    el.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.focus();
  }, [active, pos]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!el.current?.contains(e.target as Node)) props.onClose();
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [props.onClose]); // eslint-disable-line react-hooks/exhaustive-deps

  const onKey = (e: React.KeyboardEvent) => {
    const step: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLS, ArrowUp: -COLS };
    if (e.key in step) {
      e.preventDefault();
      setActive((i) => Math.min(EMOJI.length - 1, Math.max(0, i + step[e.key]!)));
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    }
  };

  return (
    <div
      ref={el}
      className="mln-pop nt-emoji"
      role="dialog"
      aria-label="Choose an icon"
      style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
      onKeyDown={onKey}
    >
      <div className="nt-emoji__head">
        <span className="mln-pop__label">Icon</span>
        <button className="sp-link" disabled={!props.current} onClick={() => props.onPick(null)}>
          Remove
        </button>
      </div>
      <div className="nt-emoji__grid" role="listbox" aria-label="Emoji">
        {EMOJI.map((e, i) => (
          <button
            key={e}
            data-i={i}
            role="option"
            aria-selected={e === props.current}
            tabIndex={i === active ? 0 : -1}
            className={`nt-emoji__cell${e === props.current ? " is-on" : ""}`}
            onClick={() => props.onPick(e)}
          >
            {e}
          </button>
        ))}
      </div>
    </div>
  );
}

export const EMOJI_CSS = `
.nt-emoji{position:fixed;z-index:60;width:296px;padding:6px}
.nt-emoji__head{display:flex;align-items:center;justify-content:space-between;padding:0 0 4px}
.nt-emoji__head .mln-pop__label{padding:6px 6px 2px}
.nt-emoji__grid{display:grid;grid-template-columns:repeat(8,1fr);gap:2px}
.nt-emoji__cell{display:grid;place-items:center;height:34px;border:0;border-radius:8px;background:transparent;font-size:20px;line-height:1;cursor:default;transition:background .12s var(--ease),transform .12s var(--ease)}
.nt-emoji__cell:hover{background:var(--bg-hover)}
.nt-emoji__cell:active{transform:scale(.92);background:var(--bg-active)}
.nt-emoji__cell.is-on{background:var(--accent-soft)}
.nt-emoji__cell:focus-visible{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent-line)}
`;
