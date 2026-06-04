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
    background:
      variant === "primary" ? "var(--accent)" : variant === "ghost" ? "transparent" : "var(--bg-elevated)",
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
