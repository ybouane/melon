/**
 * How many calls one tool page may make of this Core. A page that runs away (a loop, or someone else's script in it) is
 * turned down before it keeps every terminal and agent waiting. Far above what the tools do: a busy one makes tens a second.
 */
export class CallBudget {
  private readonly used = new Map<string, { since: number; calls: number }>();
  constructor(
    private readonly max = 3000,
    private readonly windowMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts a call by `tool`; false when it has had its share for now. */
  take(tool: string): boolean {
    const t = this.now();
    const u = this.used.get(tool);
    if (!u || t - u.since >= this.windowMs) {
      this.used.set(tool, { since: t, calls: 1 });
      return true;
    }
    return ++u.calls <= this.max;
  }
}
