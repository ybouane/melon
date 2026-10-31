/** Sliding-window rate limiter with failure lockout, for pairing/session endpoints and RPC. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private locked = new Map<string, number>();
  constructor(
    private max: number,
    private windowMs: number,
    private lockMs = 0,
    private lockAfter = 0,
    private now: () => number = Date.now,
  ) {}

  /** Register an attempt for `key`; false = over the limit (or locked out). */
  take(key: string): boolean {
    const t = this.now();
    const until = this.locked.get(key);
    if (until && until > t) return false;
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (arr.length >= this.max) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(t);
    this.hits.set(key, arr);
    if (this.hits.size > 10_000) this.sweep(t);
    return true;
  }

  /** Record a failed credential attempt; after `lockAfter` failures inside the window, lock the key out. */
  fail(key: string): void {
    if (!this.lockMs || !this.lockAfter) return;
    const t = this.now();
    const k = "f:" + key;
    const arr = (this.hits.get(k) ?? []).filter((x) => t - x < this.windowMs);
    arr.push(t);
    this.hits.set(k, arr);
    if (arr.length >= this.lockAfter) this.locked.set(key, t + this.lockMs);
  }

  reset(key: string): void {
    this.hits.delete(key);
    this.hits.delete("f:" + key);
    this.locked.delete(key);
  }

  private sweep(t: number): void {
    for (const [k, arr] of this.hits) if (!arr.some((x) => t - x < this.windowMs)) this.hits.delete(k);
    for (const [k, until] of this.locked) if (until <= t) this.locked.delete(k);
  }
}
