/**
 * The Downloads button in the sidebar's top strip, by the sidebar toggle (macOS: to the right of it, Windows / Linux: to its
 * left). It shows with the first download. While any run, the icon's own circle fills clockwise with their combined
 * progress; the icon pops and rings when one gets somewhere to be saved (not while the save dialog is still open), and
 * puffs out a faint copy of itself (0.2 s) when the last running one finishes.
 */
import { useEffect, useRef, useState } from "react";
import type { DownloadState } from "@melon/bridge";
import { t } from "@melon/i18n";

/** Bytes received over bytes expected for the running downloads; null when nothing is running or no size is known. */
export function combinedProgress(downloads: readonly DownloadState[]): number | null {
  const run = downloads.filter((d) => d.state === "active" || d.state === "paused");
  if (!run.length || run.some((d) => d.total <= 0)) return null;
  const total = run.reduce((n, d) => n + d.total, 0);
  const got = run.reduce((n, d) => n + Math.min(Math.max(d.received, 0), d.total), 0);
  return total > 0 ? got / total : null;
}

function Glyph(props: { progress: number | null; busy: boolean; moving?: boolean }) {
  const { progress, busy, moving } = props;
  return (
    <svg className="dl-glyph" width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle className="dl-track" cx={8} cy={8} r={6.7} />
      {busy && (
        <circle
          className={progress === null && moving ? "dl-fill dl-spin dl-live" : "dl-fill"}
          cx={8}
          cy={8}
          r={6.7}
          pathLength={100}
          strokeDasharray={progress === null ? "25 75" : `${Math.max(2, Math.min(100, progress * 100))} 100`}
        />
      )}
      <path className="dl-arrow" d="M8 4.3v7.2M5 8.6l3 3 3-3" />
    </svg>
  );
}

export function DownloadsToggle(props: { downloads: readonly DownloadState[]; show(): void; own?: boolean }) {
  const busy = props.downloads.some((d) => d.state === "active" || d.state === "paused");
  // What an unknown-size arc turns for: not a paused download, nor one held for Keep.
  const moving = props.downloads.some((d) => d.state === "active" && !d.dangerous);
  const [arrived, setArrived] = useState(0);
  const [puff, setPuff] = useState(0);
  // Downloads that already got their arrival: one starts once it has a path (the save dialog is answered).
  const seen = useRef(new Set<string>());
  const wasBusy = useRef(false);
  const finished = useRef(false);
  useEffect(() => {
    let fresh = false;
    for (const d of props.downloads) {
      if (!seen.current.has(d.id) && d.path && d.state !== "failed" && d.state !== "cancelled") {
        seen.current.add(d.id);
        fresh = true;
      }
    }
    if (fresh) setArrived((n) => n + 1);
  }, [props.downloads]);
  useEffect(() => {
    if (props.downloads.some((d) => d.state === "done")) finished.current = true;
    if (wasBusy.current && !busy && finished.current) {
      setPuff((n) => n + 1);
    }
    if (!busy) finished.current = false;
    wasBusy.current = busy;
  }, [busy, props.downloads]);
  if (!props.downloads.length) return null;
  const progress = busy ? combinedProgress(props.downloads) : null;
  return (
    <button
      key={arrived}
      aria-label={t("Downloads")}
      title={t("Downloads")}
      className={`toggle downloads-button${props.own ? " own" : ""}${busy ? " busy" : ""}${arrived ? " arrived" : ""}`}
      onClick={props.show}
    >
      <Glyph progress={progress} busy={busy} moving={moving} />
      <span className="ring" />
      {puff > 0 && (
        <span key={puff} className="dl-puff" aria-hidden="true">
          <Glyph progress={null} busy={false} />
        </span>
      )}
    </button>
  );
}
