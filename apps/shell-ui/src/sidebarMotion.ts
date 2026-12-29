/**
 * The sidebar's motion, as SwiftUI animates it on macOS (macos/Sources/Melon/UI/SidebarView.swift): rows glide to their
 * new places (spring .32/.82, :835), rows that appear fade in, an opened folder's children fade and slide down from the
 * top (0.18s, :662,785), the active-tab pill slides from the old row to the new one (spring .28/.86, :2594), a Space
 * switch slides the old Space's contents out and the new in (spring .34/.92, :200-212) while the background cross-fades
 * (0.42s ease-in-out, ChromeLook.swift:407-470). Springs are the design tokens' `linear()` samplings. Everything is off
 * under Reduce Motion (Accessibility.swift:31-36).
 */
import { useLayoutEffect, useRef, type RefObject } from "react";
import { isRTL } from "./direction.js";

export const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A motion token: its duration (ms) and easing, read from tokens.css. */
export function motion(name: string): { duration: number; easing: string } {
  const css = getComputedStyle(document.documentElement);
  const duration = parseFloat(css.getPropertyValue(`--m-motion-${name}-duration`)) || 200;
  const easing = css.getPropertyValue(`--m-motion-${name}-easing`).trim() || "ease-out";
  return { duration, easing };
}

const EASE_OUT = "cubic-bezier(0, 0, 0.58, 1)";

/**
 * Where an element sits in its scrolling container's content (unaffected by scrolling), with its layout place apart from
 * `shift`: the translation an animation in flight puts on it. Measuring a row mid-glide as if that were its place made
 * every render during a glide start another from the wrong spot, so the rows jittered in all directions.
 */
function place(el: HTMLElement, box: HTMLElement) {
  const r = el.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  const t = getComputedStyle(el).transform;
  const shift = t && t !== "none" ? new DOMMatrixReadOnly(t).m42 : 0;
  return { top: r.top - b.top + box.scrollTop - shift, left: r.left - b.left, width: r.width, height: r.height, shift };
}

/**
 * Animates the `[data-motion]` rows of `box` between renders: moved rows glide, new rows fade in (`data-enter="drop"`:
 * also slide down from the top), removed rows fade out where they were. `epoch` changing (a Space switch) skips a pass.
 */
export function useListMotion(box: RefObject<HTMLElement | null>, epoch: string) {
  const last = useRef<{ epoch: string; rows: Map<string, { el: HTMLElement; top: number; left: number; width: number; height: number; shift: number }> }>({
    epoch,
    rows: new Map(),
  });
  const laidOut = useRef("");
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // Not the rows fading out in `.sb-ghosts`: counting those made each one, once gone, a removed row to fade out again.
    const found = [...el.querySelectorAll<HTMLElement>("[data-motion]")].filter((row) => !row.closest(".sb-ghosts"));
    // Measuring every row is what costs, and most redraws move none (a drop bar following a dragged tab, a title
    // loading): only when the rows, their order or the list's size changed.
    const layout = `${epoch} ${el.scrollHeight} ${el.clientWidth} ${found.map((row) => row.dataset.motion).join()}`;
    if (layout === laidOut.current && found.every((row) => last.current.rows.get(row.dataset.motion!)?.el === row)) return;
    laidOut.current = layout;
    const rows = new Map<string, { el: HTMLElement; top: number; left: number; width: number; height: number; shift: number }>();
    for (const row of found) rows.set(row.dataset.motion!, { el: row, ...place(row, el) });
    const before = last.current;
    last.current = { epoch, rows };
    if (before.epoch !== epoch || reduceMotion() || !before.rows.size) return;
    const list = motion("spring-list");
    const ghosts = el.querySelector<HTMLElement>(":scope > .sb-ghosts");
    for (const [key, now] of rows) {
      const was = before.rows.get(key);
      if (!was) {
        if (now.el.dataset.enter === "drop") {
          now.el.animate([{ opacity: 0, transform: `translateY(${-now.height}px)` }, { opacity: 1, transform: "none" }], {
            duration: 180,
            easing: EASE_OUT,
          });
        } else {
          now.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: list.duration, easing: list.easing });
        }
        continue;
      }
      // From where it is drawn now (its place plus a glide in flight) to where it belongs.
      const dy = was.top + was.shift - now.top;
      // A glide in flight toward the same place is left to finish.
      if (Math.abs(was.top - now.top) > 0.5) {
        now.el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], list);
      }
    }
    if (!ghosts) return;
    for (const [key, was] of before.rows) {
      if (rows.has(key) || was.el.isConnected) continue;
      // The row React removed, shown once more where it was while it fades out.
      const ghost = was.el;
      ghost.style.position = "absolute";
      ghost.style.top = `${was.top + was.shift}px`;
      ghost.style.left = `${was.left}px`;
      ghost.style.width = `${was.width}px`;
      ghost.style.height = `${was.height}px`;
      ghost.style.pointerEvents = "none";
      ghost.style.margin = "0";
      ghosts.appendChild(ghost);
      const drop = ghost.dataset.enter === "drop";
      ghost
        .animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: drop ? `translateY(${-was.height}px)` : "none" }], {
          duration: 180,
          easing: EASE_OUT,
          fill: "forwards",
        })
        .finished.then(() => ghost.remove(), () => ghost.remove());
    }
  });
}

