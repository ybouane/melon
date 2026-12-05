/**
 * Order of the sidebar's Favorites grid and Pinned section, and where drops land. Port of
 * macos/Sources/Melon/Browser/{FavoritesOrder,PinnedOrder}.swift; ids are opaque strings and nothing is mutated.
 */

/**
 * `all` with a group's members put in `order`, in the slots the group already holds. Members `order` leaves out follow
 * in their old order; ids that are not members are ignored.
 */
export function placingInGroup(
  order: readonly string[],
  all: readonly string[],
  members: ReadonlySet<string>,
): string[] {
  const listed = [...new Set(order.filter((id) => members.has(id)))];
  const seen = new Set(listed);
  const next = [...listed, ...all.filter((id) => members.has(id) && !seen.has(id))];
  let i = 0;
  return all.map((id) => (members.has(id) ? next[i++]! : id));
}

/** `all` with `id` moved up to just after the last other member of its group; unchanged if there is none or it is later. */
export function appendingToGroup(id: string, all: readonly string[], members: ReadonlySet<string>): string[] {
  let last = -1;
  all.forEach((other, i) => {
    if (other !== id && members.has(other)) last = i;
  });
  const from = all.indexOf(id);
  if (last < 0 || from < 0 || from > last) return [...all];
  const out = [...all];
  out.splice(from, 1);
  out.splice(last, 0, id);
  return out;
}

/** The model's order under a drag preview: closed tabs drop out, new ones follow the previewed ones. */
export function shownOrder(model: readonly string[], preview?: readonly string[]): string[] {
  if (!preview) return [...model];
  const here = new Set(model);
  const kept = preview.filter((id) => here.has(id));
  const keptSet = new Set(kept);
  return [...kept, ...model.filter((id) => !keptSet.has(id))];
}

/**
 * Re-sorts by synced positions within groups only: ids with a position take the slots such ids of their group hold,
 * in position order, ties by `tie` (the record id, so every device agrees).
 */
export function sortedInGroups(
  ids: readonly string[],
  group: (id: string) => string,
  value: (id: string) => number | undefined,
  tie: (id: string) => string,
): string[] {
  const slots = new Map<string, number[]>();
  ids.forEach((id, i) => {
    if (value(id) === undefined) return;
    const key = group(id);
    slots.set(key, [...(slots.get(key) ?? []), i]);
  });
  const out = [...ids];
  for (const held of slots.values()) {
    const ranked = held
      .map((i) => ids[i]!)
      .sort((a, b) => value(a)! - value(b)! || (tie(a) < tie(b) ? -1 : tie(a) > tie(b) ? 1 : 0));
    held.forEach((slot, i) => (out[slot] = ranked[i]!));
  }
  return out;
}

/**
 * A Favorite dragged over `target`: the id it moves before (null: the end), or undefined when nothing moves. Moving
 * forward lands after the target, moving back before it, so two tiles never ping-pong.
 */
export function liveMove(dragged: string, target: string, order: readonly string[]): string | null | undefined {
  const from = order.indexOf(dragged);
  const to = order.indexOf(target);
  if (dragged === target || from < 0 || to < 0) return undefined;
  return from < to ? (order[to + 1] ?? null) : target;
}

/** `order` while `dragged` hovers `target`. */
export function hovering(dragged: string, target: string, order: readonly string[]): string[] {
  const before = liveMove(dragged, target, order);
  if (before === undefined) return [...order];
  const line = order.filter((id) => id !== dragged);
  const at = before === null ? -1 : line.indexOf(before);
  line.splice(at < 0 ? line.length : at, 0, dragged);
  return line;
}

/** The id a drop on `target` goes before (undefined: the end), skipping the ids being moved. */
export function dropBefore(
  target: string,
  after: boolean,
  order: readonly string[],
  moving: ReadonlySet<string>,
): string | undefined {
  if (!after && !moving.has(target)) return target;
  const i = order.indexOf(target);
  return i < 0 ? undefined : order.slice(i + 1).find((id) => !moving.has(id));
}

/** The Favorites grid: equal cells filling it with no gaps, so the tile under the pointer is arithmetic. */
export interface Grid {
  columns: number;
  count: number;
  width: number;
  rowHeight: number;
}

