/**
 * The pieces Settings is built from, after the macOS dialog's (DialogStyle.swift): uppercase section labels, rounded
 * cards of rows, a row with an icon tile, a title and a control, the pill segmented control, switches, popups, soft
 * buttons and the tick slider. Styles are in settings.css.
 */
import { useRef, useState, type ReactNode } from "react";

// MARK: - Glyphs

/** The row icons (outline, drawn on a 16-unit grid like icons.tsx) and the nav's filled tile glyphs. */
const LINES = {
  search: "M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3.2 3.2",
  house: "M2.5 7.5 8 3l5.5 4.5M4 6.5v6.5h3v-3.5h2V13h3V6.5",
  archivebox: "M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9h3",
  memorychip: "M3 4.5h10v7H3zM5.5 4.5v7M8 4.5v7M10.5 4.5v7M4.5 2.5v2M11.5 2.5v2M4.5 11.5v2M11.5 11.5v2",
  link: "M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-.8.8M9.2 6.8a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l.8-.8",
  addressbar: "M2 4a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 14 4v8a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12zM2 6.5h12M4 4.5h8",
  capsule: "M5.5 4.5h5a3.5 3.5 0 0 1 0 7h-5a3.5 3.5 0 0 1 0-7z",
  listbullet: "M6 4.5h7.5M6 8h7.5M6 11.5h7.5M3 4.5h.1M3 8h.1M3 11.5h.1",
  margin: "M2 3.5a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 14 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12.5zM4.5 4.5h7v7h-7z",
  corners: "M3 6a3 3 0 0 1 3-3h4a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z",
  split: "M2 4.5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM8 2.5v11",
  header: "M2 4.5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM2 5.5h12",
  window: "M2.5 3.5h11v9h-11zM2.5 6h11M4.5 4.8h.1M6 4.8h.1",
  drop: "M8 2.5s4 4.2 4 7a4 4 0 0 1-8 0c0-2.8 4-7 4-7z",
  grain: "M4 4h.1M8 4h.1M12 4h.1M6 6h.1M10 6h.1M4 8h.1M8 8h.1M12 8h.1M6 10h.1M10 10h.1M4 12h.1M8 12h.1M12 12h.1",
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9M7 7v4M9 7v4",
  key: "M10.5 9.5a3 3 0 1 0-2.9-3.8L2.5 10.8V13h2.2v-1.5h1.5V10h1.5l.9-.9a3 3 0 0 0 1.9.4zM11 5.5h.1",
  lockshield: "M8 2 13 4v4c0 3-2.2 5.2-5 6-2.8-.8-5-3-5-6V4zM6 8h4v3H6zM6.8 8V7a1.2 1.2 0 0 1 2.4 0v1",
  cookie: "M13.5 8.5A5.5 5.5 0 1 1 7.5 2.5a2 2 0 0 0 2.5 2.5 2 2 0 0 0 3.5 3.5zM6 6.5h.1M5.5 10h.1M9 10.5h.1",
  shield: "M8 2 13 4v4c0 3-2.2 5.2-5 6-2.8-.8-5-3-5-6V4z",
  doc: "M4 2.5h5.5L12 5v8.5H4zM9.5 2.5V5H12M6 8h4M6 10.5h4",
  globe: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c1.8 1.6 2.6 3.6 2.6 6S9.8 12.4 8 14c-1.8-1.6-2.6-3.6-2.6-6S6.2 3.6 8 2z",
  code: "M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5",
  at: "M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zm0 0v1a1.7 1.7 0 0 0 3.3 0V8a5.8 5.8 0 1 0-2.4 4.7",
  download: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 5v5.5M5.8 8.5 8 10.7l2.2-2.2",
  gears: "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1",
  puzzle: "M3 6h2.5a1.5 1.5 0 1 1 3 0H11v2.5a1.5 1.5 0 1 1 0 3V13H3z",
  flag: "M3.5 14V2.5M3.5 3h8l-1.5 3 1.5 3h-8",
  folder: "M2 4.5a1 1 0 0 1 1-1h3.2L8 5h5a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z",
  clock: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.5V8l2.5 1.5",
  language: "M2.5 4h6M5.5 2.5V4M4 4c.4 2.4 1.8 4.2 4 5.2M7 4c-.4 2.4-1.8 4.2-4 5.2M8.5 13.5l2.5-6 2.5 6M9.3 11.5h3.4",
  info: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.5V11M8 5h.1",
  person: "M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.5c.6-2.4 2.6-3.8 5-3.8s4.4 1.4 5 3.8",
  laptop: "M3.5 4h9v6.5h-9zM2 12.5h12",
  phone: "M5 2h6v12H5zM7.3 12h1.4",
  envelope: "M2.5 4h11v8h-11zM2.5 4.5 8 9l5.5-4.5",
  sync: "M12.8 6.5A5 5 0 0 0 3.6 5M3.2 9.5a5 5 0 0 0 9.2 1.5M3.5 2.5V5H6M12.5 13.5V11H10",
  plus: "M8 3v10M3 8h10",
  pencil: "M10.5 2.8l2.7 2.7-7.7 7.7H2.8v-2.7zM9 4.3l2.7 2.7",
  arrowright: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM5.5 8h5M8.5 6 10.5 8l-2 2",
  arrowupright: "M5 11 11 5M6 5h5v5",
  updown: "M5 6 8 3l3 3M5 10l3 3 3-3",
  xmark: "M4 4l8 8M12 4l-8 8",
  check: "M3.5 8.5 6.5 11.5 12.5 4.5",
  warning: "M8 2.5 14.5 13.5h-13zM8 6.5v3.5M8 11.8v.1",
  keyboard: "M2 4.5h12v7H2zM4.5 6.5h.1M6.8 6.5h.1M9.2 6.5h.1M11.5 6.5h.1M5 9.5h6",
  bug: "M5.5 6.5a2.5 2.5 0 0 1 5 0V10a2.5 2.5 0 0 1-5 0zM8 6.5v6M3 8h2.5M10.5 8H13M3.5 5l2 1.5M12.5 5l-2 1.5M3.5 12l2-1.5M12.5 12l-2-1.5",
  server: "M3 3h10v4H3zM3 9h10v4H3zM5 5h.1M5 11h.1",
  sparkles: "M6.5 3.5 7.6 6.4l2.9 1.1-2.9 1.1-1.1 2.9-1.1-2.9-2.9-1.1 2.9-1.1zM12 2v2.5M10.8 3.2h2.4M12 10.5v3M10.5 12h3",
  textsearch: "M6.5 10.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM9.4 9.4l4.1 4.1M4.8 5.5h3.4M4.8 7.5h2.4",
  peek: "M2 3.5h9v7H2zM6.5 7.5h7.5v5H6.5z",
  pip: "M2 3.5h12v9H2zM8 8h4.5v3H8z",
  terminal: "M2 3.5h12v9H2zM4.5 6.5 6.5 8l-2 1.5M8 10h3",
  orbs: "M5 10.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM11 10.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
  drive: "M2.5 9.5 4 4h8l1.5 5.5M2.5 9.5h11v3h-11zM11 11h.1",
  desktop: "M2 3h12v8H2zM6 13.5h4M8 11v2.5",
  network: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c1.8 1.6 2.6 3.6 2.6 6S9.8 12.4 8 14",
  record: "M2.5 3.5h11v9h-11zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z",
  hand: "M5.5 8V4a1 1 0 0 1 2 0v3.5V3a1 1 0 0 1 2 0v4.5V4a1 1 0 0 1 2 0v5c0 2.5-1.7 4.5-4 4.5-1.4 0-2.4-.6-3.2-1.7L2.8 9.6a1 1 0 0 1 1.6-1.2z",
  personkey: "M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM1.8 13c.5-2.2 2.2-3.5 4.2-3.5 1 0 1.9.3 2.6.8M11.5 9a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM11.5 12v2M11.5 13.2h1.2",
  chart: "M2.5 13.5h11M4.5 11V8M7.5 11V5M10.5 11V7",
  bubble: "M2.5 3.5h11v7H7l-3 2.5v-2.5H2.5z",
  tv: "M2 3.5h12v8H2zM5.5 13.5h5",
  play: "M2 3.5h12v9H2zM6.5 6v4l3.5-2z",
  dashed: "M3 5V3.5h1.5M6.5 3.5h3M11.5 3.5H13V5M13 7v2M13 11v1.5h-1.5M9.5 12.5h-3M4.5 12.5H3V11M3 9V7",
  chevronup: "M4.5 10 8 6.5l3.5 3.5",
  chevrondown: "M4.5 6 8 9.5 11.5 6",
  grip: "M3.5 5.5h9M3.5 8h9M3.5 10.5h9",
  copy: "M5.5 5.5h7v8h-7zM3.5 10.5v-8h7",
} as const;

