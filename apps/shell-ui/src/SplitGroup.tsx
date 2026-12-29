/**
 * How a split draws in the sidebar (Settings ▸ Appearance ▸ Split tabs), after the macOS sidebar (SidebarView.swift's
 * SplitGroupBody and SplitTabs.swift): a mini-map of chips, a group of rows, or a grid card, with Hybrid choosing per
 * layout. Also the Settings picker that previews each style. Styles are in sidebar-looks.css.
 */
import { AgentBadgeView, badgeLabel, isEmpty, type AgentBadge } from "./agentBadges.js";
import { leaves, type PaneNode, type Tab } from "@melon/shell-model";
import { type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Icon } from "./icons.js";
import { SPLIT_TAB_STYLES, type SplitTabStyle } from "./settings.js";
import { DEFAULT_BACKGROUND, surfaceFor, type SpaceBackground } from "./spaceBackground.js";
import { t } from "@melon/i18n";

// MARK: - Geometry

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const fractionsOf = (node: Exclude<PaneNode, { tab: string }>) =>
  node.fractions.length === node.children.length ? node.fractions : node.children.map(() => 1 / node.children.length);

/** Each pane's rectangle when the tree fills `rect`, honouring the split's sizes, with `gap` between siblings. */
export function leafRects(node: PaneNode, rect: Rect, gap: number): { id: string; r: Rect }[] {
  if ("tab" in node) return [{ id: node.tab, r: rect }];
  const n = node.children.length;
  if (!n) return [];
  const across = node.axis === "horizontal";
  const span = Math.max(0, (across ? rect.w : rect.h) - gap * (n - 1));
  const fractions = fractionsOf(node);
  let pos = across ? rect.x : rect.y;
  return node.children.flatMap((child, i) => {
    const len = span * (fractions[i] ?? 1 / n);
    const r = across ? { x: pos, y: rect.y, w: len, h: rect.h } : { x: rect.x, y: pos, w: rect.w, h: len };
    pos += len + gap;
    return leafRects(child, r, gap);
  });
}

/** How many rows the grid stacks at its tallest point (a column beside a two-pane stack is two rows). */
export function rowCount(node: PaneNode): number {
  if ("tab" in node) return 1;
  const counts = node.children.map(rowCount);
  return node.axis === "vertical" ? counts.reduce((a, b) => a + b, 0) : Math.max(1, ...counts);
}

/** The panes top to bottom, then left to right, as a reader scans the grid. */
export function readingOrder(node: PaneNode): string[] {
  return leafRects(node, { x: 0, y: 0, w: 1000, h: 1000 }, 0)
    .sort((a, b) => Math.round(a.r.y) - Math.round(b.r.y) || a.r.x - b.r.x)
    .map((c) => c.id);
}

/** Two panes side by side or one above the other: the layouts Hybrid draws as chips. */
export const isSimplePair = (node: PaneNode) => !("tab" in node) && node.children.length === 2 && node.children.every((c) => "tab" in c);

/** The drawing a style uses for this layout. */
export const drawingFor = (style: SplitTabStyle, tree: PaneNode): Exclude<SplitTabStyle, "hybrid"> =>
  style === "hybrid" ? (isSimplePair(tree) ? "map" : "card") : style;

/** The split's schematic: one rounded cell per pane, the lit pane solid, in the current text colour. */
export function SplitGlyph({ tree, lit, width, height }: { tree: PaneNode; lit?: string; width: number; height: number }) {
  const gap = Math.max(1, Math.min(width, height) / 7);
  return (
    <svg className="sg-glyph" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      {leafRects(tree, { x: 0.5, y: 0.5, w: width - 1, h: height - 1 }, gap).map(({ id, r }) => (
        <rect
          key={id}
          x={r.x}
          y={r.y}
          width={Math.max(0, r.w)}
          height={Math.max(0, r.h)}
          rx={Math.min(1.6, r.w / 3, r.h / 3)}
          fill="currentColor"
          fillOpacity={id === lit ? 0.95 : 0.32}
        />
      ))}
    </svg>
  );
}

/**
 * The tree as nested flex boxes with `gap` between siblings: the same rectangles as leafRects, without measuring the
 * sidebar's width (a pane's chip then decides from its own width, by container query, whether its title fits).
 */
function FlexTree({ node, gap, cell, grow = 1 }: { node: PaneNode; gap: number; cell(id: string): ReactNode; grow?: number }) {
  const style = { flex: `${grow} 1 0` } as CSSProperties;
  if ("tab" in node)
    return (
      <div className="sg-cell" style={style}>
        {cell(node.tab)}
      </div>
    );
  const fractions = fractionsOf(node);
  return (
    <div className={node.axis === "horizontal" ? "sg-flex across" : "sg-flex down"} style={{ ...style, gap }}>
      {node.children.map((child, i) => (
        <FlexTree key={leaves(child).join()} node={child} gap={gap} cell={cell} grow={fractions[i]} />
      ))}
    </div>
  );
}

