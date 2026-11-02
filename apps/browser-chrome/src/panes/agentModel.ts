/**
 * The agent tool's view model: folds the normalized event stream into turns (a prompt, then the agent's text, its work
 * and any approvals), and describes each tool call the way a person would ("Edited harvest.ts +3 −1").
 */
import type { AgentEvent } from "@melon/types";

export type Item =
  | { kind: "msg"; role: "user" | "assistant" | "system"; text: string; streaming?: boolean }
  | { kind: "tool"; id: string; tool: string; args: unknown; result?: unknown; isError?: boolean; done: boolean }
  | { kind: "perm"; id: string; question: string; args: unknown };

export type Block =
  | { kind: "text"; text: string; streaming?: boolean }
  | { kind: "system"; text: string }
  | { kind: "work"; steps: Extract<Item, { kind: "tool" }>[] }
  | { kind: "perm"; id: string; question: string; args: unknown };

export interface FileChange {
  path: string;
  add: number;
  del: number;
  created: boolean;
}

export interface Turn {
  /** The prompt that started the turn. The first turn of a resumed transcript may have none. */
  prompt?: string;
  blocks: Block[];
  files: FileChange[];
}

export interface Usage {
  i: number;
  o: number;
  cost?: number;
}

export function buildItems(events: AgentEvent[], resolvedPerms: Set<string>): { items: Item[]; usage?: Usage } {
  const items: Item[] = [];
  let delta = "";
  let usage: Usage | undefined;
  const flushDelta = (): void => {
    if (delta) {
      items.push({ kind: "msg", role: "assistant", text: delta, streaming: true });
      delta = "";
    }
  };
  for (const e of events) {
    switch (e.t) {
      case "delta":
        delta += e.text;
        break;
      case "message":
        // A full assistant message supersedes any streamed buffer for the same turn.
        if (e.role === "assistant") delta = "";
        else flushDelta();
        items.push({ kind: "msg", role: e.role, text: e.text });
        break;
      case "tool_call":
        flushDelta();
        items.push({ kind: "tool", id: e.id, tool: e.tool, args: e.args, done: false });
        break;
      case "tool_result": {
        const t = [...items].reverse().find((x) => x.kind === "tool" && x.id === e.id) as
          Extract<Item, { kind: "tool" }> | undefined;
        if (t) {
          t.result = e.result;
          t.isError = e.isError;
          t.done = true;
        }
        break;
      }
      case "permission_request":
        if (!resolvedPerms.has(e.id)) items.push({ kind: "perm", id: e.id, question: e.tool, args: e.args });
        break;
      case "usage":
        usage = { i: e.inputTokens, o: e.outputTokens, cost: e.costUsd };
        break;
      default:
        break;
    }
  }
  if (delta) items.push({ kind: "msg", role: "assistant", text: delta, streaming: true });
  return { items, usage };
}

/** Group items into turns, each starting at a prompt; consecutive tool calls form one block of work. */
export function buildTurns(items: Item[]): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  const open = (): Turn => {
    if (!cur) {
      cur = { blocks: [], files: [] };
      turns.push(cur);
    }
    return cur;
  };
  for (const it of items) {
    if (it.kind === "msg" && it.role === "user") {
      cur = { prompt: it.text, blocks: [], files: [] };
      turns.push(cur);
      continue;
    }
    const t = open();
    const last = t.blocks[t.blocks.length - 1];
    if (it.kind === "tool") {
      if (last?.kind === "work") last.steps.push(it);
      else t.blocks.push({ kind: "work", steps: [it] });
    } else if (it.kind === "perm") {
      t.blocks.push({ kind: "perm", id: it.id, question: it.question, args: it.args });
    } else if (it.role === "system") {
      t.blocks.push({ kind: "system", text: it.text });
    } else {
      t.blocks.push({ kind: "text", text: it.text, streaming: it.streaming });
    }
  }
  for (const t of turns) t.files = filesChanged(t.blocks);
  return turns;
}

function filesChanged(blocks: Block[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const b of blocks) {
    if (b.kind !== "work") continue;
    for (const s of b.steps) {
      if (s.isError || !s.done) continue; // an edit waiting for approval hasn't changed anything yet
      const d = describeTool(s.tool, s.args);
      if (!d.edit) continue;
      const prev = byPath.get(d.edit.path);
      byPath.set(d.edit.path, {
        path: d.edit.path,
        add: (prev?.add ?? 0) + d.edit.add,
        del: (prev?.del ?? 0) + d.edit.del,
        created: prev?.created ?? d.edit.created,
      });
    }
  }
  return [...byPath.values()];
}

export type StepIcon = "file" | "edit" | "terminal" | "search" | "globe" | "agent" | "list" | "tool";

export interface StepDescription {
  icon: StepIcon;
  verb: string;
  /** The same action as a request, for approvals: "edit", "run". */
  ask: string;
  target: string;
  /** Present when the step changed a file. */
  edit?: { path: string; add: number; del: number; created: boolean };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length ? v : undefined);

function field(args: unknown, ...keys: string[]): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  for (const k of keys) {
    const v = str(rec[k]);
    if (v) return v;
  }
  return undefined;
}