export type LineName = keyof typeof LINES;

export function Line({ name, size = 15 }: { name: LineName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <path d={LINES[name]} fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * The nav's filled glyphs (gearshape.fill, paintpalette.fill, …): drawn in `fg` with their details cut out in `bg`, the
 * colour of the tile they sit on.
 */
export type NavGlyph = "gear" | "palette" | "grid" | "keyboard" | "person" | "hand" | "import" | "network" | "lockshield" | "sparkles" | "info" | "sliders";

export function Filled({ name, fg, bg, size = 13 }: { name: NavGlyph; fg: string; bg: string; size?: number }) {
  let body: ReactNode;
  switch (name) {
    case "gear":
      body = (
        <>
          <circle cx="8" cy="8" r="5.3" fill="none" stroke={fg} strokeWidth="2.6" strokeDasharray="2.08 2.08" />
          <circle cx="8" cy="8" r="4.7" fill={fg} />
          <circle cx="8" cy="8" r="1.8" fill={bg} />
        </>
      );
      break;
    case "palette":
      body = (
        <>
          <path d="M8 1.8a6.2 6.2 0 1 0 0 12.4c1.1 0 1.6-.7 1.4-1.5-.3-1 .3-1.9 1.4-1.9h1.4c1.4 0 2.2-1 2.2-2.4C14.4 4.6 11.6 1.8 8 1.8z" fill={fg} />
          <circle cx="4.8" cy="7.6" r="1.05" fill={bg} />
          <circle cx="6.6" cy="4.8" r="1.05" fill={bg} />
          <circle cx="9.9" cy="4.9" r="1.05" fill={bg} />
          <circle cx="11.8" cy="7.6" r="1.05" fill={bg} />
        </>
      );
      break;
    case "grid":
      body = (
        <>
          <rect x="2.2" y="2.2" width="5" height="5" rx="1.3" fill={fg} />
          <rect x="8.8" y="2.2" width="5" height="5" rx="1.3" fill={fg} />
          <rect x="2.2" y="8.8" width="5" height="5" rx="1.3" fill={fg} />
          <rect x="8.8" y="8.8" width="5" height="5" rx="1.3" fill={fg} />
        </>
      );
      break;
    case "keyboard":
      body = (
        <>
          <rect x="1.2" y="3.6" width="13.6" height="8.8" rx="1.8" fill={fg} />
          {[3.4, 5.6, 7.8, 10, 12.2].map((x) => (
            <rect key={x} x={x - 0.6} y="5.4" width="1.2" height="1.2" rx=".3" fill={bg} />
          ))}
          {[4.5, 6.7, 8.9, 11.1].map((x) => (
            <rect key={x} x={x - 0.6} y="7.4" width="1.2" height="1.2" rx=".3" fill={bg} />
          ))}
          <rect x="4.8" y="9.5" width="6.4" height="1.2" rx=".4" fill={bg} />
        </>
      );
      break;
    case "person":
      body = (
        <>
          <circle cx="8" cy="8" r="6.4" fill={fg} />
          <circle cx="8" cy="6.4" r="2.2" fill={bg} />
          <path d="M3.9 12.4c.9-1.6 2.4-2.5 4.1-2.5s3.2.9 4.1 2.5A6.2 6.2 0 0 1 8 14a6.2 6.2 0 0 1-4.1-1.6z" fill={bg} />
        </>
      );
      break;
    case "hand":
      body = (
        <path
          d="M5.2 8.6V3.6a.95.95 0 0 1 1.9 0v3.6V2.7a.95.95 0 0 1 1.9 0v4.5V3.3a.95.95 0 0 1 1.9 0v4.6V5.2a.95.95 0 0 1 1.9 0v4.6c0 2.6-1.9 4.5-4.4 4.5-1.6 0-2.7-.6-3.6-1.8L3 10.2a1 1 0 0 1 1.5-1.3z"
          fill={fg}
        />
      );
      break;
    case "import":
      body = (
        <>
          <path d="M2.6 6.4h3v1.4h4.8V6.4h3v6.2a1.6 1.6 0 0 1-1.6 1.6H4.2a1.6 1.6 0 0 1-1.6-1.6z" fill={fg} />
          <path d="M8 1.8v6.4M5.6 6 8 8.4 10.4 6" fill="none" stroke={fg} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
      break;
    case "network":
      body = (
        <g fill="none" stroke={fg} strokeWidth="1.45">
          <circle cx="8" cy="8" r="5.9" />
          <path d="M2.1 8h11.8M8 2.1c1.7 1.6 2.5 3.6 2.5 5.9s-.8 4.3-2.5 5.9c-1.7-1.6-2.5-3.6-2.5-5.9s.8-4.3 2.5-5.9zM3.2 4.8h9.6M3.2 11.2h9.6" />
        </g>
      );
      break;
    case "lockshield":
      body = (
        <>
          <path d="M8 1.5 13.5 3.6v4.2c0 3.2-2.3 5.6-5.5 6.7-3.2-1.1-5.5-3.5-5.5-6.7V3.6z" fill={fg} />
          <rect x="5.9" y="7.2" width="4.2" height="3.4" rx=".7" fill={bg} />
          <path d="M6.7 7.3v-1a1.3 1.3 0 0 1 2.6 0v1" fill="none" stroke={bg} strokeWidth="1.1" />
        </>
      );
      break;
    case "sparkles":
      body = (
        <>
          <path d="M6.6 3.2 7.8 6.9l3.7 1.2-3.7 1.2-1.2 3.7-1.2-3.7-3.7-1.2 3.7-1.2z" fill={fg} />
          <path d="M12 1.6l.55 1.65 1.65.55-1.65.55L12 6l-.55-1.65L9.8 3.8l1.65-.55z" fill={fg} />
          <path d="M11.6 10.2l.4 1.2 1.2.4-1.2.4-.4 1.2-.4-1.2-1.2-.4 1.2-.4z" fill={fg} />
        </>
      );
      break;
    case "info":
      body = (
        <>
          <circle cx="8" cy="8" r="6.4" fill={fg} />
          <circle cx="8" cy="5" r="1" fill={bg} />
          <rect x="7.2" y="6.8" width="1.6" height="4.8" rx=".7" fill={bg} />
        </>
      );
      break;
    case "sliders":
      body = (
        <g stroke={fg} strokeWidth="1.5" strokeLinecap="round">
          <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
          <circle cx="10.5" cy="4.5" r="1.5" fill={bg} />
          <circle cx="5.5" cy="8" r="1.5" fill={bg} />
          <circle cx="9" cy="11.5" r="1.5" fill={bg} />
        </g>
      );
      break;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {body}
    </svg>
  );
}

// MARK: - Layout

/** An uppercase label over a group of controls, with an optional grey note under it. */
export function Section({ title, footer, children }: { title: string; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="sd-section">
      <h5>{title}</h5>
      {children}
      {footer && <p className="sd-footnote">{footer}</p>}
    </section>
  );
}

/** A rounded card of rows separated by hairlines. */
export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `sd-card ${className}` : "sd-card"}>{children}</div>;
}

/**
 * One row of a card: an icon tile, a title with an optional detail line, and the control. Double-clicking the label puts
 * the setting back to its default when `reset` is given, with a brief flash (as on macOS).
 */
export function Row({
  icon,
  iconColor,
  title,
  detail,
  reset,
  children,
  onClick,
  unavailable,
}: {
  icon?: LineName;
  iconColor?: string;
  title: ReactNode;
  detail?: ReactNode;
  reset?: () => void;
  children?: ReactNode;
  onClick?: () => void;
  /** Shown as on macOS but greyed out, with this short note under the title: Windows doesn't have it yet. */
  unavailable?: string;
}) {
  const [flash, setFlash] = useState(false);
  const timer = useRef<number>();
  if (unavailable) reset = undefined;
  const label = (
    <div
      className={`sd-label${reset ? " resets" : ""}${flash ? " flash" : ""}`}
      title={reset ? "Double-click to reset to the default" : undefined}
      onDoubleClick={
        reset
          ? () => {
              reset();
              setFlash(true);
              window.clearTimeout(timer.current);
              timer.current = window.setTimeout(() => setFlash(false), 120);
            }
          : undefined
      }
    >
      {icon && (
        <span className="sd-rowicon" style={iconColor ? { color: iconColor } : undefined}>
          <Line name={icon} size={15} />
        </span>
      )}
      <span className="sd-titles">
        <span className="sd-title">{title}</span>
        {detail && <span className="sd-detail">{detail}</span>}
        {unavailable && <span className="sd-unavailable">{unavailable}</span>}
      </span>
    </div>
  );
  if (onClick)
    return (
      <button className={detail ? "sd-row tall link" : "sd-row link"} onClick={onClick}>
        {label}
        {children}
      </button>
    );
  return (
    <div className={`sd-row${detail || unavailable ? " tall" : ""}${unavailable ? " unavailable" : ""}`} aria-disabled={unavailable ? true : undefined}>
      {label}
      {children}
    </div>
  );
}

/** A row that opens a page in a new tab, with the ↗ arrow. */
export function PageRow({ icon, title, detail, open }: { icon: LineName; title: string; detail?: string; open(): void }) {
  return (
    <Row icon={icon} title={title} detail={detail} onClick={open}>
      <span className="sd-arrow">
        <Line name="arrowupright" size={12} />
      </span>
    </Row>
  );
}

// MARK: - Controls

export function Toggle({ on, set, label, disabled }: { on: boolean; set(on: boolean): void; label?: string; disabled?: boolean }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      className={on ? "sd-switch on" : "sd-switch"}
      onClick={() => set(!on)}
    >
      <i />
    </button>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  set,
  label,
  disabled,
}: {
  options: readonly { id: T; title: string }[];
  value: T;
  set(value: T): void;
  label?: string;
  disabled?: boolean;
}) {
  const at = Math.max(0, options.findIndex((o) => o.id === value));
  return (
    <div className={disabled ? "sd-seg disabled" : "sd-seg"} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} style={{ "--n": options.length, "--at": at } as React.CSSProperties}>
      <span className="sd-seg-thumb" aria-hidden="true" />
      {options.map((o) => (
        <button key={o.id} role="radio" aria-checked={o.id === value} disabled={disabled} className={o.id === value ? "on" : undefined} onClick={() => set(o.id)}>
          {o.title}
        </button>
      ))}
    </div>
  );
}

