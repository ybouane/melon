/**
 * The agents' badges, as macOS's AgentBadges + AgentBadgeView (UI/AppModel.swift:488-614, UI/SidebarView.swift:1968-2070):
 * a run needs you (amber "!"), is working (a spinner), finished or failed while you were elsewhere (a green or red
 * dot, until its tab is seen). Space tiles merge their runs, a tab shows its own run (an agents tab's `?run=`), a split
 * row merges its panes, and the taskbar button carries the whole app's (DockBadge.swift). Fed by the Core's
 * `activity.snapshot` and its `agent.updated` / `activity.updated` events; the first window also posts the agents'
 * notifications (AppModel.swift:220-236) and the Core's `notify`.
 */
import type { CoreMethod, Host } from "@melon/bridge";
import { useEffect, useRef, useSyncExternalStore, type CSSProperties } from "react";
import { callCore } from "./core.js";
import { WINDOW_ROLE } from "./windowRole.js";
import "./agent-badges.css";
import { t as tr } from "@melon/i18n";

/** Ordered as the Mac's AgentBadge.Attention: the strongest wins when badges merge. */
export type Attention = 0 | 1 | 2 | 3;
export const NONE = 0;
export const DONE = 1;
export const FAILED = 2;
export const NEEDS_YOU = 3;

export interface AgentBadge {
  attention: Attention;
  running: boolean;
}

export const EMPTY: AgentBadge = { attention: NONE, running: false };
export const isEmpty = (b: AgentBadge) => b.attention === NONE && !b.running;
export const merge = (a: AgentBadge, b: AgentBadge): AgentBadge => ({
  attention: Math.max(a.attention, b.attention) as Attention,
  running: a.running || b.running,
});

/** What the badge says (AgentBadge.label), e.g. "an agent needs you, agent working". */
export function badgeLabel(b: AgentBadge) {
  const parts: string[] = [];
  if (b.attention === NEEDS_YOU) parts.push(tr("an agent needs you"));
  else if (b.attention === FAILED) parts.push(tr("an agent stopped with an error"));
  else if (b.attention === DONE) parts.push(tr("agent has updates"));
  if (b.running) parts.push("agent working");
  return parts.join(", ");
}

const capitalized = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// MARK: - The runs (one store per window, kept in step with the other windows; macOS's is the app's)

interface Run {
  state: string;
  spaceId?: string;
}
const BUSY = new Set(["thinking", "running", "waiting"]);
const runStates = new Map<string, Run>();
const unseen = new Map<string, Attention>();
/** The runs whose tabs are on screen in this window while it has the focus. */
let visible = new Set<string>();
/**
 * What the other windows show while they have the focus, from their messages: a run seen in any window is seen in all,
 * and one that finishes while another window shows it isn't marked (AgentBadges.visibleProviders, across windows).
 */
const others = new Map<string, Set<string>>();
const WINDOW_ID = crypto.randomUUID();
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("melon.agentBadges");
const shownAnywhere = (id: string) => visible.has(id) || [...others.values()].some((runs) => runs.has(id));
let version = 0;
const listeners = new Set<() => void>();
const changed = () => {
  version++;
  for (const l of listeners) l();
};

/** A run's state as the Core reports it (AgentBadges.note). */
export function note(id: string, state: string, spaceId?: string, news?: boolean, attended?: boolean) {
  const prev = runStates.get(id);
  // Read on another device (the Core says so): the dot goes here too.
  const cleared = news === false && unseen.delete(id);
  if (prev && prev.state === state && (spaceId === undefined || prev.spaceId === spaceId)) {
    if (cleared) changed();
    return;
  }
  runStates.set(id, { state, spaceId: spaceId ?? prev?.spaceId });
  if (prev?.state !== state) {
    if (BUSY.has(state)) unseen.delete(id);
    else if (prev && BUSY.has(prev.state) && (state === "done" || state === "error") && !shownAnywhere(id) && !attended && news !== false)
      unseen.set(id, state === "error" ? FAILED : DONE);
  }
  changed();
}

/** The runs on screen: seen (AgentBadges.markRunsSeen), and not marked unseen when they finish. */
export function setVisibleRuns(ids: readonly string[]) {
  visible = new Set(ids);
  channel?.postMessage({ from: WINDOW_ID, runs: [...ids] });
  markSeen(ids);
}

