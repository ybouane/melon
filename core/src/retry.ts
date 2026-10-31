/**
 * Bounded retry with exponential backoff + full jitter. Callers must only enable retry for IDEMPOTENT
 * operations (a retried non-idempotent op could apply twice).
 */
export interface RetryOptions {
  /** Total attempts including the first (default 3). */
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  /** Return true when the error is transient. */
  isRetryable: (err: unknown) => boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

/** Full-jitter delay for the Nth retry (1-based): uniform in [0, min(maxMs, baseMs * 2^(n-1))]. */
export function backoffDelay(retry: number, baseMs = 300, maxMs = 5000, random: () => number = Math.random): number {
  return Math.floor(random() * Math.min(maxMs, baseMs * 2 ** (retry - 1)));
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, o: RetryOptions): Promise<T> {
  const attempts = Math.max(1, o.attempts ?? 3);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= attempts || !o.isRetryable(err)) throw err;
      const delay = backoffDelay(attempt, o.baseMs, o.maxMs, o.random);
      o.onRetry?.(err, attempt, delay);
      await sleep(delay);
    }
  }
}
