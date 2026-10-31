/**
 * A small set of UI primitives shared by the web panes. The bigger native-feel controls live
 * in SwiftUI (PLAN.md §4); these are the in-pane web widgets.
 */
import type { CSSProperties, ReactNode } from "react";

export type AmbientKind = "idle" | "running" | "needs-you" | "done-unseen";

const STATUS_COLOR: Record<AmbientKind, string> = {
  idle: "var(--text-faint)",
  running: "var(--status-running)",
  "needs-you": "var(--status-needs)",
  "done-unseen": "var(--status-done)",
};

export function StatusDot(props: { status: AmbientKind; spin?: boolean }): ReactNode {
  const style: CSSProperties = {
    display: "inline-block",
    width: 8,
    height: 8,
    borderRadius: "50%",
    background: STATUS_COLOR[props.status],
    animation: props.spin && props.status === "running" ? "cmdr-pulse 1s ease-in-out infinite" : undefined,
  };
  return <span style={style} aria-label={props.status} />;
}

export function Button(props: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "default" | "primary" | "ghost";
  disabled?: boolean;
  title?: string;
}): ReactNode {
  const variant = props.variant ?? "default";
  const style: CSSProperties = {
    font: "inherit",
    fontSize: 12,
    padding: "5px 10px",
    borderRadius: "var(--radius-sm)",
    border: variant === "ghost" ? "1px solid transparent" : "1px solid var(--border)",
    background: variant === "primary" ? "var(--accent)" : variant === "ghost" ? "transparent" : "var(--bg-elevated)",
    color: variant === "primary" ? "#fff" : "var(--text)",
    cursor: props.disabled ? "default" : "pointer",
    opacity: props.disabled ? 0.5 : 1,
  };
  return (
    <button style={style} onClick={props.onClick} disabled={props.disabled} title={props.title}>
      {props.children}
    </button>
  );
}

export function Toolbar(props: { children: ReactNode }): ReactNode {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--space-2)",
        padding: "var(--space-2) var(--space-3)",
        borderBottom: "1px solid var(--border-subtle)",
        background: "var(--bg-panel)",
        minHeight: 36,
      }}
    >
      {props.children}
    </div>
  );
}

export function EmptyState(props: { title: string; hint?: string }): ReactNode {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        height: "100%",
        color: "var(--text-faint)",
        gap: 6,
        padding: 24,
        textAlign: "center",
      }}
    >
      <div style={{ fontSize: 13, color: "var(--text-muted)" }}>{props.title}</div>
      {props.hint && <div style={{ fontSize: 12 }}>{props.hint}</div>}
    </div>
  );
}

export function Spinner(): ReactNode {
  return (
    <span
      style={{
        display: "inline-block",
        width: 12,
        height: 12,
        border: "2px solid var(--border)",
        borderTopColor: "var(--accent)",
        borderRadius: "50%",
        animation: "cmdr-spin 0.7s linear infinite",
      }}
    />
  );
}

// ── Premium control kit (class-based, styled by controls.css) ───────────────────────────────────────

export function IconButton(props: {
  children: ReactNode;
  onClick?: () => void;
  on?: boolean;
  disabled?: boolean;
  title?: string;
}): ReactNode {
  return (
    <button
      className={`mln-icon-btn${props.on ? " is-on" : ""}`}
      onClick={props.onClick}
      disabled={props.disabled}
      title={props.title}
      aria-pressed={props.on}
    >
      {props.children}
    </button>
  );
}

export function TextButton(props: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "default" | "primary" | "ghost";
  disabled?: boolean;
  title?: string;
}): ReactNode {
  const v = props.variant ?? "default";
  return (
    <button
      className={`mln-btn${v === "primary" ? " mln-btn--primary" : v === "ghost" ? " mln-btn--ghost" : ""}`}
      onClick={props.onClick}
      disabled={props.disabled}
      title={props.title}
    >
      {props.children}
    </button>
  );
}

export function Slider(props: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
}): ReactNode {
  const pct = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <input
      type="range"
      className="mln-slider"
      style={{ ["--mln-fill" as string]: `${pct}%` }}
      min={props.min}
      max={props.max}
      step={props.step ?? 1}
      value={props.value}
      onChange={(e) => props.onChange(Number(e.target.value))}
    />
  );
}

export function TextInput(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  onEnter?: () => void;
}): ReactNode {
  return (
    <input
      className="mln-input"
      value={props.value}
      placeholder={props.placeholder}
      onChange={(e) => props.onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") props.onEnter?.();
      }}
    />
  );
}

export function Swatch(props: { color: string; on?: boolean; onClick?: () => void }): ReactNode {
  return (
    <button
      className={`mln-swatch${props.on ? " is-on" : ""}`}
      style={{ background: props.color }}
      onClick={props.onClick}
      title={props.color}
    />
  );
}

export function Segmented<T extends string>(props: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}): ReactNode {
  return (
    <div className="mln-segmented">
      {props.options.map((o) => (
        <button
          key={o.value}
          className={props.value === o.value ? "is-on" : ""}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function PanelSection(props: { label?: string; children: ReactNode }): ReactNode {
  return (
    <div style={{ marginBottom: 18 }}>
      {props.label && (
        <div className="mln-label" style={{ marginBottom: 9 }}>
          {props.label}
        </div>
      )}
      {props.children}
    </div>
  );
}

// ── Consistent line-icon set (shared across web apps) ───────────────────────────────────────────────
const ICONS: Record<string, ReactNode> = {
  cursor: <path d="M5 3l14 7-6 2-2 6-6-15z" />,
  crop: <path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14" />,
  pen: <path d="M3 21l3-1 11-11-2-2L4 18l-1 3zM15 6l3 3" />,
  arrow: <path d="M5 19L19 5M19 5h-8M19 5v8" />,
  rect: <rect x="3.5" y="3.5" width="17" height="17" rx="3" />,
  highlight: (
    <>
      <path d="M9 11l-6 6v3h9l3-3" />
      <path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4l8 8z" />
    </>
  ),
  undo: <path d="M9 7L4 12l5 5M4 12h11a5 5 0 0 1 0 10h-1" />,
  redo: <path d="M15 7l5 5-5 5M20 12H9a5 5 0 0 0 0 10h1" />,
  copy: <path d="M9 9h10v10H9zM5 15V5h10" />,
  download: <path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  viewport: <rect x="3" y="5" width="18" height="14" rx="2" />,
  fullpage: <path d="M6 3h12v18H6zM9 7h6M9 11h6M9 15h4" />,
  region: <path d="M3 8V3h5M21 8V3h-5M3 16v5h5M21 16v5h-5" />,
  element: <path d="M4 4h7v7H4zM13 13h7v7h-7zM13 4h7v3M20 4l-7 7" />,
  record: <circle cx="12" cy="12" r="6" />,
  stop: <rect x="7" y="7" width="10" height="10" rx="2" />,
  play: <path d="M7 5l11 7-11 7z" />,
  text: <path d="M5 5h14M12 5v14M9 19h6" />,
};

export function Icon(props: { name: keyof typeof ICONS | string; size?: number; filled?: boolean }): ReactNode {
  const body = ICONS[props.name as string] ?? ICONS.cursor;
  const s = props.size ?? 17;
  return (
    <svg
      width={s}
      height={s}
      viewBox="0 0 24 24"
      fill={props.filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {body}
    </svg>
  );
}
