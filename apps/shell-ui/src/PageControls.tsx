import type { PageState } from "@melon/bridge";
import { forwardRef, useState, type MouseEvent } from "react";
import { Icon, type IconName } from "./icons.js";
import { phrase, describe, type PendingPermission } from "./permissions.js";
import { Toggle } from "./settingsKit.js";
import { usePinnedExtensions } from "./pinnedExtensions.js";
import { t } from "@melon/i18n";

type Choice = "ask" | "allow" | "block";
const PERMISSIONS: { kind: string; name: string; icon: IconName }[] = [
  { kind: "camera", name: t("Camera"), icon: "video" },
  { kind: "microphone", name: t("Microphone"), icon: "mic" },
  { kind: "location", name: t("Location"), icon: "location" },
  { kind: "notifications", name: t("Notifications"), icon: "bell" },
  { kind: "clipboard", name: t("Clipboard"), icon: "doc.on.clipboard" },
];

interface Props {
  /** `canCast` and `blockingAds` come from the engine when it reports them (macOS: canCast, ContentBlocker). */
  page: Partial<PageState & { canCast: boolean; blockingAds: boolean }>;
  /** Where it opens: under its button (App's anchorFor). */
  at?: { left: number; top: number };
  /** A permission the page asks for now, answered at the top (PermissionRequestBanner). */
  request?: PendingPermission;
  answer(allow: boolean, once?: boolean): void;
  extensions: readonly { id: string; name: string; icon: string; enabled?: boolean }[];
  runExtension(id: string, at: DOMRect): void;
  /** An extension's Pin / Enabled / Options / Remove menu (right-click on its tile, as macOS BrowserControls). */
  extensionMenu?(id: string, e: MouseEvent<HTMLElement>): void;
  openExtensions(): void;
  zoom(action: "in" | "out" | "reset"): void;
  viewSource(): void;
  print(): void;
  /** Chrome's cast picker for this tab; absent until the engine offers it. */
  cast?(): void;
  /** Turns ad and tracker blocking on or off for this site (and reloads it); absent until the engine offers it. */
  blockAds?(on: boolean): void;
  share(): void;
  screenshot(): void;
  /** Record the screen (the chooser), or stop the recording that runs (RecordMenu). */
  record?(): void;
  recording?: boolean;
  devtools(): void;
  permission(kind: string, value: Choice): void;
  /** A narrow pane folded its back / forward / reload into this popover (macOS `compact`). */
  nav?: { back(): void; forward(): void; reload(): void; canBack: boolean; canForward: boolean; loading: boolean };
  /** The ⋯ menu: extensions and history. */
  more(at: DOMRect): void;
  /** The extensions row's "+" tile: Open Web Store / Load Unpacked / Install from ID (BrowserControls.addTile). */
  addExtension(at: DOMRect): void;
}

/** The page controls, as macOS's BrowserControls: quick actions, extensions, the page, what the site may do. */
const host = (origin: string) => {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
};

/** Who is asking for a permission: an address that isn't https says so (the port shows in either case when unusual). */
const asker = (origin: string) => {
  try {
    const u = new URL(origin);
    return u.protocol === "https:" ? u.host : u.origin;
  } catch {
    return origin;
  }
};

