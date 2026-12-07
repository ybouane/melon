import type { PageState } from "@melon/bridge";
import { forwardRef, useState } from "react";
import { Icon, type IconName } from "./icons.js";

type Choice = "ask" | "allow" | "block";
const PERMISSIONS: { kind: string; name: string; icon: IconName }[] = [
  { kind: "camera", name: "Camera", icon: "video" },
  { kind: "microphone", name: "Microphone", icon: "mic" },
  { kind: "location", name: "Location", icon: "location" },
  { kind: "notifications", name: "Notifications", icon: "bell" },
  { kind: "clipboard", name: "Clipboard", icon: "doc.on.clipboard" },
];

interface Props {
  page: Partial<PageState>;
  extensions: readonly { id: string; name: string; icon: string }[];
  runExtension(id: string, at: DOMRect): void;
  openExtensions(): void;
  zoom(action: "in" | "out" | "reset"): void;
  viewSource(): void;
  print(): void;
  share(): void;
  screenshot(): void;
  devtools(): void;
  permission(kind: string, value: Choice): void;
  /** The ⋯ menu: extensions and history. */
  more(at: DOMRect): void;
}

/** The page controls, as macOS's BrowserControls: quick actions, extensions, the page, what the site may do. */
export const PageControls = forwardRef<HTMLDivElement, Props>(function PageControls(props, ref) {
  const { page } = props;
  const web = !!page.url && /^https?:/.test(page.url);
  const hasPage = !!page.url;
  const local = !!page.url && /^http:\/\/(localhost|127\.|\[::1\])/.test(page.url);
  const [showAll, setShowAll] = useState(false);
  // Permissions this site has an answer for show by themselves; the rest stay behind the disclosure.
  const decided = PERMISSIONS.filter((p) => (page.permissions?.[p.kind] ?? "ask") !== "ask");
  const shown = showAll ? PERMISSIONS : decided;
  return (
    <div ref={ref} className="controls-pop" role="dialog" aria-label="Page controls">
      <div className="quick">
        <button aria-label="Share" title="Copy link" disabled={!web} onClick={props.share}>
          <Icon name="square.and.arrow.up" size={18} />
        </button>
        <button aria-label="Screenshot" title="Screenshot" disabled={!hasPage} onClick={props.screenshot}>
          <Icon name="camera" size={18} />
        </button>
        <button aria-label="Record" title="Screen recording isn't available here" disabled>
          <Icon name="record.circle" size={18} />
        </button>
        <button aria-label="Developer Tools" title="Developer Tools (F12)" disabled={!hasPage} onClick={props.devtools}>
          <Icon name="chevron.left.forwardslash.chevron.right" size={18} />
        </button>
      </div>
      <h6>Extensions</h6>
      <div className="exts">
        {props.extensions.length === 0 ? (
          <span className="none">
            <Icon name="puzzlepiece.extension" size={14} /> No extensions
          </span>
        ) : (
          props.extensions.map((x) => (
            <button key={x.id} className="tile" title={x.name} onClick={(e) => props.runExtension(x.id, e.currentTarget.getBoundingClientRect())}>
              {x.icon ? <img src={x.icon} alt="" /> : <Icon name="puzzlepiece.extension.fill" size={18} />}
            </button>
          ))
        )}
        <button className="add" aria-label="Add extensions" title="Extensions" onClick={props.openExtensions}>
          <Icon name="plus" size={14} weight="medium" />
        </button>
      </div>
      <hr />
      <h6>Page</h6>
      <div className="row">
        <Icon name="textformat.size" size={15} />
        <span className="label">Zoom</span>
        <span className="zoom">
          <button aria-label="Zoom out" onClick={() => props.zoom("out")}>
            <Icon name="minus" size={12} weight="medium" />
          </button>
          <button className="pct" aria-label="Reset zoom" onClick={() => props.zoom("reset")}>
            {page.zoom ?? 100}%
          </button>
          <button aria-label="Zoom in" onClick={() => props.zoom("in")}>
            <Icon name="plus" size={12} weight="medium" />
          </button>
        </span>
      </div>
      <button className="row tap" disabled={!web} onClick={props.viewSource}>
        <Icon name="chevron.left.slash.chevron.right" size={15} />
        <span className="label">View Source</span>
      </button>
      <button className="row tap" disabled={!hasPage} onClick={props.print}>
        <Icon name="printer" size={15} />
        <span className="label">Print</span>
      </button>
      {web && (
        <>
          <hr />
          <button className="row tap" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
            <Icon name="hand.raised" size={15} />
            <span className="label">Site permissions</span>
            {!showAll && decided.length === 0 && <span className="faint">Default</span>}
            <span className={showAll ? "chev open" : "chev"}>
              <Icon name="chevron.right" size={10} weight="semibold" />
            </span>
          </button>
          {shown.map((p) => {
            const value = page.permissions?.[p.kind] ?? "ask";
            return (
              <div className="row perm" key={p.kind}>
                <Icon name={p.icon} size={15} />
                <span className="label">{p.name}</span>
                <select
                  className={`choice ${value}`}
                  aria-label={p.name}
                  value={value}
                  onChange={(e) => props.permission(p.kind, e.target.value as Choice)}
                >
                  <option value="allow">Allowed</option>
                  <option value="block">Blocked</option>
                  <option value="ask">Ask</option>
                </select>
              </div>
            );
          })}
        </>
      )}
      <hr />
      <div className="foot">
        <span className={page.secure ? "sec ok" : local ? "sec" : hasPage ? "sec warn" : "sec"}>
          <Icon name={page.secure ? "lock.fill" : local ? "house" : "exclamationmark.triangle.fill"} size={12} />
          {page.secure ? "Secure" : local ? "Local page" : hasPage ? "Not Secure" : "—"}
          {hasPage && (
            <span className="faint">
              <Icon name="info.circle" size={11} />
            </span>
          )}
        </span>
        <button className="more" aria-label="More" onClick={(e) => props.more(e.currentTarget.getBoundingClientRect())}>
          <Icon name="ellipsis.circle" size={16} />
        </button>
      </div>
    </div>
  );
});
