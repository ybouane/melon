/**
 * The pane's link to a v2 Core's thread stream (docs/AGENT-SESSIONS.md §11): `agents.subscribe` (with this client's
 * downlink id) for a snapshot or a replay, then `agent.thread` events and `agent.live` frames; a resubscribe with
 * `afterSeq` after a reconnect or when the tab comes back, and from scratch on `agent.resync`; a refetch of items whose
 * streamed text had a gap; the command-output side channel.
 *
 * On a Core without `agents.subscribe` (today's), `mode` becomes "legacy" once and the pane keeps folding the legacy
 * event log (legacy.ts). Nothing here throws at the pane.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { MelonClient } from "@melon/client";
import type { AgentRunId } from "@melon/types";
import { emptyThreadState, isUnknownMethod, reduceThread, type ThreadState } from "./threadClient.js";
import { newCommandId, type ThreadItem, type ThreadSubscribeResult } from "./threadTypes.js";
import { dropCachedThread, loadCachedThread, saveCachedThread } from "./threadCache.js";
import { isTurnActive, liveSubagents } from "./presentation.js";

/** The view shows work going on: a turn running, or a subagent or background task in the bar. */
const viewLooksBusy = (s: ThreadState): boolean =>
  Object.values(s.turns).some((t) => t.status !== "queued" && isTurnActive(t)) || liveSubagents(s).length > 0;

/** Whether this Core speaks v2, learned once per page. */
let v2Known: boolean | null = null;
export const coreSpeaksV2 = (): boolean | null => v2Known;
/** Tests / fixtures. */
export const setCoreSpeaksV2 = (v: boolean | null): void => {
  v2Known = v;
};

type AnyCall = (method: string, params: unknown) => Promise<unknown>;

/** A mutating thread call with its idempotency key (§12); typed loosely so the pane also builds against older protocols. */
export const v2command = <T = unknown>(
  client: MelonClient,
  method: string,
  params: Record<string, unknown>,
): Promise<T> => (client.call as unknown as AnyCall)(method, { commandId: newCommandId(), ...params }) as Promise<T>;

export interface ThreadSubscription {
  mode: "pending" | "v2" | "legacy";
  /** Where the open thread's view stands: its first snapshot is on the way, it is live, or the last try failed (and
   *  another is scheduled). */
  status: "idle" | "loading" | "live" | "error";
  /** The last subscribe failure, while `status` is "error". */
  error: string | null;
  /** Try again now (the retry button). */
  retry: () => void;
  state: ThreadState;
  /** Live command output for an item: the ring buffer first, then chunks until it completes. */
  subscribeOutput: (itemId: string, onChunk: (chunk: string) => void) => () => void;
  /** Load older turns (§11.2). */
  loadEarlier: () => void;
  /** A page of older turns is on its way. */
  loadingEarlier: boolean;
  /** What shows is the copy kept from last time; the Core hasn't brought it up to date yet. */
  cached: boolean;
}

