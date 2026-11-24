/**
 * The command-output side channel (docs/AGENT-SESSIONS.md §11.3, T3 CommandOutputHub): live output of running
 * commands, kept in memory only — a ring of 256 KB per command and the last 32 commands per thread. Only the final
 * aggregated output is persisted (on the item). Chunks go to `agents.commandOutput` subscribers of that item.
 */
import type { CommandOutputChunk } from "@melon/types";
import type { EventBus } from "../bus.js";

const PER_COMMAND = 256 * 1024;
const PER_THREAD = 32;

interface Ring {
  chunks: CommandOutputChunk[];
  bytes: number;
  seq: number;
  done: boolean;
}

export class CommandOutputHub {
  private threads = new Map<string, Map<string, Ring>>();

  constructor(private bus: EventBus) {}

  private ring(threadId: string, itemId: string): Ring {
    let t = this.threads.get(threadId);
    if (!t) this.threads.set(threadId, (t = new Map()));
    let r = t.get(itemId);
    if (!r) {
      r = { chunks: [], bytes: 0, seq: 0, done: false };
      t.set(itemId, r);
      while (t.size > PER_THREAD) t.delete(t.keys().next().value!);
    }
    return r;
  }

  push(threadId: string, itemId: string, chunk: string): void {
    if (!chunk) return;
    const r = this.ring(threadId, itemId);
    const c: CommandOutputChunk = { itemId, seq: ++r.seq, chunk };
    r.chunks.push(c);
    r.bytes += chunk.length;
    while (r.bytes > PER_COMMAND && r.chunks.length > 1) r.bytes -= r.chunks.shift()!.chunk.length;
    this.bus.emit("agent.commandOutput", { threadId, chunk: c });
  }

  complete(threadId: string, itemId: string): void {
    const r = this.threads.get(threadId)?.get(itemId);
    if (r) r.done = true;
  }

  read(threadId: string, itemId: string, fromSeq = 0): { chunks: CommandOutputChunk[]; done: boolean } {
    const r = this.threads.get(threadId)?.get(itemId);
    if (!r) return { chunks: [], done: true };
    return { chunks: r.chunks.filter((c) => c.seq > fromSeq), done: r.done };
  }

  forget(threadId: string): void {
    this.threads.delete(threadId);
  }
}