// MARK: - The sidebar group

export interface SplitGroupProps {
  tree: PaneNode;
  /** The split's tabs that this Space has, by id. */
  tabs: ReadonlyMap<string, Tab>;
  /** The tab in front. */
  active?: string;
  /** The pane the group reopens on: the active one, else the one used last. */
  focused: string;
  style: SplitTabStyle;
  label(tab: Tab): string;
  hover(tab: Tab): string;
  /** `mini`: a split card's mini-map cell, too small to carry an agent's badge. */
  icon(tab: Tab, size: number, mini?: boolean): ReactNode;
  /** The split's agents together, at the card's trailing edge (SplitCardView). */
  agentBadge?: AgentBadge;
  /** The mute button of a tab playing sound, or nothing. */
  sound(id: string): ReactNode;
  select(id: string): void;
  close(id: string): void;
  menu(tab: Tab): (e: MouseEvent) => void;
  /** Dragging a pane's icon takes just that tab (the rest of the pill drags the split). */
  drag(id: string): { draggable: boolean; onDragStart(e: DragEvent): void; onDragEnd(): void };
}

/** The inside of a split's sidebar pill, drawn in the chosen style. */
export function SplitGroupBody(props: SplitGroupProps) {
  switch (drawingFor(props.style, props.tree)) {
    case "map":
      return <SplitMap {...props} />;
    case "rows":
      return <SplitRows {...props} />;
    case "card":
      return <SplitCard {...props} />;
  }
}

/** A click on a pane picks that pane, not the pill around it (which reopens the split on its focused pane). */
const own = (run: () => void) => (e: MouseEvent) => {
  e.stopPropagation();
  run();
};

/** A pane is a div (it holds its own close button), so Enter and Space pick it as a button's would. */
const pane = (run: () => void) => ({
  role: "button",
  tabIndex: 0,
  onClick: own(run),
  onKeyDown: (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    e.stopPropagation();
    run();
  },
});

function PaneIcon({ tab, size, props }: { tab: Tab; size: number; props: SplitGroupProps }) {
  const d = props.drag(tab.id);
  return (
    <span
      className="sg-icon"
      draggable
      onDragStart={(e) => {
        e.stopPropagation();
        d.onDragStart(e);
      }}
      onDragEnd={d.onDragEnd}
    >
      {props.icon(tab, size)}
    </span>
  );
}

/** A pane's mute button; muting doesn't also pick the pane. */
const Sound = ({ id, props }: { id: string; props: SplitGroupProps }) => (
  <span className="sg-sound" onClick={(e) => e.stopPropagation()}>
    {props.sound(id)}
  </span>
);

function CloseButton({ tab, size, props }: { tab: Tab; size: number; props: SplitGroupProps }) {
  return (
    <button
      className="sg-x"
      style={{ width: size, height: size }}
      title={t("Close tab")}
      aria-label={t("Close {props}", { props: props.label(tab) })}
      onClick={own(() => props.close(tab.id))}
    >
      <Icon name="xmark" size={10} />
    </button>
  );
}

/** A pane's own right-click menu, instead of the one for the split's focused pane. */
const paneMenu = (props: SplitGroupProps, tab: Tab) => (e: MouseEvent) => {
  e.stopPropagation();
  props.menu(tab)(e);
};

/**
 * The grid's real shape: each pane a chip in its cell, sized by the split's fractions, so a pane spanning two rows is
 * drawn two rows tall. Rows get a slightly shorter chip once there is more than one.
 */
function SplitMap(props: SplitGroupProps) {
  const rows = rowCount(props.tree);
  const compact = rows > 1;
  const height = rows * (compact ? 26 : 30) + (rows - 1) * 2;
  return (
    <div className={compact ? "sg-map compact" : "sg-map"} style={{ height }}>
      <FlexTree
        node={props.tree}
        gap={2}
        cell={(id) => {
          const tab = props.tabs.get(id);
          if (!tab) return null;
          return (
            <div
              {...pane(() => props.select(id))}
              className={id === props.active ? "sg-chip on" : "sg-chip"}
              title={props.hover(tab)}
              aria-label={t("Split pane: {props}", { props: props.label(tab) })}
              aria-pressed={id === props.active}
              onContextMenu={paneMenu(props, tab)}
            >
              <PaneIcon tab={tab} size={compact ? 13 : 15} props={props} />
              <span className="t">{props.label(tab)}</span>
              <Sound id={id} props={props} />
              <CloseButton tab={tab} size={16} props={props} />
            </div>
          );
        }}
      />
    </div>
  );
}

