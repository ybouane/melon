// Where a dragged tab would land. It changes on every row the pointer crosses, so it lives outside the sidebar's state:
// only the drop marks read it, and a long list isn't redrawn for each step of a drag.
import { useState, useSyncExternalStore } from "react";
import type { Zone } from "./Sidebar";

export type Over = { key: string; zone: Zone | "into"; depth: number; leading?: boolean } | null;

export interface DropStore {
  /** Like a `useState` setter: handing back the same value changes nothing. */
  set(next: Over | ((now: Over) => Over)): void;
  get(): Over;
  subscribe(listener: () => void): () => void;
}

function createDropStore(): DropStore {
  let value: Over = null;
  const listeners = new Set<() => void>();
  return {
    set(next) {
      const now = typeof next === "function" ? next(value) : next;
      if (now === value) return;
      value = now;
      listeners.forEach((l) => l());
    },
    get: () => value,
    subscribe: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
}

export const useDropStore = () => useState(createDropStore)[0];

/** `pick` must return a string (or null): the mark redraws only when its own answer changes. */
const useDrop = (store: DropStore, pick: (over: Over) => string | null) => useSyncExternalStore(store.subscribe, () => pick(store.get()));

/** The insertion bar above or below `target`: white, with a dot, indented to where the item lands. */
export function DropBar({ store, target, where }: { store: DropStore; target: string; where: "top" | "bottom" }) {
  const depth = useDrop(store, (o) => (o?.key === target && o.zone === (where === "top" ? "before" : "after") ? String(o.depth) : null));
  return depth === null ? null : <i className={`sb-dropbar ${where}`} style={{ "--depth": Number(depth) } as React.CSSProperties} />;
}

/** The half of the row a tab dropped on its middle takes in the split. */
export function DropSplit({ store, target }: { store: DropStore; target: string }) {
  const side = useDrop(store, (o) => (o?.key === target && o.zone === "middle" ? (o.leading ? " leading" : "") : null));
  return side === null ? null : <i className={`sb-splithint${side}`} />;
}

/** A mark while `target` is the drop target at all (the divider, New Tab, the end of the list). */
export function DropMark({ store, target, className }: { store: DropStore; target: string; className: string }) {
  const on = useDrop(store, (o) => (o?.key === target ? "" : null));
  return on === null ? null : <i className={className} />;
}

/** The zone of `target` being dropped on, as an empty child its parent is styled by (`:has`). */
export function DropZone({ store, target }: { store: DropStore; target: string }) {
  const zone = useDrop(store, (o) => (o?.key === target ? o.zone : null));
  return zone === null ? null : <i className={`sb-drop-${zone}`} hidden />;
}
