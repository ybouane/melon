/**
 * Anonymous usage statistics and automatic crash reports, as on macOS (Cloud/Telemetry.swift, Diagnostics.autoSend):
 * both off unless the person turns them on (the guide's "Help make Melon better" step or Settings ▸ Privacy), and only
 * in a build configured for Melon Cloud. The Core keeps the choices and sends the events (`cloud.telemetry.*`); this is
 * the shell's side: the switches, and `track` for the features the counts are about. An event carries enumerated values
 * or counts only — never an address, a title, a search, a file name or anything typed.
 */
import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";

export interface TelemetryState {
  /** An official build: statistics and reports can go somewhere. */
  available: boolean;
  /** Share anonymous usage statistics. */
  enabled: boolean;
  /** Send crash and error reports automatically. */
  autoSend: boolean;
}

let shared: Host | null = null;

/** The host `track` goes through; the first window that has one sets it, and asks for the launch event once. */
export function useTelemetryHost(host: Host | undefined, primary: boolean) {
  useEffect(() => {
    if (!host) return;
    shared ??= host;
    // Once per run (the Core counts it once whatever the windows ask).
    if (primary) callCore(host, "cloud.telemetry.launch", { locale: navigator.language }, 30_000).catch(() => undefined);
  }, [host, primary]);
}

/** Count one event (nothing unless statistics are on). */
export function track(name: string, params?: Record<string, string | number | boolean>) {
  if (shared) callCore(shared, "cloud.telemetry.track", { name, ...(params ? { params } : {}) }, 30_000).catch(() => undefined);
}

/** The two switches, read from the Core; null until it answers. */
export function useTelemetry(host: Host) {
  const [state, setState] = useState<TelemetryState | null>(null);
  useEffect(() => {
    let alive = true;
    callCore<TelemetryState>(host, "cloud.telemetry.state")
      .then((s) => alive && setState(s))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [host]);
  const set = useCallback(
    (patch: Partial<Pick<TelemetryState, "enabled" | "autoSend">>) => {
      setState((s) => (s ? { ...s, ...patch } : s));
      callCore<TelemetryState>(host, "cloud.telemetry.set", patch)
        .then(setState)
        .catch(() => undefined);
    },
    [host],
  );
  return { state, set };
}

/** Whether a crash should be sent without asking (Settings ▸ Privacy ▸ Send crash and error reports automatically). */
export const autoSendCrashes = (host: Host) =>
  callCore<TelemetryState>(host, "cloud.telemetry.state")
    .then((s) => s.available && s.autoSend)
    .catch(() => false);