/** The split as a small group, like a folder: a header with the layout, then each pane as a full tab row whose glyph
 * marks where it sits. */
function SplitRows(props: SplitGroupProps) {
  const order = readingOrder(props.tree).filter((id) => props.tabs.has(id));
  return (
    <div className="sg-rows">
      <div className="sg-rows-head">
        <SplitGlyph tree={props.tree} width={16} height={12} />
        <span>{t("Split · {count} panes", { count: order.length })}</span>
      </div>
      {order.map((id) => {
        const tab = props.tabs.get(id)!;
        return (
          <div
            key={id}
            {...pane(() => props.select(id))}
            className={id === props.active ? "sg-prow on" : "sg-prow"}
            title={props.hover(tab)}
            aria-label={t("Split pane: {props}", { props: props.label(tab) })}
            aria-pressed={id === props.active}
            onContextMenu={paneMenu(props, tab)}
          >
            <SplitGlyph tree={props.tree} lit={id} width={13} height={10} />
            <PaneIcon tab={tab} size={15} props={props} />
            <span className="t">{props.label(tab)}</span>
            <Sound id={id} props={props} />
            <CloseButton tab={tab} size={18} props={props} />
          </div>
        );
      })}
    </div>
  );
}

/** One two-line row for any layout: a tiny grid of the panes' icons in their real positions (each one clickable), the
 * focused pane's title, and the names of the rest. */
function SplitCard(props: SplitGroupProps) {
  const focused = props.tabs.get(props.focused);
  const others = readingOrder(props.tree)
    .filter((id) => id !== props.focused)
    .flatMap((id) => props.tabs.get(id) ?? [])
    .map(props.label);
  const playing = leaves(props.tree).find((id) => props.sound(id));
  return (
    <div className="sg-card">
      <div className="sg-card-grid">
        {leafRects(props.tree, { x: 0, y: 0, w: 46, h: 34 }, 2).map(({ id, r }) => {
          const tab = props.tabs.get(id);
          if (!tab) return null;
          const size = Math.round(Math.max(6, Math.min(12, r.h - 4, r.w - 4)));
          const d = props.drag(id);
          return (
            <div
              key={id}
              {...pane(() => props.select(id))}
              className={id === props.active ? "sg-card-cell on" : "sg-card-cell"}
              style={{ right: "auto", left: r.x, top: r.y, width: r.w, height: r.h }}
              title={props.hover(tab)}
              aria-label={t("Split pane: {props}", { props: props.label(tab) })}
              aria-pressed={id === props.active}
              draggable
              onDragStart={(e) => {
                e.stopPropagation();
                d.onDragStart(e);
              }}
              onDragEnd={d.onDragEnd}
              onContextMenu={paneMenu(props, tab)}
            >
              {props.icon(tab, size, true)}
            </div>
          );
        })}
      </div>
      <div className="sg-card-text">
        <span className="t">{focused ? props.label(focused) : t("Split")}</span>
        <small>{t("with {others}", { others: others.join(", ") })}</small>
      </div>
      {playing && <Sound id={playing} props={props} />}
      {props.agentBadge && !isEmpty(props.agentBadge) && (
        <span className="sg-card-badge" aria-label={badgeLabel(props.agentBadge)}>
          <AgentBadgeView badge={props.agentBadge} size={14} style={{ position: "static" }} />
        </span>
      )}
    </div>
  );
}

// MARK: - Settings picker

/** The previews' tabs: a two-column split and a column beside a stack, with coloured squares for favicons. */
const SKETCH_COLORS: Record<string, string> = { a: "#8FD19E", b: "#2F7DE1", c: "#F5A524" };
const PAIR: PaneNode = { axis: "horizontal", children: [{ tab: "a" }, { tab: "b" }], fractions: [0.5, 0.5] };
const MIXED: PaneNode = {
  axis: "horizontal",
  children: [{ tab: "a" }, { axis: "vertical", children: [{ tab: "c" }, { tab: "b" }], fractions: [0.5, 0.5] }],
  fractions: [0.5, 0.5],
};

const Square = ({ id, size, radius }: { id: string; size: number; radius: number }) => (
  <i className="sk-sq" style={{ width: size, height: size, borderRadius: radius, background: SKETCH_COLORS[id] }} />
);
const Bar = ({ width, height, alpha }: { width?: number; height: number; alpha: number }) => (
  <i className="sk-bar" style={{ width, height, opacity: alpha, flex: width ? "none" : 1 }} />
);