/** The active pill slides from the row it was on to the new one (matchedGeometryEffect, spring .28/.86). */
export function usePillSlide(box: RefObject<HTMLElement | null>, active: string | undefined, epoch: string) {
  const last = useRef<{ active?: string; epoch: string; top: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    const pill = el?.querySelector<HTMLElement>(".sb-pill");
    const now = pill && el ? place(pill, el) : undefined;
    const before = last.current;
    last.current = now ? { active, epoch, top: now.top, height: now.height } : { active, epoch, top: 0, height: 0 };
    if (!pill || !now || !before || before.epoch !== epoch || before.active === active || !before.height || reduceMotion()) return;
    const spring = motion("spring-pill");
    pill.animate(
      [
        { transform: `translateY(${before.top - now.top}px)`, height: `${before.height}px` },
        { transform: "none", height: `${now.height}px` },
      ],
      spring,
    );
  });
}

/**
 * The Space switch: the old Space's contents, copied just before the switch, slide out toward where the old Space is in
 * the switcher while the new ones slide in from the other side, both fading (spring .34/.92).
 */
export function slideSpace(pane: HTMLElement, old: HTMLElement, forward: boolean) {
  if (reduceMotion()) return;
  const { duration, easing } = motion("spring-space-switch");
  const width = pane.getBoundingClientRect().width;
  const host = pane.parentElement!;
  old.classList.add("sb-space-ghost");
  old.style.top = `${pane.offsetTop}px`;
  old.style.left = `${pane.offsetLeft}px`;
  old.style.width = `${pane.offsetWidth}px`;
  old.style.height = `${pane.offsetHeight}px`;
  host.appendChild(old);
  const out = forward !== isRTL() ? -width : width;
  old.animate([{ transform: "none", opacity: 1 }, { transform: `translateX(${out}px)`, opacity: 0 }], { duration, easing, fill: "forwards" })
    .finished.then(() => old.remove(), () => old.remove());
  pane.animate([{ transform: `translateX(${-out}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], { duration, easing });
}

/** The window's background cross-fades to the new Space's (0.42s ease-in-out), drawn over by the old one fading out. */
export function crossFadeBackground(shell: HTMLElement, oldSurface: string) {
  if (reduceMotion() || !oldSurface) return;
  const { duration, easing } = motion("background-crossfade");
  const layer = document.createElement("div");
  layer.className = "bg-fade";
  layer.style.background = oldSurface;
  shell.insertBefore(layer, shell.firstChild);
  layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing, fill: "forwards" }).finished.then(
    () => layer.remove(),
    () => layer.remove(),
  );
}

/**
 * The Favorites grid's tiles glide to new cells (both axes) when their order changes: spring(.3, .82) while a drag
 * previews a reorder, spring(.3, .86) when the preview ends (SidebarView.swift:2900,2934).
 */
export function useGridMotion(box: RefObject<HTMLElement | null>, order: string, settling: boolean) {
  const last = useRef(new Map<string, DOMRect>());
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const now = new Map<string, DOMRect>();
    for (const cell of el.querySelectorAll<HTMLElement>("[data-cell]")) now.set(cell.dataset.cell!, cell.getBoundingClientRect());
    const before = last.current;
    last.current = now;
    if (reduceMotion() || !before.size) return;
    const spring = motion(settling ? "spring" : "spring-session");
    for (const cell of el.querySelectorAll<HTMLElement>("[data-cell]")) {
      const was = before.get(cell.dataset.cell!);
      const is = now.get(cell.dataset.cell!);
      if (!was || !is) continue;
      const dx = was.left - is.left;
      const dy = was.top - is.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      cell.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], spring);
    }
  }, [order]);
}