/** Lines in `b` that aren't in `a`, and the reverse: a cheap, order-insensitive stand-in for a real diff. */
export function lineDelta(before: string, after: string): { add: number; del: number } {
  const count = (lines: string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const ca = count(a);
  const cb = count(b);
  let add = 0;
  let del = 0;
  for (const [l, n] of cb) add += Math.max(0, n - (ca.get(l) ?? 0));
  for (const [l, n] of ca) del += Math.max(0, n - (cb.get(l) ?? 0));
  return { add, del };
}

export const baseName = (p: string): string => p.replace(/\/+$/, "").split("/").pop() || p;

/** Show paths relative to the project: agents often pass absolute ones. */
export function shortPath(p: string, cwd?: string): string {
  if (cwd && cwd !== "." && p.startsWith(cwd.replace(/\/+$/, "") + "/"))
    return p.slice(cwd.replace(/\/+$/, "").length + 1);
  return p;
}

export function describeTool(tool: string, args: unknown): StepDescription {
  const name = tool.replace(/^mcp__[^_]+__/, "");
  const lower = name.toLowerCase();
  const path = field(args, "file_path", "filePath", "path", "notebook_path", "file");
  if (/^(read|read_file|view|cat|notebookread)$/.test(lower)) {
    return { icon: "file", ask: "read", verb: "Read", target: path ? baseName(path) : "a file" };
  }
  if (/^(write|write_file|create_file|create)$/.test(lower)) {
    const content = field(args, "content", "text") ?? "";
    const p = path ?? "a file";
    return {
      icon: "edit",
      ask: "create",
      verb: "Created",
      target: baseName(p),
      edit: path ? { path, add: content ? content.split("\n").length : 0, del: 0, created: true } : undefined,
    };
  }
  if (/^(edit|multiedit|str_replace|str_replace_editor|apply_patch|patch|notebookedit)$/.test(lower)) {
    let add = 0;
    let del = 0;
    const rec = (args ?? {}) as Record<string, unknown>;
    const edits = Array.isArray(rec.edits) ? (rec.edits as Record<string, unknown>[]) : [rec];
    for (const e of edits) {
      const d = lineDelta(str(e.old_string) ?? str(e.oldText) ?? "", str(e.new_string) ?? str(e.newText) ?? "");
      add += d.add;
      del += d.del;
    }
    const p = path ?? "a file";
    return {
      icon: "edit",
      ask: "edit",
      verb: "Edited",
      target: baseName(p),
      edit: path ? { path, add, del, created: false } : undefined,
    };
  }
  if (/^(bash|shell|exec|run|terminal|local_shell|command)$/.test(lower)) {
    const cmd =
      field(args, "command", "cmd") ??
      (Array.isArray((args as { command?: unknown })?.command)
        ? (args as { command: string[] }).command.join(" ")
        : undefined);
    return { icon: "terminal", ask: "run", verb: "Ran", target: (cmd ?? "a command").split("\n")[0]! };
  }
  if (/^(grep|glob|search|find|ls|list|codebase_search|file_search)$/.test(lower)) {
    const q = field(args, "pattern", "query", "glob", "path");
    return {
      icon: "search",
      ask: lower === "ls" || lower === "list" ? "list" : "search",
      verb: lower === "ls" || lower === "list" ? "Listed" : "Searched",
      target: q ?? "the project",
    };
  }
  if (/^(webfetch|websearch|fetch|web_search|browse)$/.test(lower)) {
    const q = field(args, "url", "query");
    return {
      icon: "globe",
      ask: lower.includes("search") ? "search the web for" : "fetch",
      verb: lower.includes("search") ? "Searched the web" : "Fetched",
      target: q ?? "",
    };
  }
  if (/^(task|agent|subagent|dispatch_agent)$/.test(lower)) {
    return {
      icon: "agent",
      ask: "start a subagent for",
      verb: "Delegated",
      target: field(args, "description", "prompt") ?? "a subtask",
    };
  }
  if (/^(todowrite|todo|update_plan|plan)$/.test(lower)) {
    return { icon: "list", ask: "update the plan", verb: "Updated the plan", target: "" };
  }
  return { icon: "tool", ask: `use ${name} on`, verb: name, target: path ? baseName(path) : previewArgs(args) };
}

export function previewArgs(args: unknown): string {
  if (args == null) return "";
  if (typeof args === "string") return args;
  try {
    const s = JSON.stringify(args);
    return s.length > 80 ? s.slice(0, 80) + "…" : s;
  } catch {
    return "";
  }
}

/** "1m 12s", "48s". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function relTime(ms: number, now = Date.now()): string {
  const d = Math.max(0, now - ms) / 1000;
  if (d < 45) return "just now";
  if (d < 3600) return `${Math.round(d / 60)}m ago`;
  if (d < 86400) return `${Math.round(d / 3600)}h ago`;
  return `${Math.round(d / 86400)}d ago`;
}

/** An "@path" being typed just before the caret, if any. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([\w./~-]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2]!.length - 1, query: m[2]! };
}
