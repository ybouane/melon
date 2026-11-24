/**
 * Fixture native session files for the WP4 tests (docs/AGENT-SESSIONS.md §18 WP4): Claude Code logs and Codex rollouts
 * written record by record, with the shapes current CLIs write (one content block per assistant record, tool results
 * in user records, `system/turn_duration`, `system/compact_boundary` + its summary, sidechains, subagent files, `/rewind`
 * branches through `parentUuid`) and Codex's two record generations (response items, ThreadItems). Deterministic ids.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

let seq = 0;
/** A valid v4-shaped uuid, unique per process. */
export const uid = (): string => `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`;

export const claudeSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

export class ClaudeLog {
  lines: string[] = [];
  last: string | null = null;
  t = Date.parse("2026-11-01T10:00:00Z");
  constructor(
    readonly sessionId: string,
    readonly cwd: string,
  ) {}

  /** The file under a CLAUDE_CONFIG_DIR. */
  pathIn(configDir: string): string {
    return join(configDir, "projects", claudeSlug(this.cwd), `${this.sessionId}.jsonl`);
  }

  rec(o: Record<string, unknown>, opts: { parent?: string | null; sidechain?: boolean; uuid?: string } = {}): string {
    const uuid = opts.uuid ?? uid();
    this.t += 1000;
    const r = {
      parentUuid: opts.parent !== undefined ? opts.parent : this.last,
      isSidechain: !!opts.sidechain,
      ...o,
      uuid,
      timestamp: new Date(this.t).toISOString(),
      userType: "external",
      entrypoint: "cli",
      cwd: this.cwd,
      sessionId: this.sessionId,
      version: "2.1.300",
    };
    this.lines.push(JSON.stringify(r));
    if (!opts.sidechain) this.last = uuid;
    return uuid;
  }
  user(text: string, opts: { parent?: string | null } = {}): string {
    return this.rec({ type: "user", promptId: uid(), message: { role: "user", content: text } }, opts);
  }
  assistant(blocks: unknown[], stop: string | null = "end_turn", opts: { sidechain?: boolean; msgId?: string } = {}): string {
    return this.rec(
      {
        type: "assistant",
        message: { model: "claude-opus-5-5", id: opts.msgId ?? `msg_${uid()}`, type: "message", role: "assistant", content: blocks, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 } },
        requestId: `req_${uid()}`,
      },
      opts,
    );
  }
  text(text: string, stop: string | null = "end_turn"): string {
    return this.assistant([{ type: "text", text }], stop);
  }
  thinking(text: string): string {
    return this.assistant([{ type: "thinking", thinking: text, signature: "x" }], "tool_use");
  }
  tool(name: string, input: unknown, id = `toolu_${uid().slice(-12)}`, opts: { sidechain?: boolean } = {}): string {
    this.assistant([{ type: "tool_use", id, name, input }], "tool_use", opts);
    return id;
  }
  result(toolUseId: string, text: string, o: { isError?: boolean; sidechain?: boolean; extra?: Record<string, unknown>; image?: boolean } = {}): string {
    const content = o.image ? [{ type: "text", text }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] : text;
    return this.rec(
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content, ...(o.isError ? { is_error: true } : {}) }] }, ...(o.extra ? { toolUseResult: o.extra } : {}) },
      { ...(o.sidechain ? { sidechain: true } : {}) },
    );
  }
  turnDuration(ms = 1234): string {
    return this.rec({ type: "system", subtype: "turn_duration", durationMs: ms, messageCount: 3, isMeta: false });
  }
  compact(pre: number, post: number, summary: string): void {
    const b = this.rec(
      { type: "system", subtype: "compact_boundary", content: "Conversation compacted", level: "info", logicalParentUuid: this.last, compactMetadata: { trigger: "manual", preTokens: pre, postTokens: post, durationMs: 5000 } },
      { parent: null },
    );
    this.rec({ type: "user", message: { role: "user", content: `This session is being continued from a previous conversation. Summary:\n${summary}` }, isCompactSummary: true, isVisibleInTranscriptOnly: true }, { parent: b });
  }
  meta(text: string): string {
    return this.rec({ type: "user", message: { role: "user", content: text }, isMeta: true });
  }
  interrupted(): string {
    return this.rec({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  }
  aiTitle(t: string): void {
    this.lines.push(JSON.stringify({ type: "ai-title", aiTitle: t, sessionId: this.sessionId }));
  }
  customTitle(t: string): void {
    this.lines.push(JSON.stringify({ type: "custom-title", customTitle: t, sessionId: this.sessionId }));
  }
  /** One full turn: a prompt, a thought, a Bash call and its result, the answer. Returns the record uuids. */
  turn(prompt: string, answer: string): { user: string; answer: string; tool: string } {
    const user = this.user(prompt);
    this.thinking(`Thinking about ${prompt}`);
    const tool = this.tool("Bash", { command: `echo ${prompt.length}`, description: "count" });
    this.result(tool, `${prompt.length}\n`);
    const a = this.text(answer);
    this.turnDuration();
    return { user, answer: a, tool };
  }
  body(): string {
    return this.lines.length ? this.lines.join("\n") + "\n" : "";
  }
  /** Write the whole log (creating folders). */
  write(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.body());
  }
  /** Append the lines added since `from` (an index into `lines`). */
  appendSince(path: string, from: number): void {
    appendFileSync(path, this.lines.slice(from).join("\n") + "\n");
  }
}

