/**
 * The split-pane tree of one content area: a leaf holds a tab, a split holds ordered children along an axis with
 * their relative sizes. Port of macos/Sources/Melon/Browser/PaneLayout.swift for the shared (Windows/Linux) shell;
 * the saved form is the one splits.json already holds. Trees are immutable: every edit returns a new root.
 */
export type SplitAxis = "horizontal" | "vertical";
export type PaneEdge = "left" | "right" | "top" | "bottom";

export type PaneNode =
  | { readonly tab: string }
  | { readonly axis: SplitAxis; readonly children: readonly PaneNode[]; readonly fractions: readonly number[] };

/** The persisted form. */
export interface SavedPane {
  tab?: string;
  vertical?: boolean;
  children?: SavedPane[];
  fractions?: number[];
}

/** At most this many panes side by side in one split, and this many levels of nesting. */
export const MAX_PANES_PER_AXIS = 4;
export const MAX_DEPTH = 3;

export function normalized(fractions: readonly number[], count: number): number[] {
  const sum = fractions.reduce((a, b) => a + b, 0);
  if (fractions.length !== count || !(sum > 0.0001)) return Array<number>(count).fill(1 / count);
  return fractions.map((f) => f / sum);
}

export const leaf = (tab: string): PaneNode => ({ tab });

/** A split; sizes that do not match the children become equal ones. */
export function split(axis: SplitAxis, children: readonly PaneNode[], fractions: readonly number[] = []): PaneNode {
  return { axis, children, fractions: normalized(fractions, children.length) };
}

/** All tabs, left to right and top to bottom. */
export function leaves(node: PaneNode): string[] {
  return "tab" in node ? [node.tab] : node.children.flatMap(leaves);
}

/** A leaf is 0, a single row or column 1. */
export function depth(node: PaneNode): number {
  return "tab" in node ? 0 : 1 + Math.max(0, ...node.children.map(depth));
}

export function widestSplit(node: PaneNode): number {
  return "tab" in node ? 0 : Math.max(node.children.length, ...node.children.map(widestSplit));
}

export function withinLimits(node: PaneNode): boolean {
  return depth(node) <= MAX_DEPTH && widestSplit(node) <= MAX_PANES_PER_AXIS;
}

/** The same grid turned a quarter: columns become rows, sizes kept. */
export function transposed(node: PaneNode): PaneNode {
  if ("tab" in node) return node;
  const axis = node.axis === "horizontal" ? "vertical" : "horizontal";
  return split(axis, node.children.map(transposed), node.fractions);
}

/** The same grid holding other tabs (a duplicated split); undefined if one has no replacement. */
export function remapped(node: PaneNode, map: ReadonlyMap<string, string>): PaneNode | undefined {
  if ("tab" in node) {
    const tab = map.get(node.tab);
    return tab === undefined ? undefined : leaf(tab);
  }
  const children = node.children.map((child) => remapped(child, map));
  if (!children.every((child): child is PaneNode => child !== undefined)) return undefined;
  return split(node.axis, children, node.fractions);
}

const axisOf = (edge: PaneEdge): SplitAxis => (edge === "left" || edge === "right" ? "horizontal" : "vertical");
const isBefore = (edge: PaneEdge): boolean => edge === "left" || edge === "top";

function pair(target: string, tab: string, edge: PaneEdge): PaneNode {
  const children = isBefore(edge) ? [leaf(tab), leaf(target)] : [leaf(target), leaf(tab)];
  return split(axisOf(edge), children, [0.5, 0.5]);
}

/** Turns the pane `target` into a split of two, with `tab` on `edge`. */
export function splittingLeaf(node: PaneNode, target: string, tab: string, edge: PaneEdge): PaneNode {
  if ("tab" in node) return node.tab === target ? pair(target, tab, edge) : node;
  return split(
    node.axis,
    node.children.map((child) => splittingLeaf(child, target, tab, edge)),
    node.fractions,
  );
}

/**
 * Puts `tab` beside `target` on `edge`. When the target's split already runs that way the new pane joins it as a
 * sibling (sizes become equal); only a cross-axis drop nests.
 */
