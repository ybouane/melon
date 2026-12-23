/**
 * Running timers without re-renders (T3 `apps/web/src/lib/tickTextContent.ts`): one shared one-second tick, and a ref
 * callback that writes `format(now)` into a node's textContent. A ticking "Working for 1m 05s" never re-renders the
 * timeline or the composer around it.
 */
type Listener = () => void;

export interface Ticker {
  subscribe(fn: Listener): () => void;
  /** Listeners now (tests). */
  size(): number;
}

/** A timer that stops while the page is hidden, and ticks at once when it comes back. */
export const whileVisible = {
  set(fn: () => void, ms: number): () => void {
    let timer: ReturnType<typeof setInterval> | null = null;
    const look = (): void => {
      if (document.visibilityState === "hidden") {
        if (timer) clearInterval(timer);
        timer = null;
      } else if (!timer) {
        timer = setInterval(fn, ms);
        fn();
      }
    };
    document.addEventListener("visibilitychange", look);
    if (document.visibilityState !== "hidden") timer = setInterval(fn, ms);
    return () => {
      document.removeEventListener("visibilitychange", look);
      if (timer) clearInterval(timer);
      timer = null;
    };
  },
  clear: (stop: unknown): void => (stop as () => void)(),
};

/** A tick that runs only while someone listens. `schedule` is injectable for tests. */
export function createTicker(
  periodMs = 1000,
  schedule: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void } = whileVisible,
): Ticker {
  const listeners = new Set<Listener>();
  let handle: unknown = null;
  return {
    subscribe(fn) {
      listeners.add(fn);
      if (handle == null) handle = schedule.set(() => listeners.forEach((l) => l()), periodMs);
      return () => {
        listeners.delete(fn);
        if (!listeners.size && handle != null) {
          schedule.clear(handle);
          handle = null;
        }
      };
    },
    size: () => listeners.size,
  };
}

export const secondTick = createTicker(1000);

/**
 * A ref callback that keeps `node.textContent = format(Date.now())`, re-written on the shared tick while `live`.
 * React calls the returned cleanup when the node goes (React 19); on React 18 the ref is called with null, which we
 * handle by keeping the unsubscribe on the node.
 */
export function tickTextContent(
  format: (nowMs: number) => string,
  live: boolean,
  ticker: Ticker = secondTick,
  now: () => number = Date.now,
) {
  return (node: (HTMLElement & { __tickOff?: () => void }) | null): void => {
    if (!node) return;
    node.__tickOff?.();
    node.__tickOff = undefined;
    const write = (): void => {
      if (!node.isConnected && node.__tickOff) {
        node.__tickOff();
        node.__tickOff = undefined;
        return;
      }
      const text = format(now());
      if (node.textContent !== text) node.textContent = text;
    };
    write();
    if (live) node.__tickOff = ticker.subscribe(write);
  };
}