export const PageControls = forwardRef<HTMLDivElement, Props>(function PageControls(props, ref) {
  const { page } = props;
  const web = !!page.url && /^https?:/.test(page.url);
  const hasPage = !!page.url;
  const local = !!page.url && /^http:\/\/(localhost|127\.|\[::1\])/.test(page.url);
  const [showAll, setShowAll] = useState(false);
  const pins = usePinnedExtensions();
  // Permissions this site has an answer for show by themselves; the rest stay behind the disclosure.
  const decided = PERMISSIONS.filter((p) => (page.permissions?.[p.kind] ?? "ask") !== "ask");
  const shown = showAll ? PERMISSIONS : decided;
  return (
    <div ref={ref} className="controls-pop panel-glass" role="dialog" aria-label={t("Controls and Extensions")} style={props.at}>
      {props.request && (
        <div className="ask" role="alert" aria-label={t("Permission request: {value} wants to {value2}", { value: asker(props.request.origin), value2: phrase(props.request.kinds) })}>
          <div className="what">
            <span>
              <Icon name={describe(props.request.kinds[0] ?? "").icon} size={15} weight="medium" />
            </span>
            <span>
              <b>{asker(props.request.origin)}</b>{" "}{t("wants to {value}", { value: phrase(props.request.kinds) })}</span>
          </div>
          <div className="answer">
            <button onClick={() => props.answer(false)}>{t("Block")}</button>
            {props.request.canAllowOnce && <button onClick={() => props.answer(true, true)}>{t("Allow once")}</button>}
            <button className="allow" onClick={() => props.answer(true)}>{t("Allow")}</button>
          </div>
        </div>
      )}
      {props.nav && (
        <div className="quick nav">
          <button aria-label={t("Back")} title={t("Back")} disabled={!props.nav.canBack} onClick={props.nav.back}>
            <Icon name="chevron.backward" size={13} weight="medium" />
          </button>
          <button aria-label={t("Forward")} title={t("Forward")} disabled={!props.nav.canForward} onClick={props.nav.forward}>
            <Icon name="chevron.forward" size={13} weight="medium" />
          </button>
          <button aria-label={props.nav.loading ? t("Stop Loading") : t("Reload")} title={props.nav.loading ? t("Stop Loading") : t("Reload")} onClick={props.nav.reload}>
            <Icon name={props.nav.loading ? "xmark" : "arrow.clockwise"} size={13} weight="medium" />
          </button>
        </div>
      )}
      <div className="quick">
        <button aria-label={t("Share")} title={t("Share")} disabled={!web} onClick={props.share}>
          <Icon name="square.and.arrow.up" size={14} />
        </button>
        <button aria-label={t("Screenshot")} title={t("Screenshot")} disabled={!hasPage} onClick={props.screenshot}>
          <Icon name="camera" size={14} />
        </button>
        {props.recording ? (
          <button className="stop-recording" aria-label={t("Stop Recording")} title={t("Stop Recording")} onClick={props.record}>
            <Icon name="stop.fill" size={13} />
          </button>
        ) : (
          <button aria-label={t("Record")} title={t("Record")} disabled={!props.record || !hasPage} onClick={props.record}>
            <Icon name="record.circle" size={14} />
          </button>
        )}
        <button aria-label={t("Developer Tools")} title={t("Developer Tools (F12)")} disabled={!hasPage} onClick={props.devtools}>
          <Icon name="chevron.left.forwardslash.chevron.right" size={14} />
        </button>
      </div>
      <button className="ext-head" title={t("Manage extensions — chrome://extensions")} onClick={props.openExtensions}>{t("Extensions")}<span className="manage">
          <Icon name="arrow.up.right" size={8} weight="semibold" />{" "}{t("Manage")}</span>
      </button>
      <div className={props.extensions.length === 0 ? "exts empty" : "exts"}>
        {props.extensions.length === 0 ? (
          <span className="none">
            <Icon name="puzzlepiece.extension" size={13} />{" "}{t("No extensions")}</span>
        ) : (
          props.extensions.map((x) => (
            <button key={x.id} className={x.enabled === false ? "tile off" : "tile"} title={x.name} aria-label={x.enabled === false ? t("{name}, disabled", { name: x.name }) : x.name}
              onClick={(e) => x.enabled !== false && props.runExtension(x.id, e.currentTarget.getBoundingClientRect())}
              onContextMenu={(e) => {
                e.preventDefault();
                props.extensionMenu?.(x.id, e);
              }}
            >
              {x.icon ? <img src={x.icon} alt="" /> : <Icon name="puzzlepiece.extension.fill" size={15} />}
              {pins.has(x.id) && (
                <span className="pin" aria-hidden>
                  <Icon name="pin.fill" size={7} />
                </span>
              )}
            </button>
          ))
        )}
        <button className="add" aria-label={t("Add extensions")} title={t("Add extensions")} onClick={(e) => props.addExtension(e.currentTarget.getBoundingClientRect())}>
          <Icon name="plus" size={14} weight="medium" />
        </button>
      </div>
      <hr />
      <h6>{t("Page")}</h6>
      <div className="row">
        <Icon name="textformat.size" size={13} />
        <span className="label">{t("Zoom")}</span>
        <span className="zoom">
          <button aria-label={t("Zoom out")} onClick={() => props.zoom("out")}>
            <Icon name="minus" size={11} weight="medium" />
          </button>
          <button className="pct" aria-label={t("Reset zoom")} onClick={() => props.zoom("reset")}>
            {page.zoom ?? 100}%
          </button>
          <button aria-label={t("Zoom in")} onClick={() => props.zoom("in")}>
            <Icon name="plus" size={11} weight="medium" />
          </button>
        </span>
      </div>
      <button className="row tap" disabled={!web} onClick={props.viewSource}>
        <Icon name="chevron.left.slash.chevron.right" size={13} />
        <span className="label">{t("View Source")}</span>
      </button>
      <button className="row tap" disabled={!hasPage} onClick={props.print}>
        <Icon name="printer" size={13} />
        <span className="label">{t("Print")}</span>
      </button>
      {/* Cast… shows only where casting is possible, as macOS's browser.canCast. */}
      {web && page.canCast !== false && (
        <button className="row tap" disabled={!props.cast} onClick={props.cast}>
          <Icon name="airplayvideo" size={13} />
          <span className="label">{t("Cast…")}</span>
        </button>
      )}
      {web && (
        <>
          <hr />
          <button className="row tap disclose" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
            <Icon name="hand.raised" size={13} />
            <span className="label">{t("Site permissions")}</span>
            {!showAll && decided.length === 0 && <span className="faint">{t("Default")}</span>}
            <span className={showAll ? "chev open" : "chev"}>
              <Icon name="chevron.right" size={9} weight="semibold" />
            </span>
          </button>
          {shown.map((p) => {
            const value = page.permissions?.[p.kind] ?? "ask";
            return (
              <div className="row perm" key={p.kind}>
                <Icon name={p.icon} size={13} />
                <span className="label">{p.name}</span>
                <span className="choice">
                <select
                  className={`choice ${value}`}
                  aria-label={p.name}
                  value={value}
                  onChange={(e) => props.permission(p.kind, e.target.value as Choice)}
                >
                  <option value="allow">{t("Allowed")}</option>
                  <option value="block">{t("Blocked")}</option>
                  <option value="ask">{t("Ask")}</option>
                </select>
                <Icon name="chevron.up.chevron.down" size={8} />
                </span>
              </div>
            );
          })}
          {/* ContentBlockingRow: off exempts this site when blocking breaks it. */}
          <div className="row block-ads">
            <Icon name="shield.lefthalf.filled" size={13} />
            <span className="label">{t("Block ads and trackers")}</span>
            <Toggle
              on={page.blockingAds ?? true}
              set={(on) => props.blockAds?.(on)}
              disabled={!props.blockAds}
              label={t("Block ads and trackers on {value}", { value: host(page.url ?? "") })}
            />
          </div>
        </>
      )}
      <hr />
      <div className="foot">
        <span className={page.secure ? "sec ok" : local ? "sec" : hasPage ? "sec warn" : "sec"}>
          <Icon name={page.secure ? "lock.fill" : local ? "house" : "exclamationmark.triangle.fill"} size={11} />
          {page.secure ? t("Secure") : local ? t("Local page") : hasPage ? t("Not Secure") : "—"}
          {hasPage && (
            <span className="faint">
              <Icon name="info.circle" size={10} />
            </span>
          )}
        </span>
        <button className="more" aria-label={t("More")} onClick={(e) => props.more(e.currentTarget.getBoundingClientRect())}>
          <Icon name="ellipsis.circle" size={14} />
        </button>
      </div>
    </div>
  );
});