function markSeen(ids: Iterable<string>) {
  let cleared = false;
  for (const id of ids) cleared = unseen.delete(id) || cleared;
  if (cleared) changed();
}

if (channel) {
  channel.onmessage = (e: MessageEvent<{ from?: string; runs?: string[] }>) => {
    const { from, runs } = e.data ?? {};
    if (!from || !Array.isArray(runs)) return;
    if (runs.length) others.set(from, new Set(runs));
    else others.delete(from);
    markSeen(runs);
  };
  // A closing window shows nothing any more.
  addEventListener("pagehide", () => channel.postMessage({ from: WINDOW_ID, runs: [] }));
}

export function badgeForRun(id: string): AgentBadge {
  const run = runStates.get(id);
  if (!run) return EMPTY;
  if (run.state === "waiting") return { attention: NEEDS_YOU, running: false };
  if (run.state === "thinking" || run.state === "running") return { attention: NONE, running: true };
  return { attention: unseen.get(id) ?? NONE, running: false };
}

export function badgeForSpace(spaceId: string): AgentBadge {
  let b = EMPTY;
  for (const [id, run] of runStates) if (run.spaceId === spaceId) b = merge(b, badgeForRun(id));
  return b;
}

/** The whole app's badge, and how many runs ask for attention (AgentBadges.appBadge). */
export function appBadge(): { badge: AgentBadge; count: number } {
  let b = EMPTY;
  let count = 0;
  for (const id of runStates.keys()) {
    const one = badgeForRun(id);
    b = merge(b, one);
    if (one.attention !== NONE) count++;
  }
  return { badge: b, count };
}

/** An agents tab's run (BrowserModel.agentRunId): `melon://agents/?run=<id>`. */
export function runOf(url: string): string | undefined {
  if (!url.startsWith("melon://agents/")) return undefined;
  try {
    return new URL(url).searchParams.get("run") || undefined;
  } catch {
    return undefined;
  }
}

/** Re-renders the caller whenever a badge may have changed. */
export function useAgentBadges() {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => version,
  );
}

// MARK: - The feed

interface RunWire {
  id: string;
  state?: string;
  spaceId?: string;
  title?: string;
  /** The Core's word on it: a device that has the session open clears the news for all; absent from an older Core. */
  unseen?: boolean;
  /** A device is working in it now: nobody else is pinged. */
  attended?: boolean;
}
interface Snapshot {
  agents?: RunWire[];
}

const ATTENTION_NAME = ["none", "done", "failed", "needsYou"] as const;

/**
 * Keeps the badges current in this window, and marks the runs on screen seen while the window has the focus
 * (MainWindowController.visibleAgentRuns). The first window also badges the taskbar button and posts notifications.
 */
