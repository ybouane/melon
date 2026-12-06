import type { DownloadState } from "@melon/bridge";
import { forwardRef } from "react";
import { Icon } from "./icons.js";

const size = (bytes: number) =>
  bytes < 0 ? "" : bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;

interface Props {
  items: readonly DownloadState[];
  act(id: string, action: "cancel" | "pause" | "resume" | "open" | "show" | "remove"): void;
}

/** The downloads list, as on macOS: what is coming, what came, and what to do with it. */
export const Downloads = forwardRef<HTMLDivElement, Props>(function Downloads({ items, act }, ref) {
  return (
    <div ref={ref} className="downloads" role="dialog" aria-label="Downloads">
      <h3>Downloads</h3>
      {items.length === 0 && <p className="empty">Nothing downloaded yet</p>}
      <ul>
        {items.slice(0, 8).map((d) => {
          const live = d.state === "active" || d.state === "paused";
          return (
            <li key={d.id}>
              <Icon name="arrow.down" size={18} />
              <div className="what">
                <strong title={d.path}>{d.name || "Download"}</strong>
                <small>
                  {live
                    ? `${size(d.received)}${d.total > 0 ? ` of ${size(d.total)}` : ""}${d.state === "paused" ? " · paused" : ""}`
                    : d.state === "done"
                      ? size(d.total >= 0 ? d.total : d.received)
                      : d.state === "cancelled"
                        ? "Cancelled"
                        : "Failed"}
                </small>
                {live && d.total > 0 && (
                  <div className="bar">
                    <div style={{ width: `${Math.min(100, (d.received / d.total) * 100)}%` }} />
                  </div>
                )}
              </div>
              {live ? (
                <>
                  <button onClick={() => act(d.id, d.state === "paused" ? "resume" : "pause")}>
                    {d.state === "paused" ? "Resume" : "Pause"}
                  </button>
                  <button onClick={() => act(d.id, "cancel")}>Cancel</button>
                </>
              ) : d.state === "done" ? (
                <>
                  <button onClick={() => act(d.id, "open")}>Open</button>
                  <button onClick={() => act(d.id, "show")}>Show</button>
                </>
              ) : (
                <button onClick={() => act(d.id, "remove")}>Clear</button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
});
