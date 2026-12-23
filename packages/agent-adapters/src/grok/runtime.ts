/**
 * The Grok Build (formerly Cursor) ProviderRuntime: a local Cursor SDK agent in its own worker process. It implements
 * the Core's `ProviderRuntime` shape (core/src/agents/runtimes.ts) structurally.
 *
 * As in T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): the SDK never asks for approval, so Melon's permission modes
 * map to Cursor's auto-review and sandbox; the checkout's own Cursor config loads only with full access; there is no
 * native fork.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AgentOptions, McpServerConfig, SettingSource } from "@cursor/sdk";
import type { ContextUsage, PermissionDecision, ProviderEvent, TurnAttachment } from "@melon/types";
import { failureMessage } from "../failure.js";
import { AsyncQueue, attachedImagePaths, imageMime } from "../util.js";
import { grokApiKey, grokCatalog, setGrokCatalog } from "./account.js";
import { GrokHost, type GrokEvent, type GrokHostOptions } from "./host.js";
import { GrokMapper } from "./map.js";
import { grokSelection } from "./model.js";
import type { GrokAccount, GrokMessage, GrokRunResult } from "./protocol.js";

export interface GrokRuntimeOptions {
  mode: "start" | "resume";
  resumeId?: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  env?: Record<string, string>;
  mcpServers?: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
  host?: GrokHostOptions;
  platform?: NodeJS.Platform;
  /** The folder isn't trusted and its own files can run programs: leave the project's settings out. */
  userSettingsOnly?: boolean;
}

export interface GrokDispatchTurn {
  turnId: string;
  text: string;
  attachments?: TurnAttachment[];
  promptUuid: string;
  compact?: boolean;
}

export function grokPolicy(mode: string | undefined, platform: NodeJS.Platform = process.platform) {
  const full = mode === "bypassPermissions";
  const autoReview = !full && mode !== "acceptEdits";
  return {
    autoReview,
    // The Windows SDK has no filesystem sandbox: leave it off only while auto-review still gates execution.
    sandbox: !full && !(platform === "win32" && autoReview),
    mode: mode === "plan" ? ("plan" as const) : ("agent" as const),
  };
}

const SETTING_SOURCES: SettingSource[] = ["project", "user", "team", "mdm", "plugins"];

export function grokAgentOptions(o: GrokRuntimeOptions, apiKey: string): AgentOptions {
  const policy = grokPolicy(o.permissionMode, o.platform);
  const loadsProject = !policy.autoReview && !policy.sandbox && !o.userSettingsOnly;
  const mcp = Object.entries(o.mcpServers ?? {});
  return {
    apiKey,
    model: grokSelection(o.model, o.effort, grokCatalog()),
    name: "Melon",
    mode: policy.mode,
    ...(mcp.length
      ? { mcpServers: Object.fromEntries(mcp.map(([name, s]): [string, McpServerConfig] => [name, { type: "stdio", command: s.command, args: s.args, ...(s.env ? { env: s.env } : {}) }])) }
      : {}),
    local: {
      cwd: o.cwd,
      autoReview: policy.autoReview,
      settingSources: loadsProject ? SETTING_SOURCES : SETTING_SOURCES.filter((s) => s !== "project"),
      sandboxOptions: { enabled: policy.sandbox },
      enableAgentRetries: true,
    },
  } as AgentOptions;
}

/** The SDK's words for a refused key don't say what to do about it. */
const refused = (e: unknown): string => {
  const x = e as { name?: string; status?: number; message?: string };
  return x?.name === "AuthenticationError" || x?.status === 401 ? "Grok Build is not signed in." : String(x?.message ?? e);
};

const WHERE = process.platform === "darwin" ? "on this Mac" : "on this server";

export class GrokRuntime {
  readonly provider = "cursor";
  readonly events = new AsyncQueue<ProviderEvent>();
  private host!: GrokHost;
  private agentId: string | undefined;
  private mapper = new GrokMapper(randomUUID().slice(0, 6));
  private turn: { sendId?: number; providerTurnId: string; interrupted: boolean; started: Promise<void> } | undefined;
  /** The permission mode the open agent was built with (sandbox and settings are fixed per agent). */
  private openedMode: string;
  /** A run left behind by a process that died is cancelled by the SDK before the first send. */
  private force = false;
  private closing = false;
  private closed = false;
  private resolveExit!: () => void;
  private readonly exitedP = new Promise<void>((r) => (this.resolveExit = r));