export function useThreadSubscription(
  client: MelonClient,
  threadId: string | null,
  connected: boolean,
): ThreadSubscription {
  const [state, dispatch] = useReducer(reduceThread, undefined, emptyThreadState);
  const [mode, setMode] = useState<ThreadSubscription["mode"]>(v2Known === false ? "legacy" : "pending");
  const seqRef = useRef(0);
  seqRef.current = state.seq;
  const ready = useRef(false);
  const buffer = useRef<Array<Parameters<typeof reduceThread>[1]>>([]);
  /** The latest live events (and the newest live frame, with when it came): a subscribe reply travels on another channel
   *  than the events, so a snapshot can land AFTER events newer than it were applied, and would wipe them; they're
   *  dispatched again after it (the seq dedupe drops what the snapshot covers). */
  const recent = useRef<Array<Parameters<typeof reduceThread>[1]>>([]);
  const lastLive = useRef<{ action: Parameters<typeof reduceThread>[1]; at: number } | null>(null);
  /** When the last event or live frame for this thread came in, and the highest seq routed so far (applied or queued). */
  const lastHeard = useRef(performance.now());
  const routedSeq = useRef(0);
  /** A catch-up (replay from the seq we hold) is already on its way. */
  const catchingUp = useRef(false);
  /** Numbers each subscribe, so an older one answering late can't roll the view back. */
  const subGen = useRef(0);
  const threadRef = useRef(threadId);
  threadRef.current = threadId;
  const sub = client.subscriberId;
  const [status, setStatus] = useState<ThreadSubscription["status"]>(threadId ? "loading" : "idle");
  const [error, setError] = useState<string | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The view started from the kept copy (threadCache.ts). */
  const restored = useRef(false);
  const [cached, setCached] = useState(false);
  const attempts = useRef(0);
  const clearRetry = (): void => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
  };

  const subscribe = useCallback(
    async (afterSeq?: number): Promise<void> => {
      const id = threadRef.current as AgentRunId | null;
      if (!id || v2Known === false) return;
      clearRetry();
      const my = ++subGen.current;
      const startedAt = performance.now();
      try {
        const result = (await client.call("agents.subscribe", {
          threadId: id,
          subscriberId: sub,
          ...(afterSeq ? { afterSeq } : {}),
        })) as ThreadSubscribeResult | null;
        if (my !== subGen.current || threadRef.current !== id || !result || typeof result !== "object" || !("kind" in result))
          return;
        v2Known = true;
        setMode("v2");
        dispatch({ kind: "subscribe", result: result as never });
        // Events (and a live frame) that came in while the reply was on its way, which a snapshot just replaced.
        const again = recent.current.slice();
        if (lastLive.current && lastLive.current.at >= startedAt) again.push(lastLive.current.action);
        if (again.length) dispatch({ kind: "batch", actions: again });
        ready.current = true;
        attempts.current = 0;
        setCached(false);
        setStatus("live");
        setError(null);
        // A replay doesn't carry the shared draft: ask for it (a snapshot has it).
        if (result.kind === "replay")
          void (client.call as unknown as AnyCall)("agents.draft", { threadId: id })
            .then((d) => {
              if (threadRef.current === id) dispatch({ kind: "draft", draft: (d as never) ?? null });
            })
            .catch(() => {});
        // What arrived while the snapshot was on its way: the seq dedupe drops what it already covers.
        const held = buffer.current.splice(0);
        if (held.length) dispatch({ kind: "batch", actions: held });
      } catch (e) {
        if (threadRef.current !== id) return;
        if (isUnknownMethod(e)) {
          v2Known = false;
          setMode("legacy");
          setStatus("live");
          return;
        }
        // The Core restarting, a server still connecting, a remote link swapping routes: say so and try again with a
        // growing pause (T3 retries its thread stream the same way). A replay that failed retries as a snapshot.
        setError(e instanceof Error ? e.message : String(e));
        setStatus(ready.current ? "live" : "error");
        const wait = Math.min(15_000, 800 * 2 ** attempts.current++);
        retryTimer.current = setTimeout(() => {
          if (threadRef.current === id) void subscribe(ready.current || restored.current ? seqRef.current : undefined);
        }, wait);
      }
    },
    [client, sub],
  );

  // A new thread: start over.
  useEffect(() => {
    ready.current = false;
    routedSeq.current = 0;
    buffer.current = [];
    recent.current = [];
    lastLive.current = null;
    dispatch({
      kind: "subscribe",
      result: { kind: "snapshot", seq: 0, thread: { threadId: threadId ?? "" } as never, turns: [], items: [] },
    });
    clearRetry();
    attempts.current = 0;
    setError(null);
    setStatus(threadId ? "loading" : "idle");
    restored.current = false;
    setCached(false);
    if (!threadId) return;
    // Paint the copy kept from last time (if any) at once, then ask only for what changed since it.
    let gone = false;
    void (v2Known === false ? Promise.resolve(null) : loadCachedThread(threadId)).then((kept) => {
      if (gone || threadRef.current !== threadId || ready.current) return;
      if (kept && kept.thread?.threadId === threadId) {
        dispatch({ kind: "restore", state: kept });
        restored.current = true;
        setCached(true);
        // Only a Core that speaks v2 wrote it: show it as a v2 view now (a Core that turns out not to falls back).
        setMode("v2");
        void subscribe(kept.seq);
      } else void subscribe();
    });
    return () => {
      gone = true;
      clearRetry();
      if (v2Known)
        void client.call("agents.unsubscribe", { threadId: threadId as AgentRunId, subscriberId: sub }).catch(() => {});
    };
  }, [threadId, subscribe, client, sub]);

  /** Ask for everything after the seq the view holds (a replay; nothing new = a tiny answer), or with `full` for the
   *  whole current state (a snapshot: it also corrects what a dropped update left wrong, which a replay can't). */
  const catchUp = useCallback(
    (full = false): void => {
      if (catchingUp.current || !ready.current || !threadRef.current) return;
      catchingUp.current = true;
      void subscribe(full ? undefined : seqRef.current).finally(() => {
        catchingUp.current = false;
        lastHeard.current = performance.now();
      });
    },
    [subscribe],
  );

  // While the view shows work going on (a running turn, a subagent in the bar), silence is suspicious: a conversation
  // whose updates stopped reaching this view (another Mac showing "Working" long after the turn ended, a subagent
  // "running" for hours) catches up on its own. First the events after what it holds, then, still silent, its whole
  // state, less and less often (20 s, 40 s, … 5 min).
  const looksBusy = !!state.thread?.activeTurnId || viewLooksBusy(state);
  useEffect(() => {
    if (mode !== "v2" || !looksBusy) return;
    lastHeard.current = performance.now();
    let checks = 0;
    let wait = 20_000;
    const t = setInterval(() => {
      if (document.visibilityState !== "visible" || performance.now() - lastHeard.current < wait) return;
      catchUp(checks++ > 0);
      wait = Math.min(300_000, wait * 2);
    }, 5_000);
    return () => clearInterval(t);
  }, [mode, looksBusy, catchUp]);

  useEffect(() => {
    // Live events are applied at most every 33 ms, as one change (as on the phone): a burst of streamed text renders
    // once per frame instead of once per word. The first event after a quiet spell goes at once.
    let pending: Parameters<typeof reduceThread>[1][] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastFlush = 0;
    const flush = (): void => {
      timer = null;
      lastFlush = performance.now();
      const batch = pending;
      pending = [];
      if (batch.length === 1) dispatch(batch[0]!);
      else if (batch.length) dispatch({ kind: "batch", actions: batch });
    };
    const route = (action: Parameters<typeof reduceThread>[1]): void => {
      lastHeard.current = performance.now();
      if (action.kind === "event") {
        // A committed event past the next one: some were lost on the way (a dropped frame, a session that changed under
        // a remote conversation). Catch up from what the view holds instead of going on with a hole in it.
        const have = Math.max(seqRef.current, routedSeq.current);
        if (ready.current && have > 0 && action.seq > have + 1) catchUp();
        routedSeq.current = Math.max(routedSeq.current, action.seq);
        recent.current.push(action);
        if (recent.current.length > 512) recent.current.splice(0, recent.current.length - 512);
      } else if (action.kind === "live") {
        lastLive.current = { action, at: performance.now() };
      }
      if (!ready.current) {
        buffer.current.push(action);
        return;
      }
      pending.push(action);
      if (timer) return;
      const wait = 33 - (performance.now() - lastFlush);
      if (wait <= 0) flush();
      else timer = setTimeout(flush, wait);
    };
    const offs = [
      client.on("agent.thread", (p) => {
        if (p?.threadId === threadRef.current) route({ kind: "event", seq: p.seq, event: p.event });
      }),
      client.on("agent.live", (p) => {
        if (p?.threadId === threadRef.current) route({ kind: "live", frame: p.frame });
      }),
      // The shared composer draft changed (here or on another device).
      (client.on as unknown as (e: string, f: (p: { threadId?: string; text?: string; rev?: number; deviceId?: string }) => void) => () => void)(
        "agent.draft",
        (p) => {
          if (p?.threadId === threadRef.current && typeof p.text === "string" && typeof p.rev === "number")
            route({ kind: "draft", draft: { text: p.text, rev: p.rev, ...(p.deviceId ? { deviceId: p.deviceId } : {}) } });
        },
      ),
      // The Core dropped this subscription (it fell too far behind): start over from a snapshot.
      client.on("agent.resync", (p) => {
        if (p?.threadId !== threadRef.current) return;
        ready.current = false;
        void subscribe();
      }),
    ];
    return () => {
      offs.forEach((off) => off());
      if (timer) clearTimeout(timer);
      flush();
    };
  }, [client, subscribe, catchUp]);

  // Keep the view for next time: shortly after it settles, when the tab goes to the back, and when it switches thread.
  const stateRef = useRef(state);
  stateRef.current = state;
  const keep = useCallback((id: string | null) => {
    const s = stateRef.current;
    if (!id || !ready.current || s.thread?.threadId !== id) return;
    if (s.deleted) void dropCachedThread(id);
    else void saveCachedThread(id, s);
  }, []);
  useEffect(() => {
    if (mode !== "v2" || status !== "live" || !threadId) return;
    const t = setTimeout(() => keep(threadId), 1500);
    return () => clearTimeout(t);
  }, [state, mode, status, threadId, keep]);
  useEffect(() => {
    const onHide = (): void => {
      if (document.visibilityState === "hidden") keep(threadRef.current);
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onHide);
      keep(threadId);
    };
  }, [threadId, keep]);

  // Back online, or back to the front: replay what was missed.
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current && threadRef.current) void subscribe(ready.current || restored.current ? seqRef.current : undefined);
    wasConnected.current = connected;
  }, [connected, subscribe]);
  useEffect(() => {
    const onFront = (): void => {
      if (document.visibilityState === "visible" && threadRef.current) void subscribe(ready.current || restored.current ? seqRef.current : undefined);
    };
    document.addEventListener("visibilitychange", onFront);
    return () => document.removeEventListener("visibilitychange", onFront);
  }, [subscribe]);

  // Streamed text with a hole in it: fetch those items' turns whole.
  const fetching = useRef(new Set<string>());
  const itemsRef = useRef(state.items);
  itemsRef.current = state.items;
  const activeTurn = state.thread?.activeTurnId;
  useEffect(() => {
    const id = threadRef.current as AgentRunId | null;
    const want = state.stale.filter((x) => !fetching.current.has(x));
    if (!id || mode !== "v2" || !want.length) return;
    const turns = new Set(want.map((x) => itemsRef.current[x]?.turnId ?? activeTurn).filter((t): t is string => !!t));
    for (const x of want) fetching.current.add(x);
    void Promise.all(
      [...turns].map((turnId) =>
        client
          .call("agents.items", { threadId: id, turnId })
          .then((items) => items?.length && dispatch({ kind: "items", items: items as ThreadItem[] }))
          .catch(() => {}),
      ),
    ).finally(() => want.forEach((x) => fetching.current.delete(x)));
  }, [state.stale, mode, client, activeTurn]);

  const subscribeOutput = useCallback(
    (itemId: string, onChunk: (chunk: string) => void) => {
      const id = threadRef.current as AgentRunId | null;
      if (!id || mode !== "v2") return () => {};
      let last = -1;
      let live = true;
      const take = (c: { seq: number; chunk: string }): void => {
        if (c.seq <= last) return;
        last = c.seq;
        onChunk(c.chunk);
      };
      const off = client.on("agent.commandOutput", (p) => {
        if (live && p?.threadId === id && p.chunk?.itemId === itemId) take(p.chunk);
      });
      void client
        .call("agents.commandOutput", { threadId: id, itemId, subscriberId: sub })
        .then((r) => {
          if (live) for (const c of r?.chunks ?? []) take(c);
        })
        .catch(() => {});
      return () => {
        live = false;
        off();
      };
    },
    [client, mode, sub],
  );

  // Older history, one page at a time. A page that brings nothing new (an import still writing the history) stops
  // the automatic paging until the thread changes.
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const loadingRef = useRef(false);
  const dryCursor = useRef<string | null>(null);
  const importing = state.thread?.importProgress?.bytesDone;
  useEffect(() => {
    dryCursor.current = null;
  }, [threadId, importing]);
  const cursorRef = useRef(state.historyCursor);
  cursorRef.current = state.historyCursor;
  const loadEarlier = useCallback(() => {
    const id = threadRef.current as AgentRunId | null;
    const before = cursorRef.current;
    if (!id || mode !== "v2" || !before || loadingRef.current || dryCursor.current === before) return;
    loadingRef.current = true;
    setLoadingEarlier(true);
    void client
      .call("agents.historyPage", { threadId: id, before, maxTurns: 10 })
      .then((r) => {
        if (!r || threadRef.current !== id) return;
        if (!(r.turns ?? []).length && !(r.items ?? []).length) dryCursor.current = before;
        dispatch({
          kind: "history",
          turns: r.turns ?? [],
          items: (r.items ?? []) as ThreadItem[],
          requests: r.requests,
          cursor: r.cursor ?? null,
        });
      })
      .catch(() => {
        /* a failed page is tried again on the next scroll to the top */
      })
      .finally(() => {
        loadingRef.current = false;
        setLoadingEarlier(false);
      });
  }, [client, mode]);

  // A turn only partly here (the snapshot carries the newest part of a turn too big for it): the rest comes in at once,
  // so the turn on screen is whole (its steers, its work summary) rather than waiting for a scroll to the top.
  useEffect(() => {
    if (state.historyCursor && /~\d+$/.test(state.historyCursor)) loadEarlier();
  }, [state.historyCursor, loadEarlier]);

  const retry = useCallback(() => {
    attempts.current = 0;
    void subscribe(ready.current || restored.current ? seqRef.current : undefined);
  }, [subscribe]);

  return {
    mode: mode === "pending" && v2Known === false ? "legacy" : mode,
    status,
    error,
    retry,
    state,
    subscribeOutput,
    loadEarlier,
    loadingEarlier,
    cached,
  };
}
