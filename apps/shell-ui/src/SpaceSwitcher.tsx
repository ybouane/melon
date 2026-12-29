import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentBadgeView, badgeForSpace, useAgentBadges } from "./agentBadges.js";
import { ConnectionBadgeView } from "./RemotePill.js";
import { connectionProblem, stateColor, useRemoteConnections } from "./remoteStatus.js";
import { Icon } from "./icons.js";
import { imageIconURL } from "./spaceIcons.js";
import { accent2Of, accentOf, type Space } from "./spaces.js";
import { t as tr } from "@melon/i18n";
import { isRTL } from "./direction.js";

/**
 * The bottom Space switcher, as macOS's SpaceSwitcher (macos/Sources/Melon/UI/SidebarView.swift:1448-1937): one evenly
 * spaced, centred row of Spaces, always there (even with a single Space), New Space sliding in at the right while the
 * pointer is over the row. Tiles shrink 38 → 30 to fit, gaps spread 6…14; past what fits the row scrolls sideways, keeps
 * the current Space centred and fades at its cut edges. The current Space sits on a raised plate (or is an orb of its
 * colours in Orbs style); a Space without an icon is a quiet dot. Hovering shows Arc's dark name bubble; tiles drag to
 * reorder; anything else held over a tile for a second switches to that Space.
 */

/** The tile's full size, the least it shrinks to before scrolling, the least gap, New Space's width, the fade. */
const SLOT = 38;
const MIN_SLOT = 30;
/** The column's gap between tiles (sidebar.css .sw-col). */
const COLUMN_GAP = 8;
const MIN_GAP = 6;
const PLUS_W = 30;
const FADE_W = 22;
const SPACE_TYPE = "text/melon-space";

interface Props {
  spaces: readonly Space[];
  current?: string;
  orbs: boolean;
  /** A column down the sidebar's left edge instead of the row along its bottom. */
  vertical?: boolean;
  select(id: string): void;
  newSpace(): void;
  /** Right-click on a Space's tile. */
  tileMenu(e: React.MouseEvent, space: Space): void;
  /** Right-click on New Space (macOS: Archived Tabs…). */
  plusMenu(e: React.MouseEvent): void;
  /** A tab dropped on a Space's tile. */
  dropTab(tab: string, space: string): void;
  /** The order the switcher was dragged into (persisted by the caller). */
  reorder?(ids: string[]): void;
  /** The column is all the sidebar shows: no room beside a tile for the name bubble, so the system tooltip names it. */
  compact?: boolean;
}

const hasIcon = (s: Space) => !!s.icon && (!s.icon.startsWith("img:") || !!imageIconURL(s.icon));

