// dash-p ships its runtime but we keep a minimal ambient type for the `query()` we use
// (it mirrors the Claude Agent SDK shape — PLAN.md §7.1).
declare module "@ybouane/dash-p" {
  export interface DashPOptions {
    model?: string;
    cwd?: string;
    resume?: string;
    permissionMode?: string;
    includePartialMessages?: boolean;
    abortController?: AbortController;
    /** Called when the TUI shows a permission prompt under "ask" mode. */
    onPermission?: (question: string, options: string[]) => Promise<"allow" | "deny" | "abort">;
    [key: string]: unknown;
  }
  /** The query handle: an async iterator of messages plus live control methods. */
  export interface DashPQuery extends AsyncGenerator<unknown, void> {
    interrupt(): Promise<void>;
    setPermissionMode(mode: string): Promise<void>;
    setModel(model?: string): Promise<void>;
  }
  /** `prompt` may be a string (one-shot) or an AsyncIterable of SDKUserMessage envelopes (multi-turn). */
  export function query(input: { prompt: string | AsyncIterable<unknown>; options?: DashPOptions }): DashPQuery;
}
