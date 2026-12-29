/**
 * Every remote Space's connection, as macOS's AppModel.remoteConn: the Core pushes `remote.status { spaces }` whenever a
 * link changes (and every 30 s while one is connected, with its latency); `remote.spaceStatus` is asked at start and
 * now and then in case an event was missed. The sidebar's pill and hover card and the Space tiles' badge read it.
 */
import type { Host } from "@melon/bridge";
import { useSyncExternalStore } from "react";
import { callCore } from "./core.js";
import { t } from "@melon/i18n";

export interface ActiveRoute {
  kind?: string;
  via?: string;
  host?: string;
  latencyMs?: number;
  source?: string;
}
export interface SpaceConnection {
  spaceId: string;
  /** The name the person knows the server by: the SSH host, or the Melon Server's name. */
  host?: string;
  environmentId?: string;
  via?: "environment" | "ssh";
  state: "connected" | "connecting" | "reconnecting" | "offline" | "disconnected";
  since?: number;
  /** While connecting, the step under way; otherwise why the last attempt failed. */
  detail?: string;
  /** When Melon tries again by itself (ms since 1970). */
  retryAt?: number;
  /** Connected: how (route kind, network, address, round trip). */
  route?: ActiveRoute;
  /** Melon stopped retrying by itself. */
  stopped?: boolean;
  failure?: string;
}

let all = new Map<string, SpaceConnection>();
const listeners = new Set<() => void>();
const publish = (list: SpaceConnection[]) => {
  all = new Map(list.map((c) => [c.spaceId, c]));
  for (const l of listeners) l();
};

/** Follows the Core for this window (App calls it once). */
export function followRemoteStatus(host: Host): () => void {
  let alive = true;
  const ask = () =>
    void callCore<SpaceConnection[]>(host, "remote.spaceStatus", {}, 5000).then(
      (list) => alive && publish(list),
      () => {},
    );
  ask();
  const timer = setInterval(ask, 15_000);
  const stop = host.listen((e) => {
    if (e.type === "core.event" && e.event === "remote.status") publish(((e.payload as { spaces?: SpaceConnection[] })?.spaces ?? []) as SpaceConnection[]);
  });
  return () => {
    alive = false;
    clearInterval(timer);
    stop();
  };
}

/** Asks the Core again (after Connect / Disconnect). */
/** Connect, or take a Space offline: its plain SSH terminals end and its server link stops (AppModel.swift `disconnectSpace`). */
export async function setSpaceConnected(host: Host, spaceId: string, on: boolean): Promise<void> {
  if (!on) await callCore(host, "ssh.disconnect", { spaceId }).catch(() => undefined);
  await callCore(host, on ? "remote.connectSpace" : "remote.disconnectSpace", { spaceId }, 90_000).catch(() => undefined);
  await refreshRemoteStatus(host);
}
export const refreshRemoteStatus = (host: Host) =>
  void callCore<SpaceConnection[]>(host, "remote.spaceStatus", {}, 5000).then(publish, () => {});

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** A Space's connection (undefined: not known yet, or not a remote Space). */
export function useRemoteConn(spaceId: string | undefined): SpaceConnection | undefined {
  return useSyncExternalStore(subscribe, () => (spaceId ? all.get(spaceId) : undefined));
}

/** A remote Space whose connection is down or coming back (SpaceTile.connectionProblem): what its badge shows. */
export function connectionProblem(c: SpaceConnection | undefined): "reconnecting" | "offline" | undefined {
  return c && (c.state === "reconnecting" || c.state === "offline") ? c.state : undefined;
}

/** The colour of a state (RemoteStatusPill.color). */
export function stateColor(state: SpaceConnection["state"] | undefined): string | undefined {
  switch (state) {
    case "connected":
      return "var(--m-color-connection-connected)";
    case "connecting":
    case "reconnecting":
      return "var(--m-color-connection-busy)";
    case "offline":
      return "var(--m-color-connection-offline)";
    default:
      return undefined;
  }
}

/** The step a connection is on ("Setting up Melon Server…"), sent by the Core while it connects. */
function step(c: SpaceConnection): string | undefined {
  const d = c.detail?.trim();
  if (!d || d.length > 60) return undefined;
  return d.endsWith("…") ? d : `${d}…`;
}

/** The pill's words (RemoteStatusPill.label). */
export function connectionLabel(c: SpaceConnection | null | undefined, now = Date.now()): string {
  if (!c) return t("Checking…");
  switch (c.state) {
    case "connected":
      return bareHost(c.host) || t("Connected");
    case "connecting":
      return step(c) ?? t("Connecting…");
    case "reconnecting":
      return step(c) ?? t("Reconnecting…");
    case "disconnected":
      return t("Disconnected");
    default: {
      // Nothing failed: its computer hasn't made it available here.
      if (c.failure === "not-shared") return t("Not shared");
      if (c.stopped) return "Couldn't connect";
      const s = c.retryAt ? Math.ceil((c.retryAt - now) / 1000) : 0;
      return s > 0 ? t("Offline · retry in {s}s", { s }) : t("Offline");
    }
  }
}

/** The SSH config entry without `user@` and `ssh://`, or the server's name: never the address it resolves to (SSHHostNames.bare). */
export function bareHost(h: string | undefined): string {
  if (!h) return "";
  let s = h.startsWith("ssh://") ? h.slice(6) : h;
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  return s;
}

/** Every remote Space's connection (the Space tiles' badges). */
export function useRemoteConnections(): ReadonlyMap<string, SpaceConnection> {
  return useSyncExternalStore(subscribe, () => all);
}
