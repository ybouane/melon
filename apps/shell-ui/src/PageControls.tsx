import type { PageState } from "@melon/bridge";
import { forwardRef } from "react";
import { Icon, type IconName } from "./icons.js";

type Choice = "ask" | "allow" | "block";
const PERMISSIONS: { kind: string; name: string; icon: IconName }[] = [
  { kind: "camera", name: "Camera", icon: "camera" },
  { kind: "microphone", name: "Microphone", icon: "mic" },
  { kind: "location", name: "Location", icon: "location" },
  { kind: "notifications", name: "Notifications", icon: "bell" },
  { kind: "clipboard", name: "Clipboard", icon: "clipboard" },
];

interface Props {
  page: Partial<PageState>;
  extensions: readonly { id: string; name: string; icon: string }[];
  runExtension(id: string, at: DOMRect): void;
  openExtensions(): void;
  zoom(action: "in" | "out" | "reset"): void;
  viewSource(): void;
  print(): void;
  copyLink(): void;
  devtools(): void;
  permission(kind: string, value: Choice): void;
}

/** The page controls, as on macOS: quick actions, extensions, zoom and what the site may do. */
export const PageControls = forwardRef<HTMLDivElement, Props>(function PageControls(props, ref) {
  const { page } = props;
  const web = !!page.url && /^https?:/.test(page.url);
  return (
    <div ref={ref} className="controls-pop" role="dialog" aria-label="Page controls">
      <div className="quick">
        <button aria-label="Copy link" title="Copy link" onClick={props.copyLink}>
          <Icon name="share" size={18} />
        </button>
        <button aria-label="Developer tools" title="Developer tools (F12)" onClick={props.devtools}>
          <Icon name="chevron.code" size={18} />
        </button>
      </div>
      <h6>Extensions</h6>
      <div className="line">
        {props.extensions.length === 0 ? (
          <span className="soft">
            <Icon name="puzzle" size={16} /> No extensions
          </span>
        ) : (
          <span className="ext">
            {props.extensions.map((x) => (
              <button key={x.id} title={x.name} onClick={(e) => props.runExtension(x.id, e.currentTarget.getBoundingClientRect())}>
                {x.icon ? <img src={x.icon} alt="" /> : <Icon name="puzzle" size={16} />}
              </button>
            ))}
          </span>
        )}
        <button aria-label="Manage extensions" onClick={props.openExtensions}>
          <Icon name="plus" size={16} />
        </button>
      </div>
      <hr />
      <h6>Page</h6>
      <div className="line">
        <span>
          <em className="aa">AA</em> Zoom
        </span>
        <span className="zoom">
          <button aria-label="Zoom out" onClick={() => props.zoom("out")}>
            <Icon name="minus" size={14} />
          </button>
          <button className="pct" aria-label="Reset zoom" onClick={() => props.zoom("reset")}>
            {page.zoom ?? 100}%
          </button>
          <button aria-label="Zoom in" onClick={() => props.zoom("in")}>
            <Icon name="plus" size={14} />
          </button>
        </span>
      </div>
      <button className="item" disabled={!web} onClick={props.viewSource}>
        <Icon name="chevron.code" size={16} /> View Source
      </button>
      <button className="item" disabled={!web} onClick={props.print}>
        <Icon name="printer" size={16} /> Print
      </button>
      {web && (
        <>
          <hr />
          <h6>Site permissions</h6>
          {PERMISSIONS.map((p) => (
            <div className="line" key={p.kind}>
              <span>
                <Icon name={p.icon} size={16} /> {p.name}
              </span>
              <select
                aria-label={p.name}
                value={page.permissions?.[p.kind] ?? "ask"}
                onChange={(e) => props.permission(p.kind, e.target.value as Choice)}
              >
                <option value="ask">Ask</option>
                <option value="allow">Allow</option>
                <option value="block">Block</option>
              </select>
            </div>
          ))}
          <hr />
          <div className="line secure">
            <span className={page.secure ? "" : "warn"}>
              <Icon name={page.secure ? "lock" : "warning"} size={15} /> {page.secure ? "Secure" : "Not Secure"}
            </span>
          </div>
        </>
      )}
    </div>
  );
});