  private constructor(private o: GrokRuntimeOptions) {
    this.openedMode = o.permissionMode ?? "auto";
  }

  static async open(o: GrokRuntimeOptions): Promise<GrokRuntime> {
    const rt = new GrokRuntime(o);
    try {
      await rt.boot(o.mode === "resume" ? o.resumeId : undefined);
    } catch (e) {
      rt.closing = true;
      rt.host?.kill();
      const msg = refused(e);
      const f = failureMessage(msg, "Grok Build", WHERE);
      throw Object.assign(new Error(f.failure ? f.text : `Grok Build couldn't start: ${msg}`), f.failure ? { failure: f.failure } : {});
    }
    return rt;
  }

  get nativeId(): string | undefined {
    return this.agentId;
  }

  pid(): number | undefined {
    return this.host?.pid;
  }

  private push(...evs: ProviderEvent[]): void {
    for (const e of evs) this.events.push(e);
  }

  private async boot(resumeId: string | undefined): Promise<void> {
    const env = { ...process.env, ...this.o.env };
    const apiKey = grokApiKey(env);
    if (!apiKey) throw new Error("Grok Build is not signed in.");
    const host = new GrokHost({ ...this.o.host, cwd: this.o.cwd, env: this.o.env });
    this.host = host;
    host.onEvent = (e) => this.onEvent(e);
    host.onExit = (code) => this.onExit(host, code);
    if (!grokCatalog().length) {
      // Without the catalog a picked effort can't be sent; a failure here only loses that.
      await host.request<GrokAccount>({ op: "account", apiKey }, 15_000).then((a) => setGrokCatalog(a.models), () => {});
    }
    const options = grokAgentOptions({ ...this.o, permissionMode: this.openedMode }, apiKey);
    // Sessions from the retired cursor-agent CLI have ids the SDK can't open.
    const resumable = resumeId?.startsWith("agent-") ? resumeId : undefined;
    const opened = await host.request<{ agentId: string }>({ op: "open", operation: resumable ? "resume" : "create", ...(resumable ? { agentId: resumable } : {}), options }, 60_000);
    this.agentId = opened.agentId;
    this.force = Boolean(resumable);
    this.push({ t: "native", nativeId: opened.agentId });
    if (resumeId && !resumable)
      this.push({ t: "item.open", key: `restart-${opened.agentId}`, type: "system_notice", payload: { text: "This session was made by the old Cursor CLI. Grok Build continues in a new session.", notice: "restart" }, status: "completed", streaming: false });
  }

  private async message(turn: { text: string; attachments?: TurnAttachment[] }): Promise<GrokMessage> {
    const images: NonNullable<GrokMessage["images"]> = [];
    const paths = new Set<string>(attachedImagePaths(turn.text, this.o.cwd));
    let text = turn.text;
    for (const a of turn.attachments ?? []) {
      if (a.kind === "image" && a.path) paths.add(a.path);
      else if (a.kind === "text" && a.text) text += `\n\n${a.name ? `${a.name}:\n` : ""}${a.text}`;
      else if (a.path) text += `\n[Attached file: ${a.path}]`;
    }
    for (const path of paths) {
      const data = await readFile(path).then((b) => b.toString("base64"), () => null);
      if (data) images.push({ data, mimeType: imageMime(path) ?? "image/png" });
    }
    return { text, ...(images.length ? { images } : {}) };
  }

  dispatch(turn: GrokDispatchTurn): void {
    if (this.closed || this.closing) throw new Error("Grok Build isn't running for this session any more. Send the message again.");
    if (this.turn) throw new Error("Grok Build is still working on the previous message.");
    let started!: () => void;
    const current = { providerTurnId: turn.turnId, interrupted: false, started: new Promise<void>((r) => (started = r)) } as NonNullable<GrokRuntime["turn"]>;
    this.turn = current;
    this.push({ t: "turn.started", providerTurnId: current.providerTurnId, promptUuid: turn.promptUuid });
    void (async () => {
      // A permission change since the agent was opened needs a new process for the same conversation.
      const mode = this.o.permissionMode ?? "auto";
      if (mode !== this.openedMode) {
        const old = this.host;
        this.openedMode = mode;
        await old.request({ op: "close" }, 5_000).catch(() => {});
        old.onExit = () => {};
        old.kill();
        await this.boot(this.agentId);
      }
      const message = await this.message(turn);
      if (current.interrupted) return this.settle("interrupted");
      await this.host.request(
        {
          op: "send",
          message,
          model: grokSelection(this.o.model, this.o.effort, grokCatalog()),
          mode: grokPolicy(mode, this.o.platform).mode,
          ...(this.force ? { force: true } : {}),
          ...(turn.compact ? { summarize: true } : {}),
        },
        120_000,
        (id) => (current.sendId = id),
      );
      this.force = false;
    })()
      .catch((e: unknown) => {
        if (this.turn !== current || this.closed) return;
        this.settle(current.interrupted ? "interrupted" : "failed", refused(e));
      })
      .finally(started);
  }