export function splitInserting(node: PaneNode, target: string, tab: string, edge: PaneEdge): PaneNode {
  if ("tab" in node) return node.tab === target ? pair(target, tab, edge) : node;
  const index = node.children.findIndex((child) => "tab" in child && child.tab === target);
  if (index < 0) {
    return split(
      node.axis,
      node.children.map((c) => splitInserting(c, target, tab, edge)),
      node.fractions,
    );
  }
  const children = [...node.children];
  if (node.axis === axisOf(edge)) {
    children.splice(isBefore(edge) ? index : index + 1, 0, leaf(tab));
    return split(node.axis, children);
  }
  children[index] = pair(target, tab, edge);
  return split(node.axis, children, node.fractions);
}

/** Adds `tab` to the root split along `axis`, at `index` or the end. */
export function appending(root: PaneNode | undefined, tab: string, axis: SplitAxis, index?: number): PaneNode {
  if (!root) return leaf(tab);
  if (!("tab" in root) && root.axis === axis) {
    const children = [...root.children];
    children.splice(Math.max(0, Math.min(index ?? children.length, children.length)), 0, leaf(tab));
    return split(axis, children);
  }
  const children = (index ?? 1) <= 0 ? [leaf(tab), root] : [root, leaf(tab)];
  return split(axis, children, [0.5, 0.5]);
}

/** Splices a split nested in one of the same axis into it, so the limits count real columns and rows. */
export function flattened(node: PaneNode): PaneNode {
  if ("tab" in node) return node;
  const sizes = normalized(node.fractions, node.children.length);
  const children: PaneNode[] = [];
  const fractions: number[] = [];
  node.children.forEach((original, i) => {
    const child = flattened(original);
    if (!("tab" in child) && child.axis === node.axis) {
      const inner = normalized(child.fractions, child.children.length);
      child.children.forEach((grandchild, j) => {
        children.push(grandchild);
        fractions.push(sizes[i]! * inner[j]!);
      });
    } else {
      children.push(child);
      fractions.push(sizes[i]!);
    }
  });
  return children.length === 1 ? children[0]! : split(node.axis, children, fractions);
}

/** Without `tab`; a split left with one child collapses into it. Undefined when nothing is left. */
export function removing(node: PaneNode, tab: string): PaneNode | undefined {
  if ("tab" in node) return node.tab === tab ? undefined : node;
  const children: PaneNode[] = [];
  const fractions: number[] = [];
  node.children.forEach((child, i) => {
    const kept = removing(child, tab);
    if (!kept) return;
    children.push(kept);
    fractions.push(node.fractions[i]!);
  });
  if (children.length <= 1) return children[0];
  return split(node.axis, children, fractions);
}

export function toSaved(node: PaneNode): SavedPane {
  if ("tab" in node) return { tab: node.tab };
  return { vertical: node.axis === "vertical", children: node.children.map(toSaved), fractions: [...node.fractions] };
}

/** Rebuilds a saved tree, dropping tabs that are not in `live` (closed since it was saved). */
export function fromSaved(saved: SavedPane, live: ReadonlySet<string>): PaneNode | undefined {
  if (saved.tab !== undefined) return live.has(saved.tab) ? leaf(saved.tab) : undefined;
  const children = (saved.children ?? []).flatMap((child) => fromSaved(child, live) ?? []);
  if (children.length <= 1) return children[0];
  return split(saved.vertical ? "vertical" : "horizontal", children, saved.fractions ?? []);
}

/** No pane gets smaller than this share of the split it is in. */
export const MIN_FRACTION = 0.1;

/**
 * Moves a divider: `path` leads to the child it follows, `delta` is the share of that split to move from the next
 * child to it.
 */
export function resizing(node: PaneNode, path: readonly number[], delta: number): PaneNode {
  const [index, ...rest] = path;
  if ("tab" in node || index === undefined || !node.children[index]) return node;
  if (rest.length) {
    const children = node.children.map((child, i) => (i === index ? resizing(child, rest, delta) : child));
    return split(node.axis, children, node.fractions);
  }
  const first = node.fractions[index]!;
  const second = node.fractions[index + 1];
  if (second === undefined) return node;
  const moved = Math.max(
    Math.min(MIN_FRACTION, first) - first,
    Math.min(delta, second - Math.min(MIN_FRACTION, second)),
  );
  const fractions = [...node.fractions];
  fractions[index] = first + moved;
  fractions[index + 1] = second - moved;
  return split(node.axis, node.children, fractions);
}