/** A subagent transcript (newer CLIs): `<session>/subagents/agent-<id>.jsonl` + `.meta.json`. */
export function writeSubagent(sessionPath: string, agentId: string, toolUseId: string, sessionId: string, cwd: string, records: (log: ClaudeLog) => void): string {
  const dir = join(dirname(sessionPath), sessionId, "subagents");
  mkdirSync(dir, { recursive: true });
  const log = new ClaudeLog(sessionId, cwd);
  log.last = null;
  records(log);
  const body = log.lines
    .map((l) => {
      const r = JSON.parse(l) as Record<string, unknown>;
      return JSON.stringify({ ...r, isSidechain: true, agentId });
    })
    .join("\n");
  const path = join(dir, `agent-${agentId}.jsonl`);
  writeFileSync(path, body + "\n");
  writeFileSync(join(dir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: "Explore", description: "Look around", toolUseId }));
  return path;
}

export class CodexLog {
  lines: string[] = [];
  t = Date.parse("2026-11-02T10:00:00Z");
  ordinal = 0;
  constructor(
    readonly threadId: string,
    readonly cwd: string,
    /** Write ThreadItems (`item_completed`) like newer rollouts. */
    readonly rich = true,
  ) {
    this.rec("session_meta", { id: threadId, session_id: threadId, timestamp: new Date(this.t).toISOString(), cwd, originator: "codex_cli_rs", cli_version: "0.170.0", source: "cli" });
  }
  rec(type: string, payload: Record<string, unknown>): void {
    this.t += 1000;
    this.lines.push(JSON.stringify({ timestamp: new Date(this.t).toISOString(), ordinal: this.ordinal++, type, payload }));
  }
  ev(payload: Record<string, unknown>): void {
    this.rec("event_msg", payload);
  }
  /** One turn. `abort` ends it with turn_aborted. */
  turn(turnId: string, prompt: string, answer: string, o: { abort?: boolean; command?: string } = {}): void {
    this.ev({ type: "task_started", turn_id: turnId, model_context_window: 258400 });
    this.rec("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `<environment_context>\n  <cwd>${this.cwd}</cwd>\n</environment_context>` }] });
    this.rec("turn_context", { turn_id: turnId, cwd: this.cwd, model: "gpt-5.6" });
    const msgId = `msg_u_${turnId}`;
    this.rec("response_item", { type: "message", id: msgId, role: "user", content: [{ type: "input_text", text: prompt }] });
    if (this.rich) this.ev({ type: "item_completed", turn_id: turnId, item: { type: "UserMessage", id: `um_${turnId}`, content: [{ type: "text", text: prompt }] } });
    const rs = `rs_${turnId}`;
    if (this.rich) this.ev({ type: "item_completed", turn_id: turnId, item: { type: "Reasoning", id: rs, summary_text: [`Plan for ${prompt}`] } });
    this.rec("response_item", { type: "reasoning", id: rs, summary: [{ type: "summary_text", text: `Plan for ${prompt}` }], encrypted_content: "gAAA" });
    const call = `call_${turnId}`;
    const cmd = o.command ?? "ls";
    if (this.rich) {
      this.rec("response_item", { type: "custom_tool_call", id: `ctc_${turnId}`, call_id: call, name: "exec", input: `await tools.exec_command({cmd:${JSON.stringify(cmd)}})` });
      this.ev({ type: "item_completed", turn_id: turnId, item: { type: "CommandExecution", id: `exec-${turnId}`, command: ["/bin/zsh", "-lc", cmd], cwd: `file://${this.cwd}`, status: "completed", aggregated_output: "a\nb\n", exit_code: 0, duration: { secs: 1, nanos: 0 } } });
      this.rec("response_item", { type: "custom_tool_call_output", call_id: call, output: [{ type: "input_text", text: "Script completed" }] });
    } else {
      this.rec("response_item", { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd, workdir: this.cwd }), call_id: call });
      this.rec("response_item", { type: "function_call_output", call_id: call, output: "Process exited with code 0\na\nb\n" });
    }
    this.ev({ type: "token_count", info: { last_token_usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 50, reasoning_output_tokens: 5 } } });
    if (!o.abort) {
      const am = `msg_a_${turnId}`;
      if (this.rich) this.ev({ type: "item_completed", turn_id: turnId, item: { type: "AgentMessage", id: am, content: [{ type: "Text", text: answer }], phase: "final_answer" } });
      this.rec("response_item", { type: "message", id: am, role: "assistant", content: [{ type: "output_text", text: answer }] });
      this.ev({ type: "task_complete", turn_id: turnId, last_agent_message: answer });
    } else this.ev({ type: "turn_aborted", turn_id: turnId, reason: "interrupted" });
  }
  compacted(): void {
    this.rec("compacted", { message: "", replacement_history: [] });
  }
  body(): string {
    return this.lines.join("\n") + "\n";
  }
  pathIn(codexHome: string, day = "2026/11/02"): string {
    return join(codexHome, "sessions", day, `rollout-2026-11-02T10-00-00-${this.threadId}.jsonl`);
  }
  write(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, this.body());
  }
  appendSince(path: string, from: number): void {
    appendFileSync(path, this.lines.slice(from).join("\n") + "\n");
  }
}
