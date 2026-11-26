/**
 * The last view of each recently opened conversation, kept in IndexedDB (T3 keeps a warm thread cache the same way):
 * reopening a tab paints that copy at once, then `agents.subscribe` with its `seq` replays only what changed since, or
 * sends a snapshot when the gap is too big (the Core decides). Live-only state (streamed overlays, tool timers, the live
 * phase) isn't kept: it comes back with the subscription.
 *
 * Best effort throughout: no IndexedDB, a full disk, a blocked open — the pane just loads the way it always did.
 */
import { emptyThreadState, type ThreadState } from "./threadClient.js";

const DB_NAME = "melon-agent-threads";
const STORE = "threads";
/** Conversations kept; the least recently saved go first. */
const MAX_THREADS = 40;
/** A view bigger than this (a long history paged all the way in) is kept as its newest turns that fit. */
const MAX_CHARS = 6 * 1024 * 1024;
/** A cache read slower than this is skipped: the Core's snapshot would be as quick. */
const READ_TIMEOUT_MS = 400;
const VERSION = 1;

interface Entry {
  threadId: string;
  savedAt: number;
  v: number;
  json: string;
}

let dbp: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const s = req.result.createObjectStore(STORE, { keyPath: "threadId" });
        s.createIndex("savedAt", "savedAt");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbp;
}

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });

/** What is kept of a view: the committed state, without the live-only overlays. */
export function cacheable(state: ThreadState): Omit<ThreadState, "appends" | "stale" | "progress" | "live" | "draft"> | null {
  if (!state.thread || !state.seq || state.deleted) return null;
  // The pane's stand-ins for messages still being sent aren't the Core's.
  const turns: ThreadState["turns"] = {};
  for (const [id, t] of Object.entries(state.turns)) if (!id.startsWith("opt:")) turns[id] = t;
  return {
    seq: state.seq,
    thread: state.thread,
    turns,
    items: state.items,
    requests: state.requests,
    historyCursor: state.historyCursor ?? null,
  };
}

/** Parse a kept view back into a state the reducer can carry on from. */
export function restore(json: string): ThreadState | null {
  try {
    const kept = JSON.parse(json) as Partial<ThreadState>;
    if (!kept || typeof kept.seq !== "number" || !kept.thread || !kept.turns || !kept.items) return null;
    return { ...emptyThreadState(), ...kept, requests: kept.requests ?? {}, live: null, appends: {}, stale: [], progress: {} };
  } catch {
    return null;
  }
}

export async function loadCachedThread(threadId: string): Promise<ThreadState | null> {
  const read = (async () => {
    const d = await db();
    if (!d) return null;
    try {
      const tx = d.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(threadId);
      const entry = await new Promise<Entry | undefined>((resolve) => {
        req.onsuccess = () => resolve(req.result as Entry | undefined);
        req.onerror = () => resolve(undefined);
      });
      return entry && entry.v === VERSION ? restore(entry.json) : null;
    } catch {
      return null;
    }
  })();
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), READ_TIMEOUT_MS));
  return Promise.race([read, timeout]);
}

/** A view too big to keep whole: its newest turns that fit (with a cursor to page the rest), so a long conversation
 *  still reopens at once. */
export function trimToFit(kept: NonNullable<ReturnType<typeof cacheable>>, maxChars: number): NonNullable<ReturnType<typeof cacheable>> | null {
  const byTurn = new Map<string, ThreadState["items"][string][]>();
  for (const it of Object.values(kept.items)) {
    const l = byTurn.get(it.turnId);
    if (l) l.push(it);
    else byTurn.set(it.turnId, [it]);
  }
  const ordered = Object.values(kept.turns).filter((t) => t.status !== "queued").sort((a, b) => b.ordinal - a.ordinal);
  const turns: typeof kept.turns = {};
  for (const t of Object.values(kept.turns)) if (t.status === "queued") turns[t.turnId] = t;
  const items: typeof kept.items = {};
  let size = JSON.stringify({ ...kept, turns, items }).length;
  let oldest: string | null = null;
  for (const t of ordered) {
    const its = byTurn.get(t.turnId) ?? [];
    const cost = JSON.stringify(t).length + its.reduce((n, it) => n + JSON.stringify(it).length + 40, 0);
    if (size + cost > maxChars) break;
    size += cost;
    turns[t.turnId] = t;
    for (const it of its) items[it.itemId] = it;
    oldest = t.turnId;
  }
  if (!oldest) return null;
  const whole = Object.keys(turns).length === Object.keys(kept.turns).length;
  return { ...kept, turns, items, historyCursor: whole ? kept.historyCursor : `t${oldest}` };
}

export async function saveCachedThread(threadId: string, state: ThreadState): Promise<void> {
  let kept = cacheable(state);
  if (!kept) return;
  let json: string;
  try {
    json = JSON.stringify(kept);
    if (json.length > MAX_CHARS) {
      kept = trimToFit(kept, Math.floor(MAX_CHARS * 0.9));
      json = kept ? JSON.stringify(kept) : "";
    }
  } catch {
    return;
  }
  const d = await db();
  if (!d) return;
  try {
    if (!json || json.length > MAX_CHARS) {
      // Not even its newest turn fits: drop the old copy rather than reopen on a stale one.
      const tx = d.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(threadId);
      return done(tx);
    }
    const tx = d.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    store.put({ threadId, savedAt: Date.now(), v: VERSION, json } satisfies Entry);
    // Keep the newest MAX_THREADS.
    const count = store.count();
    count.onsuccess = () => {
      let extra = count.result - MAX_THREADS;
      if (extra <= 0) return;
      const cur = store.index("savedAt").openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c || extra-- <= 0) return;
        c.delete();
        c.continue();
      };
    };
    await done(tx);
  } catch {
    /* quota, a closed database: nothing kept this time */
  }
}

export async function dropCachedThread(threadId: string): Promise<void> {
  const d = await db();
  if (!d) return;
  try {
    const tx = d.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(threadId);
    await done(tx);
  } catch {
    /* nothing to drop */
  }
}
