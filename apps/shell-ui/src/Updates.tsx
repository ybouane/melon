import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";

export interface UpdateStatus {
  phase: "unavailable" | "idle" | "checking" | "downloading" | "verifying" | "ready" | "error";
  current: string;
  channel: string;
  release?: { version: string; notes?: string };
  progress?: number;
  checkedAt?: number;
  error?: string;
  /** A downloaded release that could not be installed, and why. */
  failure?: string;
  reason?: string;
  /** Linux package installs: how to update (the package manager owns the files). */
  managed?: string;
  autoDownload: boolean;
}

/** Melon's own update, as the Core reports it; checked when asked and every few minutes. */
export function useUpdate(host: Host) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const refresh = useCallback(
    () => callCore<UpdateStatus>(host, "appupdate.status" as never, {}, 4000).then(setStatus, () => {}),
    [host],
  );
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(timer);
  }, [refresh]);
  const call = useCallback(
    async (method: string, params: object = {}) => {
      const next = await callCore<UpdateStatus>(host, method as never, params, 120_000).catch(() => null);
      if (next) setStatus(next);
      else void refresh();
    },
    [host, refresh],
  );
  return {
    status,
    check: () => call("appupdate.check"),
    download: () => call("appupdate.download"),
    setAuto: (on: boolean) => call("appupdate.autoDownload", { on }),
    /** Installs it when Melon quits; `restart` reopens Melon after. */
    apply: (restart: boolean) => call("appupdate.apply", { restart }),
  };
}

export type Update = ReturnType<typeof useUpdate>;

/** Settings ▸ About ▸ Updates. */
export function UpdatesSection({ update, quit }: { update: Update; quit(): void }) {
  const { status } = update;
  if (!status) return null;
  const line =
    status.phase === "unavailable"
      ? (status.reason ?? "Updates are off.")
      : status.phase === "checking"
        ? "Checking for updates…"
        : status.phase === "downloading"
          ? `Downloading Melon ${status.release?.version ?? ""}… ${Math.round((status.progress ?? 0) * 100)}%`
          : status.phase === "verifying"
            ? "Checking the download…"
            : status.phase === "ready"
              ? `Melon ${status.release?.version} is ready. It installs when Melon restarts.`
              : status.phase === "error"
                ? status.error
                : status.release
                  ? `Melon ${status.release.version} is available.`
                  : "Melon is up to date.";
  return (
    <>
      <h4>Updates</h4>
      <p className="note">
        {line}
        {status.failure && status.phase !== "unavailable" && (
          <>
            <br />
            {status.failure}
          </>
        )}
        <br />
        <small>Version {status.current || "unknown"}{status.channel === "dev" ? " · dev channel" : ""}</small>
      </p>
      {status.phase !== "unavailable" && (
        <div className="add-row">
          {status.phase === "ready" ? (
            <button
              onClick={() => {
                void update.apply(true).then(quit);
              }}
            >
              Restart to Update
            </button>
          ) : status.phase === "idle" && status.release ? (
            <button onClick={() => void update.download()}>Download Update</button>
          ) : (
            <button disabled={status.phase === "checking" || status.phase === "downloading" || status.phase === "verifying"} onClick={() => void update.check()}>
              Check for Updates
            </button>
          )}
        </div>
      )}
      {status.phase !== "unavailable" && (
        <label className="check">
          <input type="checkbox" checked={status.autoDownload} onChange={(e) => void update.setAuto(e.target.checked)} />
          Download updates automatically
        </label>
      )}
    </>
  );
}