function cell(grid: Grid, x: number, y: number) {
  const width = grid.columns > 0 ? grid.width / grid.columns : 0;
  if (!(grid.count > 0 && width > 0 && grid.rowHeight > 0)) return undefined;
  const column = Math.min(grid.columns - 1, Math.max(0, Math.floor(x / width)));
  const row = Math.max(0, Math.floor(y / grid.rowHeight));
  const raw = row * grid.columns + column;
  return { width, raw, index: Math.min(grid.count - 1, raw) };
}

export function gridIndex(grid: Grid, x: number, y: number): number | undefined {
  return cell(grid, x, y)?.index;
}

/** Whether a drop at this point goes after its tile (its right half, or past the last tile). */
export function gridAfter(grid: Grid, x: number, y: number): boolean {
  const at = cell(grid, x, y);
  if (!at) return false;
  return at.raw > at.index || x - (at.index % grid.columns) * at.width >= at.width / 2;
}

export interface PinnedItem {
  kind: "folder" | "tab";
  id: string;
}

/**
 * A container's children in shown order. Pinned folders and tabs mix: `order` ranks ids; unlisted ones follow,
 * folders before tabs, each in list order.
 */
export function pinnedChildren(
  folders: readonly string[],
  tabs: readonly string[],
  order: readonly string[],
): PinnedItem[] {
  const rank = new Map<string, number>();
  order.forEach((id, i) => rank.has(id) || rank.set(id, i));
  const at = (item: PinnedItem) => rank.get(item.id) ?? Number.MAX_SAFE_INTEGER;
  return [
    ...folders.map((id): PinnedItem => ({ kind: "folder", id })),
    ...tabs.map((id): PinnedItem => ({ kind: "tab", id })),
  ].sort((a, b) => at(a) - at(b));
}

/** `order` after putting `ids` among a container's shown `siblings`, before `before` or last. */
export function pinnedPlacing(
  ids: readonly string[],
  siblings: readonly string[],
  before: string | undefined,
  order: readonly string[],
): string[] {
  const moving = new Set(ids);
  const line = siblings.filter((id) => !moving.has(id));
  const at = before === undefined ? -1 : line.indexOf(before);
  line.splice(at < 0 ? line.length : at, 0, ...ids);
  const moved = new Set(line);
  return [...order.filter((id) => !moved.has(id)), ...line];
}

/**
 * `current` with the `fresh` ids put where `source` (another browser's order) has them: after the nearest id before it
 * there that is already in the line, else before the nearest one after it, else at the end.
 */
export function adopting(source: readonly string[], fresh: ReadonlySet<string>, current: readonly string[]): string[] {
  const present = new Set(current);
  const line = current.filter((id) => !fresh.has(id));
  const placed = new Set(line);
  source.forEach((id, i) => {
    if (!fresh.has(id) || !present.has(id) || placed.has(id)) return;
    let at = line.length;
    const before = source
      .slice(0, i)
      .reverse()
      .find((other) => placed.has(other));
    const after = source.slice(i + 1).find((other) => placed.has(other));
    if (before !== undefined) at = line.indexOf(before) + 1;
    else if (after !== undefined) at = line.indexOf(after);
    line.splice(at, 0, id);
    placed.add(id);
  });
  return [...line, ...current.filter((id) => !placed.has(id))];
}

/** `order` re-sorted where synced positions are known; positioned ids it lacks join at the end first. */
export function mergingPositions(positions: ReadonlyMap<string, number>, order: readonly string[]): string[] {
  const known = new Set(order);
  const added = [...positions].sort((a, b) => a[1] - b[1]).flatMap(([id]) => (known.has(id) ? [] : [id]));
  return sortedInGroups(
    [...order, ...added],
    () => "",
    (id) => positions.get(id),
    () => "",
  );
}

export type DropZone = "before" | "middle" | "after";

/** From the pointer's height in a sidebar row. With a middle band (split, or into a folder) the edges are thirds-ish. */
export function dropZone(y: number, height: number, hasMiddle: boolean, edge = 0.3): DropZone {
  if (!(height > 1)) return "before";
  if (!hasMiddle) return y < height / 2 ? "before" : "after";
  return y < height * edge ? "before" : y > height * (1 - edge) ? "after" : "middle";
}

/** An open folder with tabs has no "into" band: its lower half leads to the top of those tabs. */
export const folderTakesMiddle = (open: boolean, hasChildren: boolean): boolean => !(open && hasChildren);