/** The ↕ popup: the value as plain text with the up-down chevrons before it, opening the system list. */
export function Popup<T extends string | number>({
  options,
  value,
  set,
  label,
  disabled,
}: {
  options: readonly { id: T; title: string }[];
  value: T;
  set(value: T): void;
  label?: string;
  disabled?: boolean;
}) {
  const current = options.find((o) => o.id === value) ?? options[0];
  return (
    <span className={disabled ? "sd-popup disabled" : "sd-popup"}>
      <Line name="updown" size={11} />
      <span>{current?.title}</span>
      <select
        aria-label={label}
        disabled={disabled}
        value={String(value)}
        onChange={(e) => {
          const picked = options.find((o) => String(o.id) === e.target.value);
          if (picked) set(picked.id);
        }}
      >
        {options.map((o) => (
          <option key={String(o.id)} value={String(o.id)}>
            {o.title}
          </option>
        ))}
      </select>
    </span>
  );
}

/** A slider in whole points with a tick per step (as AppKit draws a stepped slider) and the value after it. */
export function PointsSlider({
  value,
  min,
  max,
  set,
  label,
  unit = "pt",
  ticks = true,
}: {
  value: number;
  min: number;
  max: number;
  set(value: number): void;
  label: string;
  unit?: string;
  ticks?: boolean;
}) {
  const steps = max - min;
  return (
    <span className="sd-slider">
      <span className="sd-track">
        {ticks && (
          <span className="sd-ticks" aria-hidden="true">
            {Array.from({ length: steps + 1 }, (_, i) => (
              <i key={i} style={{ "--t": i / steps } as React.CSSProperties} />
            ))}
          </span>
        )}
        <input
          type="range"
          min={min}
          max={max}
          step={1}
          value={value}
          aria-label={label}
          aria-valuetext={`${value} ${unit === "pt" ? "points" : unit}`}
          style={{ "--fill": `${((value - min) / steps) * 100}%` } as React.CSSProperties}
          onChange={(e) => set(Number(e.target.value))}
        />
      </span>
      <span className="sd-value">
        {value} {unit}
      </span>
    </span>
  );
}

export function SoftButton({
  children,
  prominent,
  destructive,
  disabled,
  onClick,
  type = "button",
}: {
  children: ReactNode;
  prominent?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  type?: "button" | "submit";
}) {
  return (
    <button type={type} className={`sd-button${prominent ? " prominent" : ""}${destructive ? " destructive" : ""}`} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

export function Field({
  value,
  set,
  placeholder,
  icon,
  mono,
  width,
  type = "text",
  autoFocus,
  commit,
}: {
  value: string;
  set(value: string): void;
  placeholder?: string;
  icon?: LineName;
  mono?: boolean;
  width?: number;
  type?: string;
  autoFocus?: boolean;
  /** Called when the field loses focus or Enter is pressed. */
  commit?: () => void;
}) {
  return (
    <label className={mono ? "sd-field mono" : "sd-field"} style={width ? { width, flex: "none" } : undefined}>
      {icon && <Line name={icon} size={13} />}
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(e) => set(e.target.value)}
        onBlur={commit}
        onKeyDown={commit ? (e) => e.key === "Enter" && commit() : undefined}
        spellCheck={false}
      />
    </label>
  );
}