export function SpaceSwitcher(props: Props) {
  useAgentBadges();
  const connections = useRemoteConnections();
  const box = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(224);
  const [hovered, setHovered] = useState(false);
  // While a tile is dragged the row shows the order the drag has reached; it is saved when it ends.
  const [order, setOrder] = useState<string[] | null>(null);
  const dragged = useRef<string | null>(null);
  const byId = new Map(props.spaces.map((s) => [s.id, s]));
  const spaces = order ? order.flatMap((id) => byId.get(id) ?? []) : props.spaces;

  useLayoutEffect(() => {
    const el = box.current!;
    const measure = () => setFull(el.clientWidth);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  // A mouse wheel turns vertically and a touchpad sideways: either scrolls a row too long to fit, and neither switches
  // Space. Native, since React's wheel listener is passive and the row's own horizontal scrolling must not add to this.
  useEffect(() => {
    const el = box.current!;
    const wheel = (e: WheelEvent) => {
      const s = scroller.current;
      // The column scrolls by itself.
      if (e.ctrlKey || !s || props.vertical) return;
      const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : SLOT);
      if (!delta) return;
      e.preventDefault();
      // Right to left, later Spaces are toward negative offsets.
      s.scrollLeft += isRTL() ? -delta : delta;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  // The Mac's layout arithmetic (SidebarView.swift:1499-1511).
  const n = spaces.length;
  const avail = Math.max(SLOT, full - 12);
  const size = props.vertical ? 34 : n > 0 ? Math.min(SLOT, Math.max(MIN_SLOT, (avail - Math.max(0, n - 1) * MIN_GAP) / n)) : SLOT;
  const gap = n > 1 ? Math.min(14, Math.max(MIN_GAP, (avail - n * size) / (n - 1))) : 0;
  // The column's overflow is measured (readEnds); this is the row's.
  const overflows = !props.vertical && n * size + Math.max(0, n - 1) * gap > avail + 0.5;
  const shown = full - (hovered ? PLUS_W : 0);

  // The scrolling row's ends: no fade on a side with nothing more to scroll to.
  const [ends, setEnds] = useState({ start: true, end: false });
  const readEnds = () => {
    const s = scroller.current;
    if (!s) return;
    const next = props.vertical
      ? { start: s.scrollTop <= 0.5, end: s.scrollTop + s.clientHeight >= s.scrollHeight - 0.5 }
      : { start: Math.abs(s.scrollLeft) <= 0.5, end: Math.abs(s.scrollLeft) + s.clientWidth >= s.scrollWidth - 0.5 };
    setEnds((old) => (old.start === next.start && old.end === next.end ? old : next));
  };
  // The column's ends change with the window's height and the number of Spaces, not only by scrolling.
  useLayoutEffect(() => {
    const s = scroller.current;
    if (!s || !props.vertical) return;
    const ro = new ResizeObserver(readEnds);
    ro.observe(s);
    readEnds();
    return () => ro.disconnect();
  }, [props.vertical, n]);

  // The current Space glides to the centre of a scrolling row (0.38s, SidebarView.swift:4380-4398); at once on first show.
  const first = useRef(true);
  useEffect(() => {
    const s = scroller.current;
    if (!s || (!overflows && !props.vertical)) return;
    const i = spaces.findIndex((x) => x.id === props.current);
    if (i < 0) return;
    const center = 6 + i * (size + (props.vertical ? COLUMN_GAP : MIN_GAP)) + size / 2;
    const room = props.vertical ? s.scrollHeight - s.clientHeight : s.scrollWidth - s.clientWidth;
    const to = Math.max(0, Math.min(room, center - (props.vertical ? s.clientHeight : s.clientWidth) / 2));
    glide(s, isRTL() && !props.vertical ? -to : to, first.current || reduceMotion() ? 0 : 380, props.vertical);
    first.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.current, overflows]);

  // Name bubble timing (SidebarView.swift:1600-1621): the first waits 0.45s; once one is up the next shows at once.
  const [tip, setTip] = useState<string | null>(null);
  const hoverId = useRef<string | null>(null);
  const tipHiddenAt = useRef(0);
  const tipRef = useRef<string | null>(null);
  tipRef.current = tip;
  const tileEnter = (id: string) => {
    hoverId.current = id;
    if (tipRef.current !== null || Date.now() - tipHiddenAt.current < 600) setTip(id);
    else
      setTimeout(() => {
        if (hoverId.current === id && dragged.current === null) setTip(id);
      }, 450);
  };
  const tileLeave = (id: string) => {
    if (hoverId.current !== id) return;
    hoverId.current = null;
    // A short grace, so passing over the gap between two Spaces doesn't blink the bubble.
    setTimeout(() => {
      if (hoverId.current === null && tipRef.current !== null) {
        setTip(null);
        tipHiddenAt.current = Date.now();
      }
    }, 80);
  };
  const hideTip = () => {
    if (tipRef.current !== null) tipHiddenAt.current = 0;
    setTip(null);
  };

  // Anything that isn't a Space, held over another Space's tile for a second, switches to it (SpaceSpring).
  const spring = useRef<{ id: string; timer: number } | null>(null);
  const armSpring = (id: string) => {
    if (spring.current?.id === id || id === props.current) return;
    if (spring.current) clearTimeout(spring.current.timer);
    spring.current = {
      id,
      timer: window.setTimeout(() => {
        spring.current = null;
        hideTip();
        props.select(id);
      }, 1000),
    };
  };
  const cancelSpring = (id?: string) => {
    if (!spring.current || (id && spring.current.id !== id)) return;
    clearTimeout(spring.current.timer);
    spring.current = null;
  };

  const finishDrag = () => {
    if (dragged.current && order) props.reorder?.(order);
    dragged.current = null;
    // Keep the dragged order until the caller's list catches up, so the row doesn't snap back for a moment.
    setTimeout(() => setOrder(null), 400);
  };

  const fade = (left: boolean, right: boolean, width: number) => {
    const f = Math.min(45, (FADE_W / Math.max(width, 1)) * 100);
    return `linear-gradient(${isRTL() ? "to left" : "to right"}, ${left ? "transparent" : "#000"} 0%, #000 ${f}%, #000 ${100 - f}%, ${right ? "transparent" : "#000"} 100%)`;
  };

  const columnFade = `linear-gradient(to bottom, ${ends.start ? "#000" : "transparent"} 0, #000 ${FADE_W}px, #000 calc(100% - ${FADE_W}px), ${ends.end ? "#000" : "transparent"} 100%)`;

  const tiles = spaces.map((s) => {
    const active = s.id === props.current;
    const icon = hasIcon(s);
    const orb = props.orbs && !icon;
    const problem = connectionProblem(connections.get(s.id));
    return (
      <div
        key={s.id}
        role="button"
        tabIndex={0}
        aria-label={s.name}
        title={props.compact ? s.name : undefined}
        aria-current={active || undefined}
        data-space={s.id}
        className={`sw-tile${active ? " on" : ""}${orb ? " orbs" : ""}`}
        style={{ width: size, height: size, "--r": `${Math.min(9, size * 0.3)}px` } as React.CSSProperties}
        draggable
        onDragStart={(e) => {
          hideTip();
          dragged.current = s.id;
          setOrder(spaces.map((x) => x.id));
          e.dataTransfer.setData(SPACE_TYPE, s.id);
          e.dataTransfer.effectAllowed = "move";
          // No drag image: the tile itself moves through the row (a copy under the pointer showed the Space twice).
          e.dataTransfer.setDragImage(BLANK(), 0, 0);
        }}
        onDragEnd={finishDrag}
        onDragEnter={(e) => {
          if (dragged.current) {
            const from = dragged.current;
            if (from === s.id) return;
            setOrder((now) => {
              const ids = [...(now ?? spaces.map((x) => x.id))];
              const a = ids.indexOf(from);
              const b = ids.indexOf(s.id);
              if (a < 0 || b < 0) return now;
              ids.splice(a, 1);
              ids.splice(b, 0, from);
              return ids;
            });
          } else if (e.dataTransfer.types.length) {
            armSpring(s.id);
          }
        }}
        onDragLeave={() => cancelSpring(s.id)}
        onDragOver={(e) => {
          if (dragged.current || e.dataTransfer.types.includes("text/melon-tab")) e.preventDefault();
        }}
        onDrop={(e) => {
          cancelSpring();
          const tab = e.dataTransfer.getData("text/melon-tab");
          if (tab) {
            e.preventDefault();
            props.dropTab(tab, s.id);
          }
        }}
        onPointerEnter={() => !props.compact && tileEnter(s.id)}
        onPointerLeave={() => tileLeave(s.id)}
        onClick={() => {
          hideTip();
          props.select(s.id);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            props.select(s.id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          hideTip();
          props.tileMenu(e, s);
        }}
      >
        <i className="sw-plate" />
        {icon ? (
          <span className="sw-icon" style={{ fontSize: Math.max(14, size * 0.56) }}>
            {imageIconURL(s.icon) ? <img src={imageIconURL(s.icon)} alt="" draggable={false} style={{ width: "1em", height: "1em", borderRadius: "22%", objectFit: "cover" }} /> : s.icon}
          </span>
        ) : active && props.orbs ? (
          <span className="space-orb" style={{ "--orb-a": accentOf(s), "--orb-b": accent2Of(s) } as React.CSSProperties}>
            <i />
          </span>
        ) : props.orbs || !active ? (
          <span className="sw-dot" />
        ) : (
          <span className="sw-initial" style={{ fontSize: size * 0.42 }}>
            {s.name.slice(0, 1).toUpperCase()}
          </span>
        )}
        {/* A remote Space's connection trouble rings its dot (SpaceTile.remoteRing). */}
        {problem && !icon && !(active && props.orbs) && (props.orbs || !active) && <i className="sw-conn-ring" style={{ color: stateColor(problem) }} />}
        {/* One badge at the top-right corner (SpaceTile: offset 3, -3; at least 10 across): the connection when it has a
            problem, else its agents'. */}
        {problem ? (
          <ConnectionBadgeView state={problem} size={Math.max(10, size * 0.38)} style={{ top: -3, right: -3 }} />
        ) : (
          <AgentBadgeView badge={badgeForSpace(s.id)} size={Math.max(10, size * 0.38)} style={{ top: -3, right: -3 }} />
        )}
      </div>
    );
  });

  // Where the bubble goes: centred above its tile, kept inside the row's width.
  const [tipBox, setTipBox] = useState<{ x: number; y: number } | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!tip || !box.current) return setTipBox(null);
    const tile = box.current.querySelector<HTMLElement>(`[data-space="${tip}"]`);
    if (!tile) return setTipBox(null);
    const r = tile.getBoundingClientRect();
    const b = box.current.getBoundingClientRect();
    if (props.vertical) return setTipBox({ x: r.right - b.left + 8 + (bubble.current?.offsetWidth ?? 60) / 2, y: r.top + r.height / 2 - b.top });
    const half = (bubble.current?.offsetWidth ?? 60) / 2;
    const sidebar = box.current.closest(".sidebar")?.getBoundingClientRect() ?? b;
    const x = Math.min(Math.max(r.left + r.width / 2, sidebar.left + half + 2), sidebar.right - half - 2) - b.left;
    setTipBox({ x, y: r.top - b.top - 19 });
  }, [tip, full, order]);
  const tipSpace = tip ? byId.get(tip) : undefined;

  if (props.vertical)
    return (
      <div
        ref={box}
        className="space-switcher vertical"
        onDragOver={(e) => dragged.current && e.preventDefault()}
        onDrop={(e) => dragged.current && e.preventDefault()}
      >
        {/* Past what fits, it fades at the cut edges, like the row. */}
        <div ref={scroller} className="sw-col" onScroll={readEnds} style={{ WebkitMaskImage: columnFade, maskImage: columnFade }}>
          {tiles}
        </div>
        <button
          type="button"
          className="sw-new-v"
          title={tr("New Space")}
          aria-label={tr("New Space")}
          onClick={props.newSpace}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            props.plusMenu(e);
          }}
        >
          <Icon name="plus" size={14} weight="semibold" />
        </button>
        {tipSpace && (
          <div ref={bubble} className={`sw-bubble${tipBox ? " in" : ""}`} style={tipBox ? { right: "auto", left: tipBox.x, top: tipBox.y } : { visibility: "hidden" }} aria-hidden="true">
            {tipSpace.name}
          </div>
        )}
      </div>
    );

  return (
    <div
      ref={box}
      className={`space-switcher${hovered ? " hovered" : ""}`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onDragOver={(e) => dragged.current && e.preventDefault()}
      onDrop={(e) => {
        // Let go between two tiles (or past the ends): keep the order the drag got to.
        if (dragged.current) e.preventDefault();
      }}
    >
      {overflows ? (
        <div
          ref={scroller}
          className="sw-scroll"
          onScroll={readEnds}
          style={{ width: shown, WebkitMaskImage: fade(!ends.start, !ends.end, shown), maskImage: fade(!ends.start, !ends.end, shown) }}
        >
          <div className="sw-row" style={{ gap: MIN_GAP, padding: "6px 6px" }}>
            {tiles}
          </div>
        </div>
      ) : (
        <div className="sw-clip" style={{ width: shown, WebkitMaskImage: fade(false, hovered, shown), maskImage: fade(false, hovered, shown) }}>
          <div className="sw-row" style={{ gap, width: full, justifyContent: "center" }}>
            {tiles}
          </div>
        </div>
      )}
      <button
        type="button"
        className="sw-new"
        title={tr("New Space")}
        aria-label={tr("New Space")}
        tabIndex={hovered ? 0 : -1}
        onClick={props.newSpace}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          props.plusMenu(e);
        }}
      >
        <Icon name="plus" size={14} weight="semibold" />
      </button>
      {tipSpace && (
        <div
          ref={bubble}
          className={`sw-bubble${tipBox ? " in" : ""}`}
          style={tipBox ? { right: "auto", left: tipBox.x, top: tipBox.y } : { visibility: "hidden" }}
          aria-hidden="true"
        >
          {tipSpace.name}
        </div>
      )}
    </div>
  );
}

let blank: HTMLCanvasElement | undefined;
function BLANK() {
  if (!blank) {
    blank = document.createElement("canvas");
    blank.width = blank.height = 1;
  }
  return blank;
}

export const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** An eased horizontal scroll (the Mac's SwitcherScroller glide, ease-in-out). */
function glide(el: HTMLElement, to: number, ms: number, vertical = false) {
  const side = vertical ? "scrollTop" : "scrollLeft";
  if (ms <= 0) {
    el[side] = to;
    return;
  }
  const from = el[side];
  const t0 = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, (now - t0) / ms);
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    el[side] = from + (to - from) * e;
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
