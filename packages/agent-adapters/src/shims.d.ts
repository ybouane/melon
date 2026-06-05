// dash-p ships its runtime but we keep a minimal ambient type for the `query()` we use
// (it mirrors the Claude Agent SDK shape — PLAN.md §7.1).
declare module "@ybouane/dash-p" {
  export interface DashPOptions {
    model?: string;
    cwd?: string;
    resume?: string;
    permissionMode?: string;
    includePartialMessages?: boolean;
    [key: string]: unknown;
  }
  export function query(input: { prompt: string; options?: DashPOptions }): AsyncIterable<unknown>;
}