  private onEvent(e: GrokEvent): void {
    if (!this.turn || e.event === "loginUrl" || e.sendId !== this.turn.sendId) return;
    if (e.event === "delta") this.push(...this.mapper.update(e.update));
    else this.runDone(e.result);
  }

  private runDone(r: GrokRunResult): void {
    if (r.status === "finished") this.settle("completed", undefined, r.durationMs);
    else if (r.status === "cancelled" || this.turn?.interrupted) this.settle("interrupted", undefined, r.durationMs);
    else this.settle("failed", r.error ? refused(r.error) : `Grok Build's run ended with "${r.status}".`, r.durationMs);
  }

  private settle(outcome: "completed" | "interrupted" | "failed", error?: string, durationMs?: number): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    const { events, usage } = this.mapper.end(outcome);
    this.push(...events);
    const f = outcome === "failed" ? failureMessage(error ?? "Grok Build stopped with an error.", "Grok Build", WHERE) : undefined;
    if (f)
      this.push({ t: "item.open", key: `error-${turn.providerTurnId}`, type: "error", payload: { text: f.text, ...(f.failure ? { failure: f.failure } : {}) }, status: "completed", streaming: false });
    this.push({
      t: "turn.settled",
      providerTurnId: turn.providerTurnId,
      outcome,
      ...(f ? { message: f.text, ...(f.failure ? { failure: f.failure } : {}) } : {}),
      ...(usage ? { usage: { ...usage, ...(durationMs !== undefined ? { durationMs } : {}) } } : {}),
    });
  }

  /** Into the running run; rejects when the SDK would take it as a new message instead (the Core then queues it). */
  async steer(text: string, uuid: string): Promise<void> {
    const turn = this.turn;
    if (!turn) throw new Error("No turn is running to take the message.");
    await turn.started;
    if (this.turn !== turn) throw new Error("No turn is running to take the message.");
    const outcome = await this.host.request<unknown>({ op: "steer", text }, 30_000);
    if (outcome === "revert_to_followup") throw new Error("Grok Build can't take a message into this turn.");
    this.push({ t: "steer.delivered", promptUuid: uuid });
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (!turn || this.closed) return;
    turn.interrupted = true;
    await this.host.request({ op: "cancel" }, 10_000);
  }

  /** The SDK never asks. */
  async respond(_providerRequestId: string, _decision: PermissionDecision): Promise<void> {}

  async configure(o: { model?: string; effort?: string; permissionMode?: string }): Promise<boolean> {
    if (o.model) this.o.model = o.model;
    if (o.effort) this.o.effort = o.effort;
    if (o.permissionMode) this.o.permissionMode = o.permissionMode;
    return true;
  }

  async contextUsage(): Promise<ContextUsage | undefined> {
    return undefined;
  }

  private onExit(host: GrokHost, code: number | null): void {
    if (this.closed || host !== this.host) return;
    this.closed = true;
    if (this.turn) this.settle(this.closing ? "interrupted" : "failed", host.exitReason(code));
    this.push({ t: "exit", ...(code !== null ? { code } : {}), ...(this.closing ? { reason: "released" } : {}) });
    this.events.close();
    this.resolveExit();
  }

  async release(): Promise<void> {
    if (this.closed) return this.exitedP;
    this.closing = true;
    await this.host.request({ op: "close" }, 5_000).catch(() => this.host.kill());
    await Promise.race([this.exitedP, new Promise((r) => setTimeout(r, 5_000).unref?.())]);
    if (!this.closed) this.host.kill();
  }

  forceClose(): void {
    if (this.closed) return;
    this.closing = true;
    this.host.kill();
  }

  exited(): Promise<void> {
    return this.exitedP;
  }
}
