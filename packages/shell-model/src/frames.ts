/** Where each pane of a split tree goes inside `area`, with `gap` between panes, and the dividers between them. */
import { normalized, type PaneNode, type SplitAxis } from "./panes.js";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Divider extends Box {
  axis: SplitAxis;
  /** Child indexes from the root to the split, then the child the divider follows. */
  path: number[];
}

export function paneFrames(tree: PaneNode, area: Box, gap: number) {
  const panes: (Box & { tab: string })[] = [];
  const dividers: Divider[] = [];
  const place = (node: PaneNode, box: Box, path: number[]) => {
    if ("tab" in node) {
      panes.push({ tab: node.tab, ...box });
      return;
    }
    const across = node.axis === "horizontal";
    const space = Math.max(0, (across ? box.width : box.height) - gap * (node.children.length - 1));
    const sizes = normalized(node.fractions, node.children.length);
    let before = 0;
    let offset = across ? box.x : box.y;
    node.children.forEach((child, i) => {
      // Rounded from the running total, so panes stay on whole pixels and still fill the space exactly.
      const size = Math.round(space * (before + sizes[i]!)) - Math.round(space * before);
      before += sizes[i]!;
      const childBox = across ? { ...box, x: offset, width: size } : { ...box, y: offset, height: size };
      place(child, childBox, [...path, i]);
      offset += size;
      if (i < node.children.length - 1) {
        const divider = across ? { ...box, x: offset, width: gap } : { ...box, y: offset, height: gap };
        dividers.push({ ...divider, axis: node.axis, path: [...path, i] });
        offset += gap;
      }
    });
  };
  place(tree, area, []);
  return { panes, dividers };
}