export function useAgentFeed(host: Host, shownRuns: readonly string[]) {
  const primary = WINDOW_ROLE === "primary";
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lastState = new Map<string, string>();
    const apply = (snap: Snapshot) => {
      for (const a of snap.agents ?? []) {
        note(a.id, a.state ?? "running", a.spaceId, a.unseen, a.attended);
        if (!lastState.has(a.id)) lastState.set(a.id, a.state ?? "running");
      }
    };
    // The Core may still be starting: ask again until it answers.
    const refresh = (wait = 1000) => {
      clearTimeout(timer);
      callCore<Snapshot>(host, "activity.snapshot")
        .then((snap) => alive && apply(snap))
        .catch(() => {
          if (alive) timer = setTimeout(() => refresh(Math.min(wait * 2, 15_000)), wait);
        });
    };
    refresh();
    // The test harness's way to the Core (tooling/win/scenarios/agents.ps1).
    (globalThis as { __melonCore?: unknown }).__melonCore = (method: CoreMethod, params?: object) => callCore(host, method, params);
    const stop = host.listen((e) => {
      if (e.type !== "core.event") return;
      const p = (e.payload ?? {}) as Record<string, unknown>;
      switch (e.event) {
        case "activity.updated":
          apply((p.snapshot ?? {}) as Snapshot);
          break;
        case "agent.updated": {
          const run = p.run as RunWire | undefined;
          if (!run?.id) break;
          note(run.id, run.state ?? "running", run.spaceId, run.unseen, run.attended);
          const state = run.state ?? "running";
          if (lastState.get(run.id) === state) break;
          lastState.set(run.id, state);
          // Someone is working in it on a device: they have it in front of them, so no notification here.
          if (!primary || run.attended) break;
          if (state === "waiting" || state === "error") host.send({ type: "app.notify", title: tr("Agent needs you"), body: run.title ?? tr("Agent") });
          else if (state === "done") host.send({ type: "app.notify", title: tr("Agent finished"), body: run.title ?? tr("Agent") });
          break;
        }
        case "notify":
          if (primary && typeof p.title === "string") host.send({ type: "app.notify", title: p.title, body: typeof p.body === "string" ? p.body : "" });
          break;
        case "space.updated":
        case "space.removed":
          refresh();
          break;
      }
    });
    return () => {
      alive = false;
      clearTimeout(timer);
      stop();
    };
  }, [host, primary]);

  // Seen: what this window shows, while it has the focus (or one of its own popups does).
  const shownKey = shownRuns.join(" ");
  const shownRef = useRef(shownRuns);
  shownRef.current = shownRuns;
  useEffect(() => {
    const sync = () => setVisibleRuns(document.hasFocus() ? shownRef.current : []);
    sync();
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
    };
  }, [shownKey]);

  // The taskbar button (DockBadge.swift): redrawn 250 ms after the last change, only when it changes.
  const v = useAgentBadges();
  const sent = useRef("");
  useEffect(() => {
    if (!primary) return;
    const t = setTimeout(() => {
      const { badge, count } = appBadge();
      const showsCount = count > 1 && !badge.running && badge.attention !== NEEDS_YOU;
      const label = badgeLabel(badge);
      const msg = {
        type: "app.badge" as const,
        attention: ATTENTION_NAME[badge.attention],
        running: badge.running,
        ...(showsCount ? { count: Math.min(count, 99) } : {}),
        label: capitalized(label),
      };
      const key = JSON.stringify(msg);
      if (key === sent.current) return;
      sent.current = key;
      host.send(msg);
    }, 250);
    return () => clearTimeout(t);
  }, [host, primary, v]);
}

// MARK: - The view

const FILL = ["#FFFFFF", "#30D158", "#FF453A", "#FF9F0A"];
const INK = ["#000000", "rgb(0 0 0 / 85%)", "#FFFFFF", "rgb(0 0 0 / 85%)"];

/**
 * AgentBadgeView: a dot in the attention's colour on a 1.5 white ring, "!" when it needs you (or failed with nothing
 * running), a spinner while an agent works. Draws nothing when empty.
 */
export function AgentBadgeView({
  badge,
  size = 9,
  ringed = true,
  glyph = true,
  style,
  className,
}: {
  badge: AgentBadge;
  size?: number;
  ringed?: boolean;
  glyph?: boolean;
  style?: CSSProperties;
  className?: string;
}) {
  if (isEmpty(badge)) return null;
  const a = badge.attention;
  const label = badgeLabel(badge);
  const bang = glyph && (a === NEEDS_YOU || (a === FAILED && !badge.running));
  const spin = glyph && !bang && badge.running;
  const side = size * 0.58;
  const line = Math.max(1.1, size * 0.15);
  const r = (side - line) / 2;
  const around = 2 * Math.PI * r;
  return (
    <span
      className={`agent-badge${ringed ? " ringed" : ""}${a === NONE ? " plain" : ""}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size, background: FILL[a], color: INK[a], ...style }}
      title={capitalized(label)}
      aria-hidden="true"
    >
      {bang && <span className="agent-badge-bang" style={{ fontSize: size * 0.72 }}>!</span>}
      {spin && (
        <svg className="agent-badge-spin" width={side} height={side} viewBox={`0 0 ${side} ${side}`}>
          <circle
            cx={side / 2}
            cy={side / 2}
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth={line}
            strokeLinecap="round"
            strokeDasharray={`${around * 0.72} ${around}`}
          />
        </svg>
      )}
    </span>
  );
}

// The test harness's hook (tooling/win/scenarios/agents.ps1), as macOS's --melon-test-badges: badge states by hand.
(globalThis as { __melonBadges?: unknown }).__melonBadges = { note, setVisibleRuns, badgeForRun };
