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
  state: ThreadState;
  /** Live command output for an item: the ring buffer first, then chunks until it completes. */
  subscribeOutput: (itemId: string, onChunk: (chunk: string) => void) => () => void;
  /** Load older turns (§11.2). */
  loadEarlier: () => void;
  /** A page of older turns is on its way. */
  loadingEarlier: boolean;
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
  const threadRef = useRef(threadId);
  threadRef.current = threadId;
  const sub = client.subscriberId;

  const subscribe = useCallback(
    async (afterSeq?: number) => {
      const id = threadRef.current as AgentRunId | null;
      if (!id || v2Known === false) return;
      try {
        const result = (await client.call("agents.subscribe", {
          threadId: id,
          subscriberId: sub,
          ...(afterSeq ? { afterSeq } : {}),
        })) as ThreadSubscribeResult | null;
        if (threadRef.current !== id || !result || typeof result !== "object" || !("kind" in result)) return;
        v2Known = true;
        setMode("v2");
        dispatch({ kind: "subscribe", result: result as never });
        ready.current = true;
        // A replay doesn't carry the shared draft: ask for it (a snapshot has it).
        if (result.kind === "replay")
          void (client.call as unknown as AnyCall)("agents.draft", { threadId: id })
            .then((d) => {
              if (threadRef.current === id) dispatch({ kind: "draft", draft: (d as never) ?? null });
            })
            .catch(() => {});
        // What arrived while the snapshot was on its way: the seq dedupe drops what it already covers.
        for (const a of buffer.current.splice(0)) dispatch(a);
      } catch (e) {
        if (isUnknownMethod(e)) {
          v2Known = false;
          setMode("legacy");
        }
        // Other errors (the Core restarting, a remote link swapping routes): the next reconnect or focus retries.
      }
    },
    [client, sub],
  );

  // A new thread: start over.
  useEffect(() => {
    ready.current = false;
    buffer.current = [];
    dispatch({
      kind: "subscribe",
      result: { kind: "snapshot", seq: 0, thread: { threadId: threadId ?? "" } as never, turns: [], items: [] },
    });
    if (!threadId) return;
    void subscribe();
    return () => {
      if (v2Known)
        void client.call("agents.unsubscribe", { threadId: threadId as AgentRunId, subscriberId: sub }).catch(() => {});
    };
  }, [threadId, subscribe, client, sub]);

  useEffect(() => {
    const route = (action: Parameters<typeof reduceThread>[1]): void => {
      if (!ready.current) buffer.current.push(action);
      else dispatch(action);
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
    return () => offs.forEach((off) => off());
  }, [client, subscribe]);

  // Back online, or back to the front: replay what was missed.
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current && ready.current) void subscribe(seqRef.current);
    wasConnected.current = connected;
  }, [connected, subscribe]);
  useEffect(() => {
    const onFront = (): void => {
      if (document.visibilityState === "visible" && ready.current) void subscribe(seqRef.current);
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
        dryCursor.current = before; // tried; the next scroll after a change retries
      })
      .finally(() => {
        loadingRef.current = false;
        setLoadingEarlier(false);
      });
  }, [client, mode]);

  return { mode: mode === "pending" && v2Known === false ? "legacy" : mode, state, subscribeOutput, loadEarlier, loadingEarlier };
}
