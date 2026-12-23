/** Notes v2 ids (docs/NOTES.md §1–2) and the hybrid logical clock of the records this Core writes (melon-cloud §4). */
import { randomBytes } from "node:crypto";

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** `n` random base62 characters (rejection sampling: no modulo bias). */
export function base62(n: number): string {
  let out = "";
  while (out.length < n) {
    for (const b of randomBytes(n * 2)) {
      if (b < 248) out += B62[b % 62];
      if (out.length === n) break;
    }
  }
  return out;
}

export const newNodeId = () => `n_${base62(22)}`;
export const newUpdateId = () => `u_${base62(22)}`;
export const newGen = () => `g_${base62(16)}`;
export const snapshotOpId = (gen: string, part: number) => `s_${gen}_${part}`;

export const NODE_ID = /^n_[0-9A-Za-z]{1,64}$/;
export const GEN_ID = /^g_[0-9A-Za-z]{1,64}$/;

/**
 * `<15-digit zero-padded ms>-<4-digit hex counter>-<deviceId>`: plain string comparison orders writes. Strictly
 * increasing for this Core (its own counter), and it moves past every clock it observes (a pulled record).
 */
const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

export class Hlc {
  private ms = 0;
  private c = 0;
  constructor(
    private readonly now: () => number = Date.now,
    /** Called with the new (ms, counter) after each tick, to persist it. */
    private readonly save?: (ms: number, c: number) => void,
  ) {}

  restore(ms: number, c: number): void {
    if (ms > this.ms || (ms === this.ms && c > this.c)) [this.ms, this.c] = [ms, c];
  }

  next(deviceId: string): string {
    const t = this.now();
    // A clock left far ahead would make Melon Cloud refuse every write of ours.
    if (t > this.ms || this.ms > t + MAX_AHEAD_MS) [this.ms, this.c] = [t, 0];
    else if (++this.c > 0xffff) [this.ms, this.c] = [this.ms + 1, 0];
    this.save?.(this.ms, this.c);
    return formatHlc(this.ms, this.c, deviceId);
  }

  /** A record written elsewhere: every later write here sorts after it. */
  observe(hlc: string): void {
    const p = parseHlc(hlc);
    if (p && p.ms <= this.now() + MAX_AHEAD_MS) this.restore(p.ms, p.c);
  }
}

export const formatHlc = (ms: number, c: number, deviceId: string) =>
  `${String(ms).padStart(15, "0")}-${c.toString(16).padStart(4, "0")}-${deviceId}`;

export function parseHlc(h: string): { ms: number; c: number; device: string } | null {
  const m = /^(\d{15})-([0-9a-f]{4})-(.*)$/.exec(h);
  return m ? { ms: Number(m[1]), c: parseInt(m[2]!, 16), device: m[3]! } : null;
}

/** The v2 notes RPCs: always answered by this (the app's) Core, whatever the Space's location (docs/NOTES.md §4). */
export const NOTES_V2_METHOD = /^notes\.(tree|create|updateNode|remove|open|push|close|markdown|search)$/;