function SketchGroup({ style, tree, focused }: { style: SplitTabStyle; tree: PaneNode; focused: string }) {
  const drawing = drawingFor(style, tree);
  let body: ReactNode;
  if (drawing === "map") {
    const rows = rowCount(tree);
    body = (
      <div className="sk-map" style={{ height: rows * (rows > 1 ? 11 : 13) + (rows - 1) * 1.5 }}>
        <FlexTree
          node={tree}
          gap={1.5}
          cell={(id) => (
            <div className={id === focused ? "sk-chip on" : "sk-chip"}>
              <Square id={id} size={5} radius={1.2} />
              <Bar height={2.2} alpha={id === focused ? 0.75 : 0.4} />
            </div>
          )}
        />
      </div>
    );
  } else if (drawing === "rows") {
    body = (
      <div className="sk-rows">
        <div className="sk-rows-head">
          <SplitGlyph tree={tree} width={8} height={6} />
          <Bar width={20} height={2} alpha={0.3} />
        </div>
        {readingOrder(tree).map((id) => (
          <div key={id} className={id === focused ? "sk-prow on" : "sk-prow"}>
            <SplitGlyph tree={tree} lit={id} width={7} height={5} />
            <Square id={id} size={5} radius={1.2} />
            <Bar width={34} height={2.2} alpha={id === focused ? 0.75 : 0.4} />
          </div>
        ))}
      </div>
    );
  } else {
    body = (
      <div className="sk-card">
        <div className="sk-card-grid">
          {leafRects(tree, { x: 0, y: 0, w: 20, h: 15 }, 1).map(({ id, r }) => (
            <i key={id} className={id === focused ? "on" : undefined} style={{ right: "auto", left: r.x, top: r.y, width: r.w, height: r.h }}>
              <Square id={id} size={3.6} radius={0.8} />
            </i>
          ))}
        </div>
        <div className="sk-card-text">
          <Bar width={34} height={2.4} alpha={0.75} />
          <Bar width={46} height={2} alpha={0.32} />
        </div>
      </div>
    );
  }
  return <div className="sk-group">{body}</div>;
}

/** A style drawn as the top of a sidebar: a plain tab, then a two-column split and a column beside a stack. */
function SplitStyleSketch({ style, dark }: { style: SplitTabStyle; dark?: boolean }) {
  return (
    <div className={dark ? "sk dark" : "sk"}>
      <div className="sk-tab">
        <i className="sk-sq" style={{ width: 6, height: 6, borderRadius: 1.5, background: "#E5484D" }} />
        <Bar width={46} height={2.4} alpha={0.45} />
      </div>
      <SketchGroup style={style} tree={PAIR} focused="a" />
      <SketchGroup style={style} tree={MIXED} focused="c" />
    </div>
  );
}

/** The Mac's preview teal (SplitTabStylePicker's hex). */
const PICKER_HEX = "#3E9B8F";

/** Settings ▸ Appearance ▸ Split tabs: each style as a preview card on the default background, the chosen one ringed in the
 *  system blue. */
export function SplitStylePicker({
  value,
  set,
  label,
  background = DEFAULT_BACKGROUND,
}: {
  value: SplitTabStyle;
  set(style: SplitTabStyle): void;
  label: string;
  background?: SpaceBackground;
}) {
  const summary = SPLIT_TAB_STYLES.find((s) => s.id === value)?.summary;
  const surface = surfaceFor(PICKER_HEX, null, background);
  // The mesh is sized to the window (vw); here it's sized to the preview.
  const fill = surface.fill.replace(/(\d+(?:\.\d+)?)vw/g, "$1cqw");
  return (
    <div className="sg-picker">
      <span className="sg-picker-label">{label}</span>
      <div className="sg-picker-cards" role="radiogroup" aria-label={t("Split tabs")}>
        {SPLIT_TAB_STYLES.map((s) => (
          <button
            key={s.id}
            role="radio"
            aria-checked={s.id === value}
            title={s.summary}
            className={s.id === value ? "sg-pick on" : "sg-pick"}
            onClick={() => set(s.id)}
          >
            <span className="sg-pick-frame">
              <span className={`sg-pick-preview ${background.style}`}>
                <span className="sg-pick-fill" style={{ background: fill }} />
                <SplitStyleSketch style={s.id} dark={surface.dark} />
              </span>
            </span>
            <span className="sg-pick-title">
              {s.title}
              {s.id === "hybrid" && <em>{t("Default")}</em>}
            </span>
          </button>
        ))}
      </div>
      <p className="sg-picker-summary">{summary}</p>
    </div>
  );
}
