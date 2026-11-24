/**
 * Steer confirmation for Claude (docs/AGENT-SESSIONS.md §12.3). A steer is a prompt offered into the live query while a
 * turn runs (`priority: "next"`: Claude Code folds it in at its next step; "now" cancels the tool calls in flight, as T3
 * Code found and a recording confirmed). It is **delivered** once Claude says it read it: the uuid shows up in a frame's
 * `user_message_uuids`, or a `command_lifecycle` frame says `started`. It is **unread** when Claude dropped it
 * (`cancelled`/`discarded`/`refused`) or when Melon withdrew it at the end of the turn (`cancelAsyncMessage` answered
 * true): the Core then sends it as the next turn, at the head of the queue.
 *
 * A steer Claude already took off its queue when the turn ended will run as Claude's next native turn: the runtime holds
 * the turn's end until that one reports (T3 `heldResult`).
 */
import { claudeEchoedUuids, claudePromptLifecycle } from "./map.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Msg = Record<string, any>;

const DROPPED: ReadonlySet<string> = new Set(["cancelled", "discarded", "refused"]);

export interface SteerOutcome {
  delivered: string[];
  unread: string[];
}

export class SteerTracker {
  private pending = new Map<string, { text: string; at: number }>();
  /** Uuids of every steer of the current turn (a result echoing only a steer is still this turn's). */
  readonly all = new Set<string>();

  add(uuid: string, text: string): void {
    this.pending.set(uuid, { text, at: Date.now() });
    this.all.add(uuid);
  }
  get size(): number {
    return this.pending.size;
  }
  ids(): string[] {
    return [...this.pending.keys()];
  }
  has(uuid: string): boolean {
    return this.pending.has(uuid);
  }

  /** What a frame from Claude says about the pending steers. */
  observe(m: Msg): SteerOutcome {
    const out: SteerOutcome = { delivered: [], unread: [] };
    if (!this.pending.size) return out;
    const lc = claudePromptLifecycle(m);
    if (lc) {
      if (!this.pending.has(lc.uuid)) return out;
      // Completed alone isn't proof: Claude also completes prompts it never started.
      if (lc.state === "started") out.delivered.push(lc.uuid);
      else if (DROPPED.has(lc.state)) out.unread.push(lc.uuid);
    } else for (const u of claudeEchoedUuids(m)) if (this.pending.has(u)) out.delivered.push(u);
    for (const u of [...out.delivered, ...out.unread]) this.pending.delete(u);
    return out;
  }

  /**
   * The turn is ending: withdraw what Claude hasn't read. `cancel` answers whether it was still queued (then it's
   * unread); a steer it couldn't withdraw stays pending (Claude runs it next, or later says it dropped it).
   */
  async withdraw(cancel: ((uuid: string) => Promise<boolean>) | undefined, timeoutMs = 3000): Promise<string[]> {
    if (!cancel) return [];
    const unread: string[] = [];
    for (const uuid of this.ids()) {
      let ok = false;
      try {
        ok = await Promise.race([cancel(uuid), new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs).unref?.())]);
      } catch {
        ok = false;
      }
      if (ok && this.pending.delete(uuid)) unread.push(uuid);
    }
    return unread;
  }

  /** The turn ended: forget (the Core requeues whatever is still `sent`). */
  clear(): void {
    this.pending.clear();
    this.all.clear();
  }
}
