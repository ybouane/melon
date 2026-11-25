/**
 * The notes tree of a Space, built the way every client builds it (docs/NOTES.md §1): siblings sort by `order`, then
 * id; a node whose parent is missing, not a folder or in another Space shows at the root; a parent chain that loops is
 * cut (one node of the loop shows at the root). Nothing is rewritten because of this.
 */
import type { NoteNode } from "@melon/types";

export interface TreeItem {
  node: NoteNode;
  children: TreeItem[];
}

export const compareSiblings = (a: NoteNode, b: NoteNode): number =>
  a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The parent each node is shown under (null = root), after the tree rules. Loops: walking up from any node of a cycle
 * reaches the cycle again; the cycle is cut at its smallest id, so every client cuts the same node whatever order the
 * nodes arrived in.
 */
export function effectiveParents(nodes: NoteNode[], spaceId?: string): Map<string, string | null> {
  const byId = new Map<string, NoteNode>();
  for (const n of nodes) if (!spaceId || n.spaceId === spaceId) byId.set(n.id, n);
  const parentOf = (n: NoteNode): string | null => {
    const p = n.parentId ? byId.get(n.parentId) : undefined;
    return p && p.kind === "folder" && p.spaceId === n.spaceId && p.id !== n.id ? p.id : null;
  };
  const out = new Map<string, string | null>();
  for (const n of byId.values()) out.set(n.id, parentOf(n));
  // Find cycles: follow parents; a node revisited on the current walk closes a loop.
  const state = new Map<string, 1 | 2>(); // 1 = on the current walk, 2 = done
  for (const start of byId.keys()) {
    if (state.has(start)) continue;
    const path: string[] = [];
    let cur: string | null = start;
    while (cur && !state.has(cur)) {
      state.set(cur, 1);
      path.push(cur);
      cur = out.get(cur) ?? null;
    }
    if (cur && state.get(cur) === 1) {
      const loop = path.slice(path.indexOf(cur));
      const cut = loop.reduce((a, b) => (b < a ? b : a));
      out.set(cut, null);
    }
    for (const id of path) state.set(id, 2);
  }
  return out;
}

export function buildTree(nodes: NoteNode[], spaceId?: string): TreeItem[] {
  const parents = effectiveParents(nodes, spaceId);
  const items = new Map<string, TreeItem>();
  for (const n of nodes) if (parents.has(n.id)) items.set(n.id, { node: n, children: [] });
  const roots: TreeItem[] = [];
  for (const item of items.values()) {
    const p = parents.get(item.node.id);
    (p ? items.get(p)!.children : roots).push(item);
  }
  const sort = (list: TreeItem[]): void => {
    list.sort((a, b) => compareSiblings(a.node, b.node));
    for (const i of list) sort(i.children);
  };
  sort(roots);
  return roots;
}

/** A visible row of the tree (folders that aren't expanded hide their children). */
export interface TreeRow {
  item: TreeItem;
  depth: number;
  /** Parent shown (null at the root). */
  parentId: string | null;
}

export function visibleRows(tree: TreeItem[], expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (list: TreeItem[], depth: number, parentId: string | null): void => {
    for (const item of list) {
      rows.push({ item, depth, parentId });
      if (item.node.kind === "folder" && expanded.has(item.node.id)) walk(item.children, depth + 1, item.node.id);
    }
  };
  walk(tree, 0, null);
  return rows;
}

/** Every id below `id` (not including it). */
export function descendantIds(tree: TreeItem[], id: string): string[] {
  const item = findItem(tree, id);
  const out: string[] = [];
  const walk = (list: TreeItem[]): void => {
    for (const c of list) {
      out.push(c.node.id);
      walk(c.children);
    }
  };
  if (item) walk(item.children);
  return out;
}

export function findItem(tree: TreeItem[], id: string): TreeItem | null {
  for (const item of tree) {
    if (item.node.id === id) return item;
    const hit = findItem(item.children, id);
    if (hit) return hit;
  }
  return null;
}

/** The chain of folders above a node, root first (for a breadcrumb). */
export function ancestors(nodes: NoteNode[], id: string, spaceId?: string): NoteNode[] {
  const parents = effectiveParents(nodes, spaceId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: NoteNode[] = [];
  let cur = parents.get(id) ?? null;
  while (cur && out.length < 64) {
    const n = byId.get(cur);
    if (!n) break;
    out.unshift(n);
    cur = parents.get(cur) ?? null;
  }
  return out;
}

/** An `order` between two siblings' (either may be missing: the start or the end of the list). */
export function orderBetween(prev: number | undefined, next: number | undefined): number {
  if (prev !== undefined && next !== undefined) return prev === next ? prev : (prev + next) / 2;
  if (prev !== undefined) return prev + 1;
  if (next !== undefined) return next - 1;
  return 1;
}

/** The children shown under a parent (null = root), sorted. */
export function childrenOf(tree: TreeItem[], parentId: string | null): TreeItem[] {
  if (parentId === null) return tree;
  return findItem(tree, parentId)?.children ?? [];
}

export type DropPosition = "before" | "after" | "inside";

/**
 * Where a dragged node lands when dropped on `targetId`: before/after it (as its sibling), or inside it (a folder:
 * at the end). Null when the move is impossible (onto itself or into its own subtree) or changes nothing.
 */
export function computeMove(
  tree: TreeItem[],
  dragId: string,
  targetId: string,
  position: DropPosition,
): { parentId: string | null; order: number } | null {
  if (dragId === targetId) return null;
  const drag = findItem(tree, dragId);
  const target = findItem(tree, targetId);
  if (!drag || !target) return null;
  if (descendantIds(tree, dragId).includes(targetId)) return null;
  if (position === "inside") {
    if (target.node.kind !== "folder") return null;
    const kids = target.children.filter((c) => c.node.id !== dragId);
    if (target.children.at(-1)?.node.id === dragId) return null; // already last in it
    return { parentId: targetId, order: orderBetween(kids.at(-1)?.node.order, undefined) };
  }
  const parentId = parentOfIn(tree, targetId);
  const siblings = childrenOf(tree, parentId).filter((c) => c.node.id !== dragId);
  const at = siblings.findIndex((c) => c.node.id === targetId);
  const prev = position === "before" ? siblings[at - 1] : siblings[at];
  const next = position === "before" ? siblings[at] : siblings[at + 1];
  // Dropped where it already is.
  const all = childrenOf(tree, parentId);
  const cur = all.findIndex((c) => c.node.id === dragId);
  if (cur >= 0) {
    const before = all[cur - 1]?.node.id;
    const after = all[cur + 1]?.node.id;
    if ((position === "before" && after === targetId) || (position === "after" && before === targetId)) return null;
  }
  return { parentId, order: orderBetween(prev?.node.order, next?.node.order) };
}

/** The parent a node is shown under in the built tree. */
export function parentOfIn(tree: TreeItem[], id: string): string | null {
  const walk = (list: TreeItem[], parent: string | null): string | null | undefined => {
    for (const i of list) {
      if (i.node.id === id) return parent;
      const r = walk(i.children, i.node.id);
      if (r !== undefined) return r;
    }
    return undefined;
  };
  return walk(tree, null) ?? null;
}
