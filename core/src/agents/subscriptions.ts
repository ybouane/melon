/**
 * Who wants which thread frames (docs/AGENT-SESSIONS.md §11.1 "per-subscription fan-out"). Transports own the
 * subscriber ids: the local downlink is `GET /__melon/events?sub=<id>` (the id the client also passes to
 * `agents.subscribe`), a remote session is `dev:<session id>`. Both the sync server and the remote server consult
 * this before writing an `agent.thread` / `agent.live` / `agent.commandOutput` / `agent.shell` frame.
 */
export const THREAD_EVENTS: ReadonlySet<string> = new Set(["agent.thread", "agent.live", "agent.commandOutput", "agent.shell", "agent.resync", "agent.draft"]);

/** A subscriber id a client may name (it is echoed in logs and maps; keep it boring). */
export const SUBSCRIBER_ID = /^[A-Za-z0-9:_.-]{1,128}$/;

export class AgentSubscriptions {
  private threads = new Map<string, Set<string>>();
  private spaces = new Map<string, Set<string>>();
  private outputs = new Map<string, Set<string>>();

  subscribe(sub: string, threadId: string): void {
    let s = this.threads.get(sub);
    if (!s) this.threads.set(sub, (s = new Set()));
    s.add(threadId);
  }
  unsubscribe(sub: string, threadId: string): void {
    this.threads.get(sub)?.delete(threadId);
  }
  subscribeSpace(sub: string, spaceId: string | undefined): void {
    let s = this.spaces.get(sub);
    if (!s) this.spaces.set(sub, (s = new Set()));
    s.add(spaceId ?? "*");
  }
  unsubscribeSpace(sub: string, spaceId: string | undefined): void {
    this.spaces.get(sub)?.delete(spaceId ?? "*");
  }
  watchOutput(sub: string, threadId: string, itemId: string): void {
    let s = this.outputs.get(sub);
    if (!s) this.outputs.set(sub, (s = new Set()));
    s.add(`${threadId}\0${itemId}`);
  }
  /** The downlink went away. */
  drop(sub: string): void {
    this.threads.delete(sub);
    this.spaces.delete(sub);
    this.outputs.delete(sub);
  }

  /** Any subscriber still wants this thread (another tab, another device). */
  wanted(threadId: string, except?: string): boolean {
    for (const [sub, s] of this.threads) if (sub !== except && s.has(threadId)) return true;
    return false;
  }

  /** Threads some client has open (the monitor checks those every 2 s). */
  openThreads(): Set<string> {
    const out = new Set<string>();
    for (const s of this.threads.values()) for (const t of s) out.add(t);
    return out;
  }

  /** Should `sub` receive this frame? Non-thread events are not this registry's business (true). */
  wants(sub: string | null | undefined, event: string, payload: unknown): boolean {
    if (!THREAD_EVENTS.has(event)) return true;
    if (!sub) return false;
    const p = payload as { threadId?: string; chunk?: { itemId?: string }; summary?: { spaceId?: string }; movedFrom?: string };
    if (event === "agent.shell") {
      const s = this.spaces.get(sub);
      return !!s && (s.has("*") || (!!p.summary?.spaceId && s.has(p.summary.spaceId)) || (!!p.movedFrom && s.has(p.movedFrom)));
    }
    if (event === "agent.commandOutput") return !!p.threadId && !!this.outputs.get(sub)?.has(`${p.threadId}\0${p.chunk?.itemId ?? ""}`);
    return !!p.threadId && !!this.threads.get(sub)?.has(p.threadId);
  }

  /** Transport side of the subscribe RPCs: record (or forget) what the call asks for, before it is dispatched. */
  noteCall(sub: string, method: string, params: Record<string, unknown> | undefined): void {
    if (!params) return;
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const spaceId = typeof params.spaceId === "string" ? params.spaceId : undefined;
    switch (method) {
      case "agents.subscribe":
      case "agents.follow":
        if (threadId) this.subscribe(sub, threadId);
        break;
      case "agents.unsubscribe":
      case "agents.unfollow":
        if (threadId) this.unsubscribe(sub, threadId);
        break;
      case "agents.subscribeSpace":
        this.subscribeSpace(sub, spaceId);
        break;
      case "agents.unsubscribeSpace":
        this.unsubscribeSpace(sub, spaceId);
        break;
      case "agents.commandOutput":
        if (threadId && typeof params.itemId === "string") this.watchOutput(sub, threadId, params.itemId);
        break;
    }
  }
}
