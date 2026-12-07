import type { DownloadState } from "@melon/bridge";
import { forwardRef, useEffect, useRef } from "react";
import { FileTile, bytes } from "./Downloads.js";

/** macOS's DownloadArrival: the file's icon arcs from the middle of the window into the Downloads button over 0.58 s
 * (growing, then shrinking and fading as it lands), then a card under the button shows that download for three
 * seconds, longer while the pointer is on it; a click on it opens the full list. Under Reduce Motion nothing flies. */
export const FLY_MS = 580;

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The flying file icon. Its wrapper is the overlay's (empty) rectangle at the button, so the shell is above the pages
 * while it flies. */
export const DownloadFly = forwardRef<HTMLDivElement, { item: DownloadState; to: DOMRect }>(function DownloadFly({ item, to }, ref) {
  const icon = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = icon.current;
    if (!el || reduced()) return;
    // An arc: up and over, like something tossed into the button (a quadratic curve through a lifted midpoint).
    const from = { x: innerWidth / 2, y: innerHeight / 2 };
    const end = { x: to.left + to.width / 2, y: to.top + to.height / 2 };
    const lift = Math.max(80, Math.abs(end.x - from.x) * 0.35);
    const ctrl = { x: (from.x + end.x) / 2, y: Math.min(from.y, end.y) - lift };
    const at = (t: number) => ({
      x: (1 - t) ** 2 * from.x + 2 * (1 - t) * t * ctrl.x + t ** 2 * end.x,
      y: (1 - t) ** 2 * from.y + 2 * (1 - t) * t * ctrl.y + t ** 2 * end.y,
    });
    // Scale 0.6 → 1.15 (at 30 %) → 0.38; opacity 0 → 1 (12 %) … 1 (82 %) → 0.
    const scale = (t: number) => (t < 0.3 ? 0.6 + (1.15 - 0.6) * (t / 0.3) : 1.15 + (0.38 - 1.15) * ((t - 0.3) / 0.7));
    const opacity = (t: number) => (t < 0.12 ? t / 0.12 : t > 0.82 ? (1 - t) / 0.18 : 1);
    const frames = Array.from({ length: 25 }, (_, i) => {
      const t = i / 24;
      const p = at(t);
      return { transform: `translate(${p.x - 22}px, ${p.y - 22}px) scale(${scale(t)})`, opacity: opacity(t) };
    });
    el.animate(frames, { duration: FLY_MS, easing: "cubic-bezier(0.45, 0, 0.55, 1)", fill: "forwards" });
  }, [to]);
  return (
    <>
      <div ref={ref} className="dl-fly-anchor" style={{ left: to.left + to.width / 2, top: to.top + to.height / 2 }} />
      <span ref={icon} className="dl-fly" aria-hidden="true">
        <FileTile name={item.name} state="done" progress={1} />
      </span>
    </>
  );
});

/** The card under the button for the download that just started: its icon, name, progress and status. */
export const DownloadToast = forwardRef<
  HTMLDivElement,
  { item: DownloadState; under: DOMRect; hover(inside: boolean): void; open(): void; leaving: boolean }
>(function DownloadToast({ item, under, hover, open, leaving }, ref) {
  const width = 280;
  // Centred under the button, kept 8 inside the window.
  const left = Math.min(Math.max(under.left + under.width / 2 - width / 2, 8), innerWidth - width - 8);
  const going = item.state === "active" || item.state === "paused";
  const status =
    item.state === "active"
      ? item.total > 0
        ? `${bytes(item.received)} of ${bytes(item.total)}`
        : bytes(item.received)
      : item.state === "paused"
        ? "Paused"
        : item.state === "failed"
          ? "Failed"
          : bytes(item.total >= 0 ? item.total : item.received);
  return (
    <div
      ref={ref}
      role="button"
      aria-label={`${item.name}, ${status}`}
      title="Shows all downloads"
      className={`dl-pop dl-toast panel-glass${leaving ? " leaving" : ""}`}
      style={{ left, top: under.bottom + 6 }}
      onPointerEnter={() => hover(true)}
      onPointerLeave={() => hover(false)}
      onClick={open}
    >
      <FileTile name={item.name} state="done" progress={1} />
      <div className="what">
        <strong>{item.name || "Download"}</strong>
        {going && item.total > 0 && (
          <div className="bar">
            <div style={{ width: `${Math.min(100, (item.received / item.total) * 100)}%` }} />
          </div>
        )}
        <small>{status}</small>
      </div>
    </div>
  );
});
