import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";
import { t } from "@melon/i18n";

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
      ? (status.reason ?? t("Updates are off."))
      : status.phase === "checking"
        ? t("Checking for updates…")
        : status.phase === "downloading"
          ? t("Downloading Melon {value}… {value2}%", { value: status.release?.version ?? "", value2: Math.round((status.progress ?? 0) * 100) })
          : status.phase === "verifying"
            ? t("Checking the download…")
            : status.phase === "ready"
              ? t("Melon {version} is ready. It installs when Melon restarts.", { version: status.release?.version ?? "" })
              : status.phase === "error"
                ? status.error
                : status.release
                  ? t("Melon {version} is available.", { version: status.release.version })
                  : t("Melon is up to date.");
  return (
    <>
      <h4>{t("Updates")}</h4>
      <p className="note">
        {line}
        {status.failure && status.phase !== "unavailable" && (
          <>
            <br />
            {status.failure}
          </>
        )}
        <br />
        <small>{t("Version")}{" "}{status.current || t("unknown")}{status.channel === "dev" ? t(" · dev channel") : ""}</small>
      </p>
      {status.phase !== "unavailable" && (
        <div className="add-row">
          {status.phase === "ready" ? (
            <button
              onClick={() => {
                void update.apply(true).then(quit);
              }}
            >{t("Restart to Update")}</button>
          ) : status.phase === "idle" && status.release ? (
            <button onClick={() => void update.download()}>{t("Download Update")}</button>
          ) : (
            <button disabled={status.phase === "checking" || status.phase === "downloading" || status.phase === "verifying"} onClick={() => void update.check()}>{t("Check for Updates")}</button>
          )}
        </div>
      )}
      {status.phase !== "unavailable" && (
        <label className="check">
          <input type="checkbox" checked={status.autoDownload} onChange={(e) => void update.setAuto(e.target.checked)} />{t("Download updates automatically")}</label>
      )}
    </>
  );
}
