/**
 * The active remote Space's connection beside its name in the sidebar header (SidebarView.swift RemoteStatusPill,
 * ConnectionTipCard, LatencyChip: 3885-4165). Connected, it is just a green dot that opens to the server's name on hover;
 * while connecting, reconnecting or offline it says so ("Setting up Melon Server…", "Offline · retry in 5s"). Click or
 * right-click for Reconnect / Disconnect; resting on it shows the connection card (route, address, round trip, what Melon
 * is doing about it).
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { MenuEntry } from "./menu.js";
import { Line, type LineName } from "./settingsKit.js";
import { bareHost, connectionLabel, stateColor, type ActiveRoute, type SpaceConnection } from "./remoteStatus.js";
import "./remote-pill.css";
import { t as tr } from "@melon/i18n";

/** The tip's id for the shell's overlay (App puts the UI over the page under it while it shows). */
export const CONNECTION_TIP = "conn-tip";

export function RemotePill(props: {
  connection?: SpaceConnection | null;
  popMenu(at: { clientX: number; clientY: number }, entries: MenuEntry[]): void;
  connect(): void;
  disconnect(): void;
}) {
  const c = props.connection;
  const state = c?.state;
  const busy = state === "connecting" || state === "reconnecting";
  const [now, setNow] = useState(Date.now());
  const [tip, setTip] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  const timer = useRef(0);
  // The countdown ticks while offline (the label and the card both show it).
  useEffect(() => {
    if (state !== "offline" && !(tip && c?.retryAt)) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [state, tip, c?.retryAt]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const host = bareHost(c?.host);
  const text = state === "connected" && host ? host : connectionLabel(c, now);
  const menu = (e: { clientX: number; clientY: number }) => {
    setTip(false);
    const first = state === "connected" ? tr("Reconnect Now") : c?.failure === "not-shared" ? tr("Check Again") : c?.stopped ? tr("Try Again") : busy ? tr("Retry Now") : tr("Connect");
    const entries: MenuEntry[] = [{ label: first, run: props.connect }];
    if (state !== "disconnected") entries.push({ label: busy ? tr("Stop Connecting") : tr("Disconnect"), run: props.disconnect });
    if (c?.detail && state !== "connected") entries.push(null, { label: c.detail, disabled: true });
    props.popMenu(e, entries);
  };
  const label =
    state === "connected"
      ? `${tr("Connected to {host}", { host: host || tr("the server") })}${c?.route ? `, ${routeName(c.route)}` : ""}`
      : connectionLabel(c, now);
  return (
    <>
      <button
        ref={pill}
        className={`remote ${state ?? "none"}${state === "connected" ? " quiet" : ""}`}
        aria-label={tr("Connection: {label}", { label })}
        onClick={(e) => {
          e.stopPropagation();
          menu(e);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          menu(e);
        }}
        onMouseEnter={() => {
          clearTimeout(timer.current);
          setLeaving(false);
          timer.current = window.setTimeout(() => setTip(true), tip ? 0 : 450);
        }}
        onMouseLeave={() => {
          clearTimeout(timer.current);
          // Out in 0.12 s (HoverTip.hide), then gone.
          setLeaving(true);
          timer.current = window.setTimeout(() => {
            setTip(false);
            setLeaving(false);
          }, 120);
        }}
      >
        {busy ? <span className="spinner" /> : <i className="remote-dot" />}
        <span className="remote-label">
          <span>{text}</span>
        </span>
      </button>
      {tip && pill.current && createPortal(<ConnectionTip conn={c} anchor={pill.current} now={now} leaving={leaving} />, document.body)}
    </>
  );
}

/** What a Space's connection is, on hover (ConnectionTipCard): the server, its state, how it's reached and what Melon is doing. */
export function ConnectionTip({ conn, anchor, now, leaving }: { conn?: SpaceConnection | null; anchor: HTMLElement; now: number; leaving?: boolean }) {
  const card = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; maxWidth: number } | null>(null);
  // The card stays inside the sidebar the pill is in: the UI draws it itself, with no overlay over the pages. (An overlay
  // that lets the pointer through takes the pointer from the pill too, so moving on it closed the card and the label.)
  useLayoutEffect(() => {
    const a = anchor.getBoundingClientRect();
    const bounds = anchor.closest(".sidebar")?.getBoundingClientRect();
    const lo = (bounds?.left ?? 0) + 6;
    const hi = bounds?.right ?? window.innerWidth;
    const room = Math.max(160, hi - lo - 6);
    const w = Math.min(card.current?.offsetWidth ?? 240, room);
    setAt({ left: Math.min(Math.max(lo, a.left + a.width / 2 - w / 2), hi - w - 6), top: a.bottom + 6, maxWidth: room });
  }, [anchor, conn]);
  const color = stateColor(conn?.state) ?? "var(--m-color-text-muted)";
  const stateText = !conn
    ? tr("Checking…")
    : conn.state === "connected"
      ? tr("Connected")
      : conn.state === "connecting"
        ? tr("Connecting…")
        : conn.state === "reconnecting"
          ? tr("Reconnecting…")
          : conn.state === "offline"
            ? conn.failure === "not-shared"
              ? tr("Not shared")
              : conn.stopped
              ? "Couldn't connect"
              : tr("Offline")
            : tr("Disconnected");
  const env = conn?.via === "environment";
  const host = bareHost(conn?.host) || tr("Server");
  const detail = conn?.detail?.trim();
  const retry =
    conn?.retryAt != null
      ? (() => {
          const s = Math.ceil((conn.retryAt - now) / 1000);
          return s > 0 ? tr("Trying again in {s}s, by itself", { s }) : tr("Trying again, by itself");
        })()
      : tr("Melon keeps trying by itself");
  return (
    <div id={CONNECTION_TIP} ref={card} className={leaving ? "conn-tip leaving" : "conn-tip"} role="tooltip" style={at ?? { visibility: "hidden" }}>
      <div className="ct-head">
        <span className="ct-icon" style={{ color, background: `color-mix(in srgb, ${color} 16%, transparent)` }}>
          <Line name={env ? "server.rack" : "terminal"} size={13} weight="semibold" />
        </span>
        <span className="ct-titles">
          <strong>{host}</strong>
          <span>
            <i style={{ background: color, boxShadow: `0 0 2.5px color-mix(in srgb, ${color} 70%, transparent)` }} />
            <b style={{ color }}>{stateText}</b>
            <em>· {env ? tr("Melon Server") : tr("SSH host")}</em>
          </span>
        </span>
      </div>
      {conn &&
        (conn.state === "connected" ? (
          conn.route ? (
            <RouteBlock r={conn.route} host={conn.host} />
          ) : !env ? (
            <Row glyph="terminal" text={tr("Each command runs over SSH")} />
          ) : null
        ) : (
          <>
            {detail && <p className="ct-detail">{detail}</p>}
            {conn.failure === "not-shared" ? null : conn.stopped ? (
              <Row glyph="exclamationmark.triangle" text={tr("Melon stopped retrying. Fix the problem, then choose Connect.")} />
            ) : conn.state === "reconnecting" || conn.state === "offline" || conn.state === "connecting" ? (
              <Row glyph="arrow.triangle.2.circlepath" text={retry} />
            ) : null}
          </>
        ))}
      <hr />
      <div className="ct-foot">
        {conn?.state === "connected" && (
          <>
            <Line name="lock.fill" size={9} weight="semibold" />
            <span>{tr("End-to-end encrypted")}</span>
          </>
        )}
        <span className="ct-grow" />
        <span>{tr("Click for options")}</span>
      </div>
    </div>
  );
}

function RouteBlock({ r, host }: { r: ActiveRoute; host?: string }) {
  return (
    <div className="ct-route">
      <div className="ct-route-main">
        <span className="ct-route-glyph">
          <Line name={routeGlyph(r)} size={11} weight="semibold" />
        </span>
        <span className="ct-route-text">
          <strong>{routeName(r)}</strong>
          <small>{routeHow(r)}</small>
        </span>
        {r.latencyMs != null && <LatencyChip ms={r.latencyMs} />}
      </div>
      {r.host && r.kind !== "tunnel" && r.host !== host && (
        <div className="ct-route-addr">
          <span className="ct-route-glyph faint">#</span>
          <code>{r.host}</code>
        </div>
      )}
    </div>
  );
}

/** A connection's round trip, coloured by how it feels: quick, fine, slow. */
function LatencyChip({ ms }: { ms: number }) {
  const c = ms < 40 ? "var(--m-color-connection-connected)" : ms < 150 ? "var(--m-color-connection-busy)" : "var(--m-color-connection-offline)";
  return (
    <span className="ct-latency" style={{ color: c, background: `color-mix(in srgb, ${c} 14%, transparent)` }}>
      <Line name="bolt.fill" size={8} weight="bold" />
      {ms} ms
    </span>
  );
}

const Row = ({ glyph, text }: { glyph: LineName; text: string }) => (
  <div className="ct-row">
    <span className="ct-route-glyph">
      <Line name={glyph} size={10} weight="semibold" />
    </span>
    <span>{text}</span>
  </div>
);

function routeGlyph(r: ActiveRoute): LineName {
  switch (r.kind) {
    case "tunnel":
      return "cloud";
    case "ssh":
      return "terminal";
    case "local":
      return "laptopcomputer";
    default:
      return r.via === "tailnet" ? "point.3.connected.trianglepath.dotted" : r.via === "ipv6" ? "globe" : r.via === "mapped" ? "arrow.left.arrow.right" : "wifi";
  }
}
function routeName(r: ActiveRoute): string {
  switch (r.kind) {
    case "tunnel":
      return tr("Cloudflare tunnel");
    case "ssh":
      return "SSH";
    case "local":
      return tr("This computer");
    default:
      return r.via === "tailnet" ? "Tailscale" : r.via === "ipv6" ? "IPv6" : r.via === "mapped" ? tr("Router port mapping") : tr("Local network");
  }
}
function routeHow(r: ActiveRoute): string {
  switch (r.kind) {
    case "tunnel":
      return tr("Through Cloudflare");
    case "ssh":
      return tr("Through an SSH connection");
    case "local":
      return tr("On this PC");
    default:
      return r.source === "bonjour" ? tr("Direct · found nearby") : tr("Direct connection");
  }
}

/**
 * A remote Space's connection trouble in the agent badge's place and style (ConnectionBadgeView): amber while it
 * reconnects, red when it's offline, the network glyph on it, a white ring and a soft shadow.
 */
export function ConnectionBadgeView({ state, size = 10, style }: { state: "reconnecting" | "offline"; size?: number; style?: CSSProperties }) {
  const offline = state === "offline";
  return (
    <span
      className="agent-badge ringed conn-badge"
      style={{ width: size, height: size, background: offline ? "#FF453A" : "#FF9F0A", color: offline ? "#fff" : "rgb(0 0 0 / 85%)", ...style }}
      title={offline ? tr("Its computer is offline: Melon keeps trying") : tr("Reconnecting to its computer")}
      aria-hidden="true"
    >
      <Line name="network" size={size * 0.6} weight="bold" />
    </span>
  );
}
