/**
 * Agents module — the RPC layer over the agent thread system (docs/AGENT-SESSIONS.md; core/src/agents/). Melon runs a
 * provider tool (Claude Code, Codex, Cursor, OpenCode) per Space with the working dir pre-set to the Space's folder.
 * The Core owns threads, turns and items (SQLite, one transaction per command) and runs agents whether or not a client
 * is attached. Every provider process is reached through the RuntimeRegistry guard: never a second process for a
 * native session that is already running (in Melon, a terminal, the Codex app, another Melon).
 *
 * Old clients keep their RPCs for one release: `agents.start/sendMessage/queued/permission/interrupt/compact/set*`
 * are shims over the new commands, and `agents.events` / `agent.event` / `agent.updated` come from the legacy
 * projection (core/src/agents/legacy.ts).
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  availableModels,
  availablePlatforms,
  CLAUDE_INSTALL_POSIX,
  createAdapter,
  detectModels,
  imageMime,
  MODELS,
  quickAuth,
  findNativeSessions,
  native,
  inRoots,
  matchesQuery,
  readNativeHistory,
  scanNativeSessions,
  shortenHome,
  sourceLabel,
  type NativeSession,
  redactSecrets,
  RemoteClaudeAdapter,
  RemoteCodexAdapter,
  readCodexLimits,
  readClaudeLimits,
  readClaudeLimitsFromReply,
  resolveModel,
} from "@melon/agent-adapters";
import { RpcError } from "@melon/rpc-protocol";
import {
  asAgentRunId,
  type AgentAdapter,
  type AgentEvent,
  type AgentRequest,
  type AgentRun,
  type CommandResult,
  type DispatchMode,
  type NativeSessionInfo,
  type PlanLimit,
  type QueueAction,
  type Thread,
  type TurnAttachment,
} from "@melon/types";
import { refreshWindowsPath } from "../platform.js";
import type { CoreContext } from "../ctx.js";
import { computeSnapshot } from "./activity.js";
import type { CoreModule } from "./module.js";
import { agentEnvSecrets, allSecrets, assertSecretName } from "../secrets-store.js";
import { openNativeProviderRuntime, providerAction, setUpNativeProviders } from "../agents/providerRuntimes.js";
import { sshBin } from "../remote/ssh.js";
import { sshAuthArgs, sshEnv } from "../remote/sshAuth.js";
import { logDebug, logWarn } from "../log.js";
import { isPinned, restoreTree } from "./checkpoint.js";
import { mirrorRemoteSessions, syncRemoteNative } from "./nativeRemote.js";
import { AgentService } from "../agents/service.js";
import { ATTENDED_TTL_MS } from "../agents/stream.js";
import { withMelonMcp } from "../agents/mcp/server.js";
import { LegacyAdapterRuntime, type RuntimeFactory } from "../agents/runtimes.js";
import { openCodexRuntime } from "../agents/codexRuntime.js";
import { claudeForkRecord, forkPoint, requireForkable } from "../agents/fork.js";
import { openClaudeRuntime } from "../agents/claudeRuntime.js";
import { CONTINUE_PROMPT, publicThread, type Caller } from "../agents/model.js";
import { claudeLogPath } from "../agents/monitor/claude.js";
import { MAX_WAIT_MS } from "../agents/orchestrator.js";
import { SUBSCRIBER_ID } from "../agents/subscriptions.js";
import { DRAFT_MAX_CHARS } from "../agents/drafts.js";
import { sessionAvailability } from "../agents/native/sessions.js";

/** A provider's own session id (Claude's UUID, Codex's thread id): never a path. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `agents.searchSessions` params, checked: they come from a web tool or a remote device. */
export function searchParams(p: unknown): { scope: "space" | "all"; query: string; offset: number; limit: number } {
  const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
  const bad = (m: string) => new RpcError("invalid_params", m);
  if (o.scope !== undefined && o.scope !== "space" && o.scope !== "all") throw bad('scope must be "space" or "all".');
  if (o.query !== undefined && (typeof o.query !== "string" || o.query.length > 200)) throw bad("query must be text of at most 200 characters.");
  const int = (v: unknown, name: string, min: number, max: number, dflt: number) => {
    if (v === undefined) return dflt;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(`${name} must be a whole number from ${min} to ${max}.`);
    return v;
  };
  return {
    scope: (o.scope as "space" | "all" | undefined) ?? "space",
    query: ((o.query as string | undefined) ?? "").trim(),
    offset: int(o.offset, "offset", 0, 100_000, 0),
    limit: int(o.limit, "limit", 1, 100, 30),
  };
}

/** `agents.importSession` params, checked. */
export function importParams(p: unknown): { provider: "claude" | "codex"; sessionId: string; scope: "space" | "all"; inSpaceFolder: boolean } {
  const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
  const bad = (m: string) => new RpcError("invalid_params", m);
  if (o.provider !== "claude" && o.provider !== "codex") throw bad('provider must be "claude" or "codex".');
  if (typeof o.sessionId !== "string" || !SESSION_ID.test(o.sessionId)) throw bad("sessionId isn't a session id.");
  if (o.scope !== undefined && o.scope !== "space" && o.scope !== "all") throw bad('scope must be "space" or "all".');
  if (o.inSpaceFolder !== undefined && typeof o.inSpaceFolder !== "boolean") throw bad("inSpaceFolder must be true or false.");
  return { provider: o.provider, sessionId: o.sessionId, scope: (o.scope as "space" | "all" | undefined) ?? "space", inSpaceFolder: o.inSpaceFolder === true };
}

const DISPATCH_MODES: ReadonlySet<string> = new Set(["auto", "start", "queue", "steer", "restart", "defer"]);
const QUEUE_ACTIONS: ReadonlySet<string> = new Set(["list", "edit", "cancel", "reorder", "promote_to_steer", "send_now", "resume"]);
const COMMAND_ID = /^[A-Za-z0-9:_.-]{1,128}$/;

/** A client's commandId (checked) or a fresh one for calls that don't send one (old clients). */
function commandIdOf(p: { commandId?: unknown }, required = false): string {
  if (p.commandId === undefined || p.commandId === null || p.commandId === "") {
    if (required) throw new RpcError("invalid_params", "commandId is required.");
    return `c_${randomUUID()}`;
  }
  if (typeof p.commandId !== "string" || !COMMAND_ID.test(p.commandId)) throw new RpcError("invalid_params", "commandId must be 1–128 letters, digits or :_.-");
  return p.commandId;
}
function threadIdOf(p: { threadId?: unknown; runId?: unknown }): string {
  const id = p.threadId ?? p.runId;
  if (typeof id !== "string" || !id) throw new RpcError("invalid_params", "threadId is required.");
  return id;
}
/** Who's calling (set by the transport, never by the client: "pane:<origin>", "dev:<device>"). */
function callerOf(p: unknown): Caller {
  const c = (p as { __client?: unknown } | undefined)?.__client;
  return { client: typeof c === "string" && c ? c : "pane:app" };
}
function subscriberOf(p: { subscriberId?: unknown }): string | undefined {
  const s = p.subscriberId;
  if (s === undefined || s === null || s === "") return undefined;
  if (typeof s !== "string" || !SUBSCRIBER_ID.test(s)) throw new RpcError("invalid_params", "subscriberId must be 1–128 letters, digits or :_.-");
  return s;
}
function attachmentsOf(v: unknown): TurnAttachment[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 32) throw new RpcError("invalid_params", "attachments must be a list of at most 32.");
  return v.map((a) => {
    if (!a || typeof a !== "object" || !["image", "file", "text"].includes((a as TurnAttachment).kind)) throw new RpcError("invalid_params", "bad attachment");
    return a as TurnAttachment;
  });
}

/** Tests: a scripted runtime factory and no background monitor loop. */
export interface AgentsModuleOptions {
  runtimeFactory?: RuntimeFactory;
  noMonitorLoop?: boolean;
}

/** Environment variables a client asks for when it starts a session, held to the rule secrets are: none that would make
 *  the agent's process load other code or run another program. */
export function requestedEnv(asked: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!asked || typeof asked !== "object") return out;
  for (const [name, value] of Object.entries(asked)) {
    if (typeof value !== "string") continue;
    try {
      assertSecretName(name);
    } catch {
      continue;
    }
    out[name] = value;
  }
  return out;
}

export const agentsModule = (ctx: CoreContext, opts: AgentsModuleOptions = {}): CoreModule => {
  // Images a tool returned are files beside the run, not base64 in the log: the event keeps a `ref` (agents.media).
  const mediaDir = (runId: string): string => join(ctx.config.home, "agent-media", runId.replace(/[^\w-]/g, "_"));
  let mediaSeq = 0;
  const storeImages = (runId: string, event: AgentEvent): AgentEvent => {
    if (event.t !== "tool_result" || !event.images?.some((i) => i.data)) return event;
    const images = event.images.map((img) => {
      if (!img.data) return img;
      const ref = `${Date.now()}-${++mediaSeq}.${(img.mime.split("/")[1] ?? "png").replace(/[^a-z0-9]/gi, "")}`;
      try {
        mkdirSync(mediaDir(runId), { recursive: true });
        writeFileSync(join(mediaDir(runId), ref), Buffer.from(img.data, "base64"));
        return { mime: img.mime, ref };
      } catch (e) {
        logWarn("agents", `could not store an image from run ${runId}`, e);
        return { mime: img.mime };
      }
    });
    return { ...event, images };
  };
  // Stored secret values, so a provider error that echoes one never reaches the transcript or the UI.
  let secretCache: { at: number; values: string[] } | null = null;
  const secretValues = (): string[] => {
    if (!secretCache || Date.now() - secretCache.at > 30_000) {
      secretCache = { at: Date.now(), values: Object.values(allSecrets(ctx.config.home)) };
    }
    return secretCache.values;
  };
  // Usage limits the providers reported, so the platform list can say "limited until …" (T3 steers new threads away).
  const limits = new Map<string, { window?: string; resetsAt?: number }>();
  // The subscription's usage windows as last reported, per provider and machine ("claude", "claude@host"), so a new or
  // idle session can show them before it runs a turn. Accounts are per machine, so an SSH host keeps its own.
  // Kept on disk too: a restart (an update, a crash) used to forget them, and a server's devices then showed no weekly
  // usage until one of its sessions ran a turn again.
  const planFile = join(ctx.config.home, "plan-limits.json");
  const planLimits = new Map<string, Map<string, PlanLimit>>();
  try {
    const saved = JSON.parse(readFileSync(planFile, "utf8")) as Record<string, PlanLimit[]>;
    for (const [k, list] of Object.entries(saved)) planLimits.set(k, new Map(list.map((l) => [l.window, l])));
  } catch {
    /* none yet */
  }
  let planSave: ReturnType<typeof setTimeout> | null = null;
  const savePlanLimits = (): void => {
    if (planSave) return;
    planSave = setTimeout(() => {
      planSave = null;
      try {
        writeFileSync(planFile, JSON.stringify(Object.fromEntries([...planLimits].map(([k, m]) => [k, [...m.values()]]))));
      } catch {
        /* best effort */
      }
    }, 2000);
    planSave.unref?.();
  };
  const notePlanLimit = (key: string, e: Extract<AgentEvent, { t: "rate_limit" }>): void => {
    if (!e.window || typeof e.utilization !== "number") return;
    const m = planLimits.get(key) ?? new Map<string, PlanLimit>();
    m.set(e.window, { window: e.window, used: e.utilization, status: e.status, at: Date.now(), ...(e.resetsAt ? { resetsAt: e.resetsAt } : {}) });
    planLimits.set(key, m);
    savePlanLimits();
  };
  // A manual refresh asks Codex directly (a session reports Claude's with each reply; nothing else reads it without one).
  // Concurrent refreshes share one probe.
  let codexUsageProbe: Promise<void> | null = null;
  const refreshCodexUsage = (): Promise<void> =>
    (codexUsageProbe ??= readCodexLimits({ ...process.env, ...agentEnvSecrets(ctx.config.home) })
      .then((events) => {
        for (const e of events) if (e.t === "rate_limit") notePlanLimit("codex", e);
      })
      .catch(() => {})
      .finally(() => {
        codexUsageProbe = null;
      }));
  // Claude has no running process to ask between turns, so a manual refresh (and a session that opens with nothing known)
  // starts a short probe: Claude Code's init handshake, then its /usage data. One at a time, and not more often than 60 s.
  let claudeUsageProbe: Promise<void> | null = null;
  let claudeProbedAt = 0;
  let claudeReplyProbedAt = 0;
  const refreshClaudeUsage = (force = false): Promise<void> => {
    if (claudeUsageProbe) return claudeUsageProbe;
    if (!force && Date.now() - claudeProbedAt < 60_000) return Promise.resolve();
    claudeProbedAt = Date.now();
    const env = { ...process.env, ...agentEnvSecrets(ctx.config.home) };
    // The /usage call, and when Claude won't answer it (a setup-token login) one tiny reply's rate-limit event.
    return (claudeUsageProbe = readClaudeLimits(env)
      .then((events) => {
        // A real (if tiny) request: only on a manual refresh, or at most every 10 minutes for a session that opens with nothing known.
        if (events.length || (!force && Date.now() - claudeReplyProbedAt < 600_000)) return events;
        claudeReplyProbedAt = Date.now();
        return readClaudeLimitsFromReply(env);
      })
      .then((events) => {
        for (const e of events) if (e.t === "rate_limit") notePlanLimit("claude", e);
      })
      .catch(() => {})
      .finally(() => {
        claudeUsageProbe = null;
      }));
  };
  /** Windows still current: one past its reset no longer says how much is used. */
  const currentPlanLimits = (key: string): PlanLimit[] | undefined => {
    const now = Date.now();
    const list = [...(planLimits.get(key)?.values() ?? [])].filter((l) => !l.resetsAt || l.resetsAt > now);
    return list.length ? list : undefined;
  };

  /** The adapter for a run: on a plain-SSH Space the provider CLI runs ON the host (same protocol as local). */
  const adapterFor = (harness: string, remote: { host: string; path: string } | null): AgentAdapter => {
    if (!remote) return createAdapter(harness as never);
    const auth = { args: () => sshAuthArgs(remote.host), env: () => sshEnv(remote.host) };
    if (harness === "claude") return new RemoteClaudeAdapter(remote.host, remote.path, auth);
    if (harness === "codex") return new RemoteCodexAdapter(remote.host, remote.path, auth);
    throw new Error(`${harness} can't run on a remote host yet. Pick a Claude or GPT model for this Space.`);
  };

  /** What the first runtime of a thread started by `agents.start` gets (the request's own extras: env, thinking, …). */
  const startRequests = new Map<string, Omit<AgentRequest, "prompt" | "cwd" | "model">>();
  /** Thread → the SSH host its provider runs on (plain-SSH Spaces), for the plan-limit key. */
  const sshHosts = new Map<string, string>();

  const onRaw = (threadId: string, raw: AgentEvent): AgentEvent => {
    const e = storeImages(threadId, raw);
    service.rawLegacy(threadId, e);
    return e;
  };

  setUpNativeProviders(ctx.config.home);

  // The runtime of a thread: today's adapters, wrapped (WP2/WP3 replace them with native ProviderRuntimes).
  const factory: RuntimeFactory = async (spec) => {
    const t = spec.thread;
    const space = await ctx.store.getSpace(t.spaceId);
    if (!space) throw new RpcError("not_found", "This session's Space was removed.");
    const ssh = space.folder?.ssh;
    const mock = t.provider === "mock";
    if (mock && !process.env.MELON_ENABLE_MOCK_AGENT) throw new RpcError("unavailable", "The mock agent isn't enabled.");
    const model = resolveModel(t.model ?? "");
    const harness = mock ? "mock" : t.provider;
    // Grok Build and Antigravity: native runtimes only, on the machine that owns the Space.
    if (t.provider === "cursor" || t.provider === "antigravity") {
      if (ssh) throw new RpcError("unavailable", `${t.provider === "cursor" ? "Grok Build" : "Antigravity"} can't run on a plain-SSH host. Pick a Claude or GPT model for this Space.`);
      const first = startRequests.get(t.threadId);
      startRequests.delete(t.threadId);
      let keyTypes = service.legacy.keyTypes.get(t.threadId);
      if (!keyTypes) service.legacy.keyTypes.set(t.threadId, (keyTypes = new Map()));
      return openNativeProviderRuntime(t, spec, {
        ...(model.modelArg ? { modelArg: model.modelArg } : {}),
        env: { ...agentEnvSecrets(ctx.config.home), ...requestedEnv(first?.extra?.env) },
        keyTypes,
        onLegacy: (e) => onRaw(t.threadId, e),
      });
    }
    const adapter = adapterFor(harness, ssh ? { host: ssh, path: t.cwd } : null);
    if (ssh) {
      service.sshThreads.add(t.threadId);
      sshHosts.set(t.threadId, ssh);
    }
    const first = startRequests.get(t.threadId);
    startRequests.delete(t.threadId);
    const extra: Record<string, unknown> = {
      ...(first?.extra ?? {}),
      env: { ...agentEnvSecrets(ctx.config.home), ...requestedEnv(first?.extra?.env) },
      permissionMode: t.permissionMode ?? "auto",
      ...(t.effort ? { effort: t.effort } : {}),
      ...(ssh ? { ssh, remotePath: t.cwd } : {}),
      // Melon's MCP server for this process (docs/AGENT-SESSIONS.md §14.1): the adapter registers it as `melon`.
      ...(spec.mcp ? { melonMcp: spec.mcp } : {}),
    };
    delete extra.forkFromRunId;
    let mode = spec.mode;
    // Claude: the id Melon chose. If Claude already wrote that session (an earlier start that never reported in), resume it.
    if (mode === "start" && spec.chosenId && t.provider === "claude" && !ssh && existsSync(claudeLogPath(t.cwd, spec.chosenId))) mode = "resume";
    const resumeId = mode === "resume" ? (spec.resumeId ?? spec.chosenId) : mode === "fork" ? spec.resumeId : undefined;
    if (t.provider === "claude" && !ssh && spec.chosenId && mode !== "resume") extra.sessionId = spec.chosenId;
    if (mode === "fork") {
      extra.fork = true;
      // The older adapters' names for the fork point (Claude over plain SSH; Codex with MELON_CODEX_LEGACY).
      if (spec.atNativeId) extra[t.provider === "codex" ? "lastTurnId" : "resumeSessionAt"] = spec.atNativeId;
    }
    if (mode === "resume" && spec.resumeInterrupted && t.provider === "claude")
      extra.env = { ...(extra.env as Record<string, string>), CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1", CLAUDE_CODE_RESUME_REASON: "user_resume" };
    const request: Omit<AgentRequest, "prompt"> = {
      cwd: t.cwd,
      ...(model.modelArg ? { model: model.modelArg } : {}),
      ...(resumeId ? { resumeSessionId: resumeId } : {}),
      ...(first?.contextFiles ? { contextFiles: first.contextFiles } : {}),
      extra,
    };
    // Claude on this machine: the native runtime (WP2). MELON_CLAUDE_LEGACY=1 keeps today's adapter; SSH Spaces keep it
    // until remote-claude is ported.
    if (t.provider === "claude" && !ssh && process.env.MELON_CLAUDE_LEGACY !== "1") {
      let keyTypes = service.legacy.keyTypes.get(t.threadId);
      if (!keyTypes) service.legacy.keyTypes.set(t.threadId, (keyTypes = new Map()));
      return openClaudeRuntime(t, { ...spec, mode, ...(resumeId ? { resumeId } : {}) }, {
        env: extra.env as Record<string, string>,
        ...(extra.thinking === false ? { thinking: false } : {}),
        mediaDir: mediaDir(t.threadId),
        ...(process.env.MELON_RECORD_AGENT === "1" ? { recordDir: join(ctx.config.home, "agent-records") } : {}),
        keyTypes,
        onLegacy: (e) => onRaw(t.threadId, e),
      });
    }
    // Codex: the native app-server runtime (WP3). MELON_CODEX_LEGACY=1 keeps today's adapter.
    if (t.provider === "codex" && process.env.MELON_CODEX_LEGACY !== "1") {
      let keyTypes = service.legacy.keyTypes.get(t.threadId);
      if (!keyTypes) service.legacy.keyTypes.set(t.threadId, (keyTypes = new Map()));
      return openCodexRuntime(t, { ...spec, mode, ...(resumeId ? { resumeId } : {}) }, {
        ...(ssh ? { ssh: { host: ssh, auth: { args: () => sshAuthArgs(ssh), env: () => sshEnv(ssh) } } } : {}),
        ...(model.modelArg ? { modelArg: model.modelArg } : {}),
        env: extra.env as Record<string, string>,
        holder: (id) => service.monitor.check(id),
        keyTypes,
        onLegacy: (e) => onRaw(t.threadId, e),
      });
    }
    return new LegacyAdapterRuntime(t.provider, adapter, request, (e) => onRaw(t.threadId, e));
  };

  /** Spaces on a plain-SSH host (their agents' files and processes are there): Space id → host. */
  const sshSpaces = new Map<string, string>();
  const service: AgentService = new AgentService(ctx, {
    // Every provider process gets its MCP session (and its token is revoked when it exits).
    factory: withMelonMcp(ctx, opts.runtimeFactory ?? factory),
    ...(opts.noMonitorLoop ? { noMonitorLoop: true } : {}),
    // Plain-SSH threads: their native files are on the host, mirrored here by byte range (§15).
    sshHostOf: (threadId: string): string | undefined => {
      const sp: string | undefined = service.store.threadSpace(threadId);
      return sp ? sshSpaces.get(sp) : undefined;
    },
    nativeRemote: {
      sync: (threadId, host, t, nativeId) => syncRemoteNative(ctx.config.home, host, { threadId, provider: t.provider, nativeId, cwd: t.cwd }),
    },
    isRemote: (threadId: string): boolean => {
      const sp: string | undefined = service.store.threadSpace(threadId);
      return !!sp && sshSpaces.has(sp);
    },
    // The native runtimes report the plan's windows with their replies (and Claude on session start): keep them for the
    // platform list too, so another session or a fresh one shows them. Without this only the old path ever did.
    onLimits: (threadId, l) => {
      const provider = service.store.getThread(threadId)?.provider ?? "claude";
      const host = sshHosts.get(threadId);
      const m = planLimits.get(host ? `${provider}@${host}` : provider) ?? new Map<string, PlanLimit>();
      m.set(l.window, l);
      planLimits.set(host ? `${provider}@${host}` : provider, m);
      savePlanLimits();
    },
    legacy: {
      redact: (text) => redactSecrets(text, secretValues()),
      onRaw: (threadId, event) => {
        if (event.t !== "rate_limit") return;
        const t = service.store.getThread(threadId);
        const provider = t?.provider ?? "claude";
        const host = sshHosts.get(threadId);
        notePlanLimit(host ? `${provider}@${host}` : provider, event);
        const lim = limits.get(provider);
        if (event.status === "rejected") limits.set(provider, { window: event.window, resetsAt: event.resetsAt });
        else if (!lim || !event.window || lim.window === event.window) limits.delete(provider);
      },
    },
  });
  ctx.runtime.localThread = (id) => service.store.hasThread(id);
  ctx.runtime.backgroundAgents = () => service.registry.withBackgroundWork().length;
  // Background work starts and ends between turns: keep `melon-service status` (busy.json) current for the SSH update.
  const busyTimer = setInterval(() => service.legacy.recordBusy(), 10_000);

  // ── presence: which sessions a person is working in right now (any device) ─────────────────────────────────
  const attendance = new Map<string, number>();
  const expiry = new Map<string, ReturnType<typeof setTimeout>>();
  service.hub.attendedAt = (id) => attendance.get(id) ?? 0;
  service.legacy.flags = (t) => {
    const s = service.hub.summary(t);
    return { unseen: s.unseen, attended: !!s.attended };
  };
  /** Tell every device (the shell stream, the run feed) how a thread stands now. */
  function announce(threadId: string): void {
    const t = service.store.getThread(threadId);
    if (!t) return;
    ctx.bus.emit("agent.shell", { summary: service.hub.summary(t) });
    service.legacy.refreshRun(threadId);
  }
  const standing = (threadId: string): string => {
    const t = service.store.getThread(threadId);
    if (!t) return "";
    const s = service.hub.summary(t);
    return `${s.unseen}|${!!s.attended}`;
  };
  busyTimer.unref?.();
  service.legacy.onRunsChanged = () => ctx.bus.emit("activity.updated", { snapshot: computeSnapshot(ctx) });

  /** Which provider CLIs a plain-SSH host has (cached a minute per host): the agent runs there, not here. */
  const hostProbe = new Map<string, { at: number; p: Promise<Record<string, string | null>> }>();
  const probeHost = (host: string, force: boolean): Promise<Record<string, string | null>> => {
    const hit = hostProbe.get(host);
    if (hit && !force && Date.now() - hit.at < 60_000) return hit.p;
    const p = new Promise<Record<string, string | null>>((resolve) => {
      const script = "for b in claude codex; do printf '%s=' $b; command -v $b >/dev/null 2>&1 && $b --version 2>/dev/null | head -1 || echo; done";
      execFile(sshBin(), [...sshAuthArgs(host), "-o", "ConnectTimeout=10", host, `bash -lc ${JSON.stringify(script)}`], { timeout: 25_000, env: sshEnv(host) }, (err, out) => {
        const res: Record<string, string | null> = {};
        for (const line of String(out ?? "").split("\n")) {
          const m = /^(claude|codex)=(.*)$/.exec(line.trim());
          if (m) res[m[1]!] = m[2]!.trim() || null;
        }
        if (err && !Object.keys(res).length) res.error = (err as Error).message;
        resolve(res);
      });
    });
    hostProbe.set(host, { at: Date.now(), p });
    return p;
  };

  /** "Usage limit reached until …" on a platform the provider reported as rate-limited. */
  const withLimits = (list: Awaited<ReturnType<typeof availablePlatforms>>) =>
    list.map((p0) => {
      const plan = currentPlanLimits(p0.id);
      const p = plan ? { ...p0, planLimits: plan } : p0;
      const lim = limits.get(p.id);
      if (!lim || !p.health || (lim.resetsAt && lim.resetsAt < Date.now())) return p;
      const when = lim.resetsAt ? ` until ${new Date(lim.resetsAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "";
      return { ...p, health: { ...p.health, status: "warning" as const, message: `Usage limit reached${lim.window ? ` (${lim.window.replace(/_/g, " ")})` : ""}${when}.` } };
    });

  /** A Space's folder as saved and as the system resolves it: the CLIs record the resolved path (/private/tmp, not /tmp). */
  async function spaceRoots(root: string | undefined): Promise<string[]> {
    if (!root) return [];
    const real = await realpath(root).catch(() => root);
    return [...new Set([root, real])];
  }
  const mirrors = new Map<string, { at: number; p: ReturnType<typeof mirrorRemoteSessions> }>();
  interface SessionScope {
    roots: string[];
    exact: boolean;
    env?: NodeJS.ProcessEnv;
    /** The home folder of the machine the sessions are on (paths are shown as "~/…" against it). */
    home?: string;
    /** The Space's own folder as that machine spells it. */
    spaceDir: string;
    /** On a plain-SSH host (read from a mirror): its folders can't be checked from here. */
    remote: boolean;
  }
  /** Where a Space's sessions come from. A Space with no folder of its own works in the home folder, and the home
   *  folder holds every project on the machine: only sessions run in it directly belong to that Space. */
  async function sessionScope(space: Awaited<ReturnType<typeof ctx.requireSpace>>, all = false): Promise<SessionScope> {
    const host = space.folder?.ssh;
    if (host) {
      // A plain-SSH host keeps them in its own home: mirror this folder's candidates (or every folder's, capped), then
      // scan the mirror.
      const path = space.folder?.path ?? "~";
      const exact = path === "~" || path === "~/" || /^\/(home|Users)\/[^/]+\/?$/.test(path) || path === "/root";
      const key = `${host}\0${path}${all ? "\0all" : ""}`;
      let hit = mirrors.get(key);
      if (!hit || Date.now() - hit.at > (all ? 120_000 : 15_000)) {
        hit = { at: Date.now(), p: mirrorRemoteSessions(ctx.config.home, host, path, exact, all) };
        mirrors.set(key, hit);
        hit.p.catch(() => mirrors.delete(key));
      }
      const m = await hit.p;
      return { roots: [m.root], exact, env: { ...process.env, ...m.env }, home: m.home, spaceDir: m.root, remote: true };
    }
    const root = ctx.spaceRoot(space);
    const home = homedir().replace(/\/+$/, "");
    const exact = !space.folder?.path || root.replace(/\/+$/, "") === home;
    return { roots: await spaceRoots(root), exact, home, spaceDir: root, remote: false };
  }

  /** Native session id → the Melon thread linked to it (picked up, or started in Melon) and its Space. */
  function linkedSessions(): Map<string, { runId: string; spaceId: AgentRun["spaceId"]; title?: string }> {
    const linked = new Map<string, { runId: string; spaceId: AgentRun["spaceId"]; title?: string }>();
    const threads = new Map(service.store.listThreads().map((t) => [t.threadId as string, t]));
    const entry = (t: Thread) => ({ runId: t.threadId, spaceId: t.spaceId, ...(t.title ? { title: t.title } : {}) });
    for (const ref of service.store.listRefs()) {
      const t = threads.get(ref.threadId);
      if (t) linked.set(ref.nativeId, entry(t));
    }
    for (const t of threads.values()) if (t.imported) linked.set(t.imported.sessionId, entry(t));
    return linked;
  }

  const isDir = (p: string) => stat(p).then((st) => st.isDirectory(), () => false);

  /** A listed session as the agent tool shows it: where it ran (short), whether that's this Space's folder, whether the
   *  folder still exists (this machine only), and the other Space it's already open in. */
  async function sessionInfo(s: NativeSession, sc: SessionScope, spaceId: string, linked: Map<string, { runId: string; spaceId: AgentRun["spaceId"]; title?: string }>, spaceNames: () => Promise<Map<string, string>>): Promise<NativeSessionInfo> {
    const { path: _path, source, ...rest } = s;
    const link = linked.get(s.sessionId);
    const inSpace = sc.roots.length > 0 && inRoots(s.cwd, sc.roots, sc.exact);
    return {
      ...rest,
      sourceLabel: sourceLabel(s.provider, source),
      folder: shortenHome(s.cwd, sc.home),
      inSpace,
      ...(!sc.remote && !(await isDir(s.cwd)) ? { missing: true } : {}),
      // Open in a Space that still exists: named. One whose Space was deleted opens here (it moves).
      ...(link && link.spaceId !== spaceId && (await spaceNames()).has(link.spaceId) ? { openIn: (await spaceNames()).get(link.spaceId)! } : {}),
      // The name it was given in Melon (a rename from before Melon wrote names into the session file too).
      ...(link?.title ? { title: link.title } : {}),
      ...(link && link.spaceId === spaceId ? { runId: asAgentRunId(link.runId) } : {}),
    };
  }

  const runOf = (threadId: string): AgentRun | undefined => ctx.runtime.agentRuns.get(threadId) ?? service.legacy.refreshRun(threadId, false);
  const requireThread = (threadId: string): Thread => {
    service.ensureFolded(threadId);
    const t = service.store.getThread(threadId);
    if (!t || t.deletedAt) throw new RpcError("not_found", "That session is no longer available.");
    return publicThread(t);
  };
  const legacyNotice = (threadId: string, text: string): void => service.rawLegacy(threadId, { t: "message", role: "system", text });

  /** Dispatch with the holder checked first when Melon doesn't have the session (§7.4 step 3, ahead of the guard). */
  async function dispatch(threadId: string, text: string, mode: DispatchMode, caller: Caller, o: { commandId: string; attachments?: TurnAttachment[]; targetTurnId?: string; followUp?: "queue" | "steer"; origin?: "continuation"; continues?: string }): Promise<CommandResult> {
    const t = requireThread(threadId);
    const sp = await ctx.store.getSpace(t.spaceId).catch(() => null);
    if (sp && !sp.folder?.ssh) text = absoluteAttachments(text, ctx.spaceRoot(sp));
    if (lostSession(t)) throw new RpcError("unavailable", "This session can no longer be resumed (no provider session was saved). Start a new session.", { reason: "no_native_session" });
    if (!service.registry.has(threadId) && !t.activeTurnId) await service.precheck(threadId);
    return service.orch.execute(
      {
        type: "turn.dispatch",
        commandId: o.commandId,
        threadId,
        text,
        mode,
        ...(o.attachments ? { attachments: o.attachments } : {}),
        ...(o.targetTurnId ? { targetTurnId: o.targetTurnId } : {}),
        ...(o.followUp ? { followUp: o.followUp } : {}),
        ...(o.origin ? { origin: o.origin } : {}),
        ...(o.continues ? { continues: o.continues } : {}),
      },
      caller,
    );
  }

  /** Claude's `resumeSessionAt` for a fork of `threadId` at `atItemId` (from its session file). */
  async function claudeForkAt(threadId: string, atItemId?: string): Promise<string | undefined> {
    const t = service.store.getThread(threadId);
    if (!t) return undefined;
    const p = forkPoint(service.store, threadId, atItemId);
    const ref = service.store.getRef(threadId);
    const pending = ref?.strength === "strong" ? undefined : t.internal?.forkFrom;
    // A fork not written to yet: its end is the end it was forked at; earlier replies are in the original's file.
    if (pending && !p.next) return pending.atNativeId;
    const path = await service.native.fileOf(pending?.threadId ?? threadId);
    if (!path) return undefined;
    return (await claudeForkRecord(path, p)) ?? (p.next ? undefined : native.claudeLastUuid(path));
  }

  /** A thread that ran turns but never saved its provider session can't carry on (it would silently start over). */
  function lostSession(t: Thread): boolean {
    return t.provider !== "mock" && !t.nativeRef && t.counts.turns > 0 && !service.registry.has(t.threadId) && !t.activeTurnId && t.origin !== "fork";
  }

  /** The live index (§9.1): while a client lists earlier sessions (last 10 min), a change in the provider folders
   *  tells every client to re-ask (`agent.sessionsChanged`, debounced). */
  let listedAt = 0;
  let indexStop: ReturnType<typeof setTimeout> | null = null;
  const sessionIndex = new native.NativeIndex({ onChange: () => ctx.bus.emit("agent.sessionsChanged", { at: Date.now() }) });
  const watchSessions = (): void => {
    listedAt = Date.now();
    sessionIndex.start();
    if (indexStop) return;
    const check = (): void => {
      if (Date.now() - listedAt > 10 * 60_000) {
        sessionIndex.stop();
        indexStop = null;
        return;
      }
      indexStop = setTimeout(check, 60_000);
      indexStop.unref?.();
    };
    indexStop = setTimeout(check, 60_000);
    indexStop.unref?.();
  };
  const heldSessions = (list: NativeSession[]) =>
    sessionAvailability(list, { ownPids: service.registry.ownPids() }).catch(() => new Map<string, NonNullable<NativeSessionInfo["availability"]>>());

  let unsubscribe: (() => void) | null = null;
  const self: CoreModule = {
    name: "agents",
    async init() {
      try {
        for (const s of await ctx.store.listSpaces()) if (s.folder?.ssh) sshSpaces.set(s.id, s.folder.ssh);
      } catch (e) {
        logWarn("agents", "could not list Spaces", e);
      }
      // A deleted Space's agents would otherwise keep working (and holding their provider processes) with no tab left.
      unsubscribe = ctx.bus.subscribe((event, payload) => {
        if (event === "space.updated") {
          const s = (payload as { space: { id: string; folder?: { ssh?: string } } }).space;
          if (s.folder?.ssh) sshSpaces.set(s.id, s.folder.ssh);
          else sshSpaces.delete(s.id);
          return;
        }
        if (event !== "space.removed") return;
        const spaceId = (payload as { id: string }).id;
        sshSpaces.delete(spaceId);
        // Stop what runs there (a turn still starting never reaches its provider), then close the processes.
        for (const t of service.store.listThreads(spaceId)) {
          if (!t.activeTurnId) continue;
          try {
            service.run({ type: "turn.interrupt", commandId: "", threadId: t.threadId });
          } catch (e) {
            logWarn("agents", `could not stop ${t.threadId} of a removed Space`, e);
          }
        }
        for (const threadId of service.registry.liveThreads()) {
          if (service.store.threadSpace(threadId) !== spaceId) continue;
          void service.registry.release(threadId);
        }
      });
      service.init();
    },
    handlers: {
      "agents.models": () => availableModels(),
      // Sessions started outside Melon in this Space's folder (T3's import). Each is marked with the Melon session
      // already linked to it, so one picked up before, or started in Melon, isn't offered twice.
      "agents.nativeSessions": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        const { roots, exact, env } = await sessionScope(space);
        if (!roots.length) return [];
        const linked = linkedSessions();
        const found = await scanNativeSessions({ roots, exact, ...(env ? { env } : {}) });
        watchSessions();
        const held = space.folder?.ssh ? new Map() : await heldSessions(found);
        return found.map(({ path: _path, source, ...s }) => {
          const runId = linked.get(s.sessionId)?.runId;
          const availability = held.get(`${s.provider}:${s.sessionId}`);
          const info = { ...s, sourceLabel: sourceLabel(s.provider, source), ...(availability ? { availability } : {}) };
          return runId ? { ...info, runId: asAgentRunId(runId) } : info;
        });
      },

      // A page of earlier sessions, from this Space's folder or every folder on the Space's machine, searchable. Ones
      // already open in this Space are left out (they're its own sessions).
      "agents.searchSessions": async (params) => {
        const { scope, query, offset, limit } = searchParams(params);
        const space = await ctx.requireSpace(params.spaceId);
        const sc = await sessionScope(space, scope === "all");
        const linked = linkedSessions();
        const notHere = (s: NativeSession) => linked.get(s.sessionId)?.spaceId !== space.id;
        let page: NativeSession[];
        let more: { hasMore: boolean; matched: number; complete: boolean };
        if (scope === "all") {
          const r = await findNativeSessions({ ...(sc.env ? { env: sc.env } : {}), query, offset, limit, filter: notHere, ...(sc.home ? { home: sc.home } : {}) });
          page = r.sessions;
          more = { hasMore: r.hasMore, matched: r.matched, complete: r.complete };
        } else {
          const found = sc.roots.length ? await scanNativeSessions({ roots: sc.roots, exact: sc.exact, ...(sc.env ? { env: sc.env } : {}) }) : [];
          const hits = found.filter((s) => notHere(s) && matchesQuery(s, query, sc.home));
          page = hits.slice(offset, offset + limit);
          more = { hasMore: hits.length > offset + limit, matched: hits.length, complete: true };
        }
        let names: Promise<Map<string, string>> | null = null;
        const spaceNames = () => (names ??= Promise.resolve(ctx.store.listSpaces()).then((l) => new Map(l.map((x) => [x.id as string, x.name]))));
        watchSessions();
        // Each row says when another program has it open or is running it (§9.1); this machine's sessions only.
        const held = sc.remote ? new Map() : await heldSessions(page);
        const sessions = await Promise.all(page.map((s) => sessionInfo(s, sc, space.id, linked, spaceNames)));
        return {
          sessions: sessions.map((x) => {
            const a = held.get(`${x.provider}:${x.sessionId}`);
            return a ? { ...x, availability: a } : x;
          }),
          ...more,
        };
      },

      "agents.importSession": async (params) => {
        const { provider, sessionId, scope, inSpaceFolder } = importParams(params);
        const space = await ctx.requireSpace(params.spaceId);
        const link = linkedSessions().get(sessionId);
        if (link?.spaceId === space.id) return { runId: asAgentRunId(link.runId) };
        if (link) {
          // Its Space was deleted (nowhere to carry it on), or the person asked to bring it here: it moves to this Space.
          const other = await ctx.store.getSpace(link.spaceId);
          // Another device of this computer's app takes no conversation (and the folder it runs in) out of another Space.
          const held = (params as { __held?: unknown }).__held === true;
          if (!held && (!other || params.moveHere === true)) {
            await service.orch.execute({ type: "thread.move", commandId: randomUUID(), threadId: link.runId, spaceId: space.id }, callerOf(params));
            return { runId: asAgentRunId(link.runId) };
          }
          if (held || !other) throw new RpcError("conflict", "That session belongs to another Space on that computer.");
          throw new RpcError("conflict", `That session is already open in ${other.name}. Carry it on there, or move it here.`, { openIn: other.name, canMove: true });
        }
        const sc = await sessionScope(space, scope === "all");
        // Found by id in Melon's own listing of the provider's folders: nothing in the request names a file.
        const native =
          scope === "all"
            ? (await findNativeSessions({ ...(sc.env ? { env: sc.env } : {}), providers: [provider], filter: (s) => s.sessionId === sessionId, limit: 1 })).sessions[0]
            : (await scanNativeSessions({ roots: sc.roots, exact: sc.exact, ...(sc.env ? { env: sc.env } : {}), providers: [provider], sinceMs: 3650 * 24 * 3600_000 })).find(
                (s) => s.sessionId === sessionId,
              );
        if (!native) throw new RpcError("not_found", scope === "all" ? "That session isn't on this machine any more." : "That session isn't in this Space's folder any more.");
        const folder = shortenHome(native.cwd, sc.home);
        const gone = !sc.remote && !(await isDir(native.cwd));
        // Claude Code finds a session by the folder it ran in (its project directory is named after it), so it can only
        // carry on there; Codex finds a thread by id and takes the folder to work in with it.
        if (inSpaceFolder && provider === "claude")
          throw new RpcError("invalid_params", `Claude Code can only carry on a session in the folder it ran in (${folder}).`);
        if (gone && !inSpaceFolder)
          throw new RpcError(
            "not_found",
            provider === "codex"
              ? `The folder this session ran in (${folder}) no longer exists. You can carry it on in this Space's folder instead.`
              : `The folder this session ran in (${folder}) no longer exists, and Claude Code can only carry on a session in the folder it ran in.`,
          );
        const cwd = inSpaceFolder ? sc.spaceDir : native.cwd;
        const outside = !inSpaceFolder && !inRoots(native.cwd, sc.roots, sc.exact);
        const history = await readNativeHistory(provider, native.path);
        const runId = randomUUID();
        const dir = join(ctx.config.spacesDir, space.id, "agents", runId);
        await mkdir(dir, { recursive: true });
        const transcriptPath = join(dir, "transcript.jsonl");
        const imported = { provider, sessionId, at: Date.now(), ...(outside ? { folder } : {}), ...(inSpaceFolder ? { movedFrom: folder } : {}) };
        service.run(
          {
            type: "thread.create",
            commandId: `import_${runId}`,
            thread: {
              threadId: runId,
              spaceId: space.id,
              provider,
              // The session's own model, so it carries on as it was; the platform's default if it never said.
              model: native.model ?? MODELS.find((m) => m.harness === provider)?.id,
              permissionMode: "auto",
              // The provider keys a session to the folder it ran in: resuming from anywhere else would start a new one.
              cwd,
              title: native.title,
              origin: "import",
              imported,
              transcriptPath,
              createdAt: native.startedAt,
              nativeRef: { nativeId: sessionId, strength: "strong", ...(sc.remote ? {} : { path: native.path }) },
              ...(space.folder?.ssh ? { host: space.folder.ssh } : {}),
            },
          },
          callerOf(params),
        );
        // The whole history streams in the background (§9.2): the newest page first (the session opens with it), then
        // everything before it.
        const job = service.native.importThread(runId, sc.remote ? undefined : native.path);
        if (job) await Promise.race([job.recent, new Promise((r) => setTimeout(r, 5000).unref?.())]);
        // Old clients read the history from the legacy log.
        for (const m of history.messages) {
          try {
            service.legacy.agentStore?.appendEvent(runId, { t: "message", role: m.role, text: m.text, at: m.at ?? native.updatedAt });
          } catch (e) {
            logWarn("agents", `could not store imported history for ${runId}`, e);
          }
        }
        service.legacy.refreshRun(runId);
        return { runId: asAgentRunId(runId) };
      },

      "agents.authStatus": async ({ platform, spaceId }) => {
        const space = spaceId ? await ctx.store.getSpace(spaceId) : null;
        // A plain-SSH Space's agents sign in on the host; the full probe covers those.
        if (space?.folder?.ssh) return { installed: true, signedIn: null };
        return quickAuth(platform);
      },
      "agents.providerAction": async ({ platform, action, spaceId }) => {
        const space = spaceId ? await ctx.store.getSpace(spaceId) : null;
        if (space?.folder?.ssh) throw new RpcError("unavailable", "This can't be done on a plain-SSH host.");
        return providerAction(platform, action);
      },
      "agents.platforms": async ({ force, spaceId, refreshUsage }) => {
        const space = spaceId ? await ctx.store.getSpace(spaceId) : null;
        const host = space?.folder?.ssh;
        // "Check again" after installing a CLI: Windows only hands a new PATH to new processes.
        if (force) await refreshWindowsPath();
        const [all] = await Promise.all([availablePlatforms({ force: Boolean(force) }), refreshUsage && !host ? Promise.all([refreshCodexUsage(), refreshClaudeUsage(true)]) : null]);
        // A plain list with no Claude windows known yet starts a probe in the background (the next list has them).
        if (!host && !refreshUsage && !currentPlanLimits("claude")) void refreshClaudeUsage();
        if (!host) return withLimits(all);
        // Plain-SSH Space: list what the HOST has (Claude Code / Codex run there over SSH).
        const found = await probeHost(host, Boolean(force));
        return all
          .filter((p) => p.id === "claude" || p.id === "codex")
          .map((p) => {
            const v = found[p.id];
            const health = {
              status: v ? ("ready" as const) : ("missing" as const),
              installed: Boolean(v),
              version: v ?? undefined,
              auth: "unknown" as const,
              message: v ? `Runs on ${host}.` : found.error ? `Couldn't reach ${host}.` : `\`${p.id}\` isn't installed on ${host}.`,
              checkedAt: Date.now(),
            };
            const plan = currentPlanLimits(`${p.id}@${host}`);
            // The commands run in the host's shell, not this computer's.
            const posix = { installHint: p.id === "claude" ? CLAUDE_INSTALL_POSIX : p.installHint, powershell: undefined };
            return { ...p, ...posix, available: Boolean(v), health, ...(plan ? { planLimits: plan } : {}) };
          });
      },
      // Dynamic detection runs AFTER auth: merge stored secrets (API keys set via SecretField) over the
      // process env so a freshly-saved key is picked up, then query that platform's real model list.
      "agents.detectModels": ({ platform }) => detectModels(platform, { ...process.env, ...agentEnvSecrets(ctx.config.home) }),

      // ── old-client shims (one release) ───────────────────────────────────────────────────────────────────────
      "agents.start": async (params) => {
        const { spaceId, model } = params;
        const { request } = params;
        const space = await ctx.requireSpace(spaceId);
        const spec = resolveModel(model);
        const remote = space.folder?.ssh;
        let cwd = remote ? (space.folder?.path ?? "~") : ctx.spaceRoot(space);
        // A folder picked for this session (the Space's folder when none): a path in the Space, or any absolute / `~` one.
        const picked = typeof request.cwd === "string" ? request.cwd.trim() : "";
        if (picked && picked !== ".") {
          if (remote) {
            if (!/^(~|\/)/.test(picked)) throw new Error(`Pick a full folder path: ${picked}`);
            cwd = picked;
          } else {
            const abs = ctx.resolveInSpace(space, picked);
            if (!(await isDir(abs))) throw new Error(`No such folder: ${picked}`);
            cwd = abs;
          }
        }
        if (!remote && typeof request.prompt === "string") request.prompt = absoluteAttachments(request.prompt, cwd);
        const harness = process.env.MELON_ENABLE_MOCK_AGENT && model === "mock" ? "mock" : spec.harness;
        if (remote && harness !== "claude" && harness !== "codex") throw new Error(`${harness} can't run on a remote host yet. Pick a Claude or GPT model for this Space.`);
        const runId = randomUUID();
        const dir = join(ctx.config.spacesDir, space.id, "agents", runId);
        await mkdir(dir, { recursive: true });
        const transcriptPath = join(dir, "transcript.jsonl");
        const permissionMode = typeof request.extra?.["permissionMode"] === "string" ? (request.extra["permissionMode"] as string) : "auto";
        const effort = typeof request.extra?.["effort"] === "string" ? (request.extra["effort"] as string) : undefined;
        // Fork: continue from a finished run's provider session in a new run (native fork on both providers).
        const forkFrom = request.extra?.["forkFromRunId"];
        let fork: { threadId: string; nativeId: string } | undefined;
        if (typeof forkFrom === "string") {
          requireForkable(harness);
          const src = service.store.getRef(forkFrom);
          const nativeId = src?.nativeId ?? service.legacy.agentStore?.providerSession(forkFrom) ?? undefined;
          if (!nativeId) throw new Error("That session has no saved provider session to fork from.");
          fork = { threadId: forkFrom, nativeId };
        }
        // Claude (local): Melon picks the session id, so the thread is linked before Claude writes anything (§6).
        const chosen = harness === "claude" && !remote ? randomUUID() : undefined;
        startRequests.set(runId, { ...(request.contextFiles ? { contextFiles: request.contextFiles } : {}), extra: { ...(request.extra ?? {}) } });
        try {
          service.run(
            {
              type: "thread.create",
              commandId: commandIdOf(params as { commandId?: unknown }),
              thread: {
                threadId: runId,
                spaceId: space.id,
                provider: harness,
                title: request.prompt.slice(0, 60),
                cwd,
                model,
                ...(effort ? { effort } : {}),
                permissionMode,
                origin: fork ? "fork" : callerOf(params).client.startsWith("mcp:") ? "mcp" : "melon",
                transcriptPath,
                ...(remote ? { host: remote } : {}),
                ...(fork
                  ? { parentThreadId: fork.threadId, forkFrom: fork }
                  : typeof params.parentThreadId === "string" && callerOf(params).client.startsWith("mcp:")
                    ? { parentThreadId: params.parentThreadId }
                    : {}),
                ...(chosen ? { nativeRef: { nativeId: chosen, strength: "weak" as const } } : {}),
              },
              prompt: { text: request.prompt },
            },
            callerOf(params),
          );
        } catch (e) {
          startRequests.delete(runId);
          throw e;
        }
        return service.legacy.refreshRun(runId)!;
      },

      "agents.list": async ({ spaceId }) => {
        const all = [...ctx.runtime.agentRuns.values()];
        if (!spaceId) return all;
        return all.filter((r) => r.spaceId === spaceId);
      },

      "agents.permission": async (params) => {
        const { runId, requestId, decision } = params;
        try {
          await service.orch.execute({ type: "request.respond", commandId: commandIdOf(params as { commandId?: unknown }), threadId: runId, requestId, decision }, callerOf(params));
        } catch (e) {
          // Old clients answered blindly; an answer that lost the race (or a stale panel) is not an error for them.
          if (!(e instanceof RpcError) || (e.code !== "conflict" && e.code !== "not_found")) throw e;
          logDebug("agents", `permission answer ignored: ${e.message}`);
        }
      },

      "agents.revert": async ({ runId, checkpoint }) => {
        const t = service.store.getThread(runId);
        if (!t) throw new Error("Unknown run");
        if (t.activeTurnId) throw new Error("Wait for the agent to finish before reverting.");
        if (!(await isPinned(t.cwd, runId, checkpoint))) throw new Error("That checkpoint isn't available any more.");
        const paths = await restoreTree(t.cwd, checkpoint);
        service.run({
          type: "thread.revertNote",
          commandId: "",
          threadId: runId,
          text: paths.length ? `Restored ${paths.length} file${paths.length === 1 ? "" : "s"} to how they were before that turn.` : "Files already match that checkpoint.",
        });
        return { paths };
      },

      "agents.interrupt": async (params) => {
        const threadId = threadIdOf(params as { threadId?: unknown; runId?: unknown });
        if (!service.store.hasThread(threadId)) return undefined;
        return service.orch.execute(
          { type: "turn.interrupt", commandId: commandIdOf(params as { commandId?: unknown }), threadId, ...(params.turnId ? { turnId: params.turnId } : {}) },
          callerOf(params),
        );
      },

      "agents.compact": async (params) => {
        const { runId } = params;
        const t = service.store.getThread(runId);
        if (!t) throw new Error("Unknown run");
        if (t.activeTurnId) throw new Error("Wait for the agent to finish this turn first.");
        // The legacy Codex adapter compacts only a live session; the native runtime resumes, then thread/compact/start.
        if (t.provider === "codex" && process.env.MELON_CODEX_LEGACY === "1" && !service.registry.has(runId)) {
          legacyNotice(runId, "Send a message to reopen this session, then compact it.");
          return;
        }
        if (!service.registry.has(runId)) await service.precheck(runId);
        try {
          await service.orch.execute({ type: "thread.compact", commandId: commandIdOf(params as { commandId?: unknown }), threadId: runId }, callerOf(params));
        } catch (e) {
          if (e instanceof RpcError && (e.code === "native_session_busy" || e.code === "unavailable")) legacyNotice(runId, e.message);
          else throw e;
        }
      },

      "agents.queued": async (params) => {
        const { runId, id, action } = params;
        try {
          await service.orch.execute(
            { type: "queue", commandId: commandIdOf(params as { commandId?: unknown }), threadId: runId, turnId: id, action: action === "steer" ? "promote_to_steer" : "cancel" },
            callerOf(params),
          );
        } catch (e) {
          if (!(e instanceof RpcError) || (e.code !== "conflict" && e.code !== "not_found")) throw e;
        }
      },

      "agents.sendMessage": async (params) => {
        const { runId, text, mode } = params;
        // Never drop a prompt silently: the composer keeps the text and shows why.
        if (!service.store.hasThread(runId)) throw new RpcError("not_found", "That session isn't on this Mac or its servers any more, so the message wasn't sent.");
        try {
          // While a turn runs, a follow-up waits in a visible queue (T3's default) unless the user steers it in.
          await dispatch(runId, text, mode === "steer" ? "steer" : "auto", callerOf(params), { commandId: commandIdOf(params as { commandId?: unknown }), followUp: "queue" });
        } catch (e) {
          // Old clients have no ownership banner: say it in the conversation.
          if (e instanceof RpcError && (e.code === "native_session_busy" || e.code === "unavailable" || e.code === "busy")) legacyNotice(runId, e.message);
          else throw e;
        }
      },

      "agents.setModel": async (params) => {
        const { runId, model } = params;
        const t = service.store.getThread(runId);
        if (!t) throw new RpcError("not_found", "That session is no longer available.");
        // A session keeps its platform (as in T3 Code): another platform's model needs a new session.
        const spec = resolveModel(model);
        // Only when the model's platform is certain (a listed model, or a Claude/OpenAI id): a detected id with an
        // unfamiliar name falls back to "claude" in resolveModel and must not be refused on a Cursor/OpenCode session.
        const certain = spec.label !== spec.id || /^(claude|anthropic|gpt|o\d|chatgpt|codex|cursor|antigravity)/i.test(model);
        if (certain && spec.harness !== t.provider && t.provider !== "mock")
          throw new RpcError("invalid_params", "This session can only switch between its own platform's models. Start a new session to use another one.");
        // A session that isn't live right now (restored after a restart) takes the model when it resumes.
        await service.orch.execute({ type: "thread.configure", commandId: commandIdOf(params as { commandId?: unknown }), threadId: runId, model, runtimeModel: spec.modelArg }, callerOf(params));
      },

      "agents.setEffort": async (params) => {
        const { runId, effort } = params;
        if (!service.store.hasThread(runId)) throw new RpcError("not_found", "That session is no longer available.");
        await service.orch.execute({ type: "thread.configure", commandId: commandIdOf(params as { commandId?: unknown }), threadId: runId, effort }, callerOf(params));
      },

      // Melon's MCP server (browser + session control) for one session: off unless the person turns it on. The provider
      // process got (or didn't get) it when it started, so an idle one is closed and the next message restarts it.
      "agents.getMelonMcp": async ({ runId }) => ({ enabled: service.store.getThread(runId)?.internal?.melonMcp === true }),

      "agents.setMelonMcp": async ({ runId, enabled }) => {
        const t = service.store.getThread(runId);
        if (!t) throw new RpcError("not_found", "That session is no longer available.");
        if (!!t.internal?.melonMcp === !!enabled) return;
        service.store.patchInternal(runId, (i) => ({ ...i, melonMcp: !!enabled }));
        if (service.registry.has(runId) && !t.activeTurnId) service.registry.forceClose(runId);
      },

      "agents.setPermission": async (params) => {
        const { runId, mode } = params;
        if (!service.store.hasThread(runId)) return;
        await service.orch.execute({ type: "thread.configure", commandId: commandIdOf(params as { commandId?: unknown }), threadId: runId, permissionMode: mode }, callerOf(params));
      },

      // An image a tool returned (stored by `storeImages`), as a data URL.
      "agents.media": async ({ runId, ref }) => {
        if (!/^[\w.-]+$/.test(ref) || ref.startsWith(".")) throw new Error("bad media ref");
        const mime = imageMime(ref) ?? (ref.endsWith(".txt") ? "text/plain" : "application/octet-stream");
        const data = await readFile(join(mediaDir(runId), ref));
        return { dataUrl: `data:${mime};base64,${data.toString("base64")}` };
      },

      // An image the agent wrote or looked at outside the Space (screenshots in /tmp, ~/Desktop): image types only, capped.
      "agents.readImage": async ({ runId, path }) => {
        const run = runOf(runId);
        if (!run) throw new Error("unknown run");
        const mime = imageMime(path);
        if (!mime) throw new Error("not an image");
        const abs = isAbsolute(path) ? path : join(run.cwd, path);
        if ((await stat(abs)).size > 25 * 1024 * 1024) throw new Error("image too large");
        return { dataUrl: `data:${mime};base64,${(await readFile(abs)).toString("base64")}` };
      },

      "agents.events": ({ runId, afterSeq }) => {
        const s = service.legacy.agentStore;
        if (!s) return { events: [], headSeq: 0 };
        return s.events(runId, afterSeq ?? 0);
      },

      "agents.history": async ({ runId }) => {
        const run = runOf(runId);
        if (!run?.transcriptPath) return [];
        try {
          const raw = await readFile(run.transcriptPath, "utf8");
          const events: AgentEvent[] = [];
          for (const line of raw.split("\n")) {
            if (!line.trim()) continue;
            try {
              const { ts: _ts, ...event } = JSON.parse(line) as AgentEvent & { ts?: number };
              events.push(event as AgentEvent);
            } catch (e) {
              logDebug("agents", "skipping malformed transcript line", e);
            }
          }
          return events;
        } catch {
          return [];
        }
      },

      // ── threads (docs/AGENT-SESSIONS.md §11, §12) ────────────────────────────────────────────────────────────
      "agents.subscribe": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        const sub = subscriberOf(params);
        if (sub) ctx.runtime.agentSubs.subscribe(sub, threadId);
        const afterSeq = typeof params.afterSeq === "number" && Number.isInteger(params.afterSeq) ? params.afterSeq : undefined;
        const r = service.hub.subscribe(threadId, afterSeq, params.snapshot && typeof params.snapshot === "object" ? params.snapshot : undefined);
        markSeen(threadId);
        // Opened: anything the session gained outside Melon since it was last read comes in now (§9.3).
        service.native.onOpen(threadId);
        return r;
      },
      "agents.unsubscribe": (params) => {
        const sub = subscriberOf(params);
        if (sub) ctx.runtime.agentSubs.unsubscribe(sub, threadIdOf(params));
      },
      "agents.present": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        const before = standing(threadId);
        clearTimeout(expiry.get(threadId));
        if (params.active === false) {
          attendance.delete(threadId);
          expiry.delete(threadId);
        } else {
          attendance.set(threadId, Date.now());
          // Working in it counts as reading it.
          markSeen(threadId, false);
          // When the heartbeats stop, the others hear that nobody is at it any more.
          const timer = setTimeout(() => announce(threadId), ATTENDED_TTL_MS + 500);
          timer.unref?.();
          expiry.set(threadId, timer);
        }
        if (standing(threadId) !== before) announce(threadId);
      },
      "agents.subscribeSpace": (params) => {
        const sub = subscriberOf(params);
        const spaceId = typeof params.spaceId === "string" ? params.spaceId : undefined;
        if (sub) ctx.runtime.agentSubs.subscribeSpace(sub, spaceId);
        return { threads: service.hub.summaries(spaceId), defaults: service.drafts.defaults() };
      },
      "agents.unsubscribeSpace": (params) => {
        const sub = subscriberOf(params);
        if (sub) ctx.runtime.agentSubs.unsubscribeSpace(sub, typeof params.spaceId === "string" ? params.spaceId : undefined);
      },
      "agents.thread": (params) => requireThread(threadIdOf(params)),
      "agents.threads": ({ spaceId, includeArchived }) =>
        service.store
          .listThreads(spaceId)
          .filter((t) => includeArchived || !t.archivedAt)
          .map(publicThread),
      "agents.historyPage": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        return service.hub.history(threadId, params.before, typeof params.maxTurns === "number" ? params.maxTurns : undefined);
      },
      // ── shared composer drafts and new-thread defaults ─────────────────────────────────────────────────────
      "agents.draft": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        return service.drafts.get(threadId);
      },
      "agents.setDraft": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        if (typeof params.text !== "string") throw new RpcError("invalid_params", "text is required.");
        if (params.text.length > DRAFT_MAX_CHARS) throw new RpcError("invalid_params", `A draft can be at most ${DRAFT_MAX_CHARS} characters.`);
        if (typeof params.baseRev !== "number" || !Number.isInteger(params.baseRev) || params.baseRev < 0) throw new RpcError("invalid_params", "baseRev must be a whole number (0 = no draft seen).");
        if (typeof params.deviceId !== "string" || !SUBSCRIBER_ID.test(params.deviceId)) throw new RpcError("invalid_params", "deviceId must be 1–128 letters, digits or :_.-");
        return service.drafts.set(threadId, params.text, params.baseRev, params.deviceId);
      },
      "agents.defaults": () => service.drafts.defaults(),

      "agents.items": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        if (typeof params.turnId !== "string") throw new RpcError("invalid_params", "turnId is required.");
        let items = service.store.itemsOfTurns(threadId, [params.turnId]);
        if (params.parentItemId) items = items.filter((i) => i.parentItemId === params.parentItemId);
        if (Array.isArray(params.itemIds)) {
          if (params.itemIds.length > 500) throw new RpcError("invalid_params", "At most 500 itemIds.");
          const want = new Set(params.itemIds);
          items = items.filter((i) => want.has(i.itemId));
        }
        return service.hub.withLive(threadId, items);
      },
      "agents.dispatch": async (params) => {
        const threadId = threadIdOf(params);
        if (!DISPATCH_MODES.has(params.mode)) throw new RpcError("invalid_params", "mode must be auto, start, queue, steer, restart or defer.");
        if (typeof params.text !== "string") throw new RpcError("invalid_params", "text is required.");
        if (params.followUp !== undefined && params.followUp !== "queue" && params.followUp !== "steer") throw new RpcError("invalid_params", 'followUp must be "queue" or "steer".');
        const attachments = attachmentsOf(params.attachments);
        return dispatch(threadId, params.text, params.mode, callerOf(params), {
          commandId: commandIdOf(params, true),
          ...(attachments ? { attachments } : {}),
          ...(params.targetTurnId ? { targetTurnId: params.targetTurnId } : {}),
          ...(params.followUp ? { followUp: params.followUp } : {}),
        });
      },
      "agents.queue": async (params) => {
        const threadId = threadIdOf(params);
        if (!QUEUE_ACTIONS.has(params.action)) throw new RpcError("invalid_params", "Unknown queue action.");
        if (params.action === "list") {
          requireThread(threadId);
          return { commandId: params.commandId ?? "", seq: service.store.lastSeq(threadId), threadId: asAgentRunId(threadId), outcome: "listed", queue: service.hub.queue(threadId) };
        }
        if (params.action === "send_now" && !service.registry.has(threadId)) await service.precheck(threadId);
        return service.orch.execute(
          {
            type: "queue",
            commandId: commandIdOf(params, true),
            threadId,
            action: params.action as Exclude<QueueAction, "list">,
            ...(params.turnId ? { turnId: params.turnId } : {}),
            ...(typeof params.text === "string" ? { text: params.text } : {}),
            ...(params.beforeTurnId !== undefined ? { beforeTurnId: params.beforeTurnId } : {}),
          },
          callerOf(params),
        );
      },
      "agents.wait": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        if (params.until !== undefined && !["settled", "needs_input", "any"].includes(params.until)) throw new RpcError("invalid_params", 'until must be "settled", "needs_input" or "any".');
        const timeoutMs = typeof params.timeoutMs === "number" ? Math.max(0, Math.min(MAX_WAIT_MS, params.timeoutMs)) : MAX_WAIT_MS;
        return service.orch.wait(threadId, { ...(params.turnId ? { turnId: params.turnId } : {}), ...(params.until ? { until: params.until } : {}), timeoutMs });
      },
      "agents.respond": (params) =>
        service.orch.execute(
          { type: "request.respond", commandId: commandIdOf(params, true), threadId: threadIdOf(params), requestId: params.requestId, decision: params.decision },
          callerOf(params),
        ),
      "agents.rename": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        if (typeof params.title !== "string") throw new RpcError("invalid_params", "title is required.");
        // Committing refreshes the sessions list (agent.updated), which the pane's tab title follows.
        return service.orch.execute({ type: "thread.rename", commandId: commandIdOf(params, true), threadId, title: params.title }, callerOf(params));
      },
      "agents.move": async (params) => {
        // Its tab moved to another Space (on the same computer): the Space's badge and lists follow the conversation.
        const threadId = threadIdOf(params);
        requireThread(threadId);
        if (typeof params.spaceId !== "string" || !params.spaceId) throw new RpcError("invalid_params", "spaceId is required.");
        if (!(await ctx.store.getSpace(params.spaceId as never))) throw new RpcError("not_found", `space not found: ${params.spaceId}`);
        return service.orch.execute({ type: "thread.move", commandId: commandIdOf(params, true), threadId, spaceId: params.spaceId, whileBusy: true }, callerOf(params));
      },
      "agents.configure": (params) => {
        const threadId = threadIdOf(params);
        const t = requireThread(threadId);
        let runtimeModel: string | undefined;
        if (typeof params.model === "string") {
          const spec = resolveModel(params.model);
          const certain = spec.label !== spec.id || /^(claude|anthropic|gpt|o\d|chatgpt|codex|cursor|antigravity)/i.test(params.model);
          if (certain && spec.harness !== t.provider && t.provider !== "mock")
            throw new RpcError("invalid_params", "This session can only switch between its own platform's models. Start a new session to use another one.");
          runtimeModel = spec.modelArg;
        }
        return service.orch.execute(
          {
            type: "thread.configure",
            commandId: commandIdOf(params, true),
            threadId,
            ...(params.model !== undefined ? { model: params.model } : {}),
            ...(params.effort !== undefined ? { effort: params.effort } : {}),
            ...(params.permissionMode !== undefined ? { permissionMode: params.permissionMode } : {}),
            ...(runtimeModel ? { runtimeModel } : {}),
          },
          callerOf(params),
        );
      },
      "agents.release": (params) =>
        service.orch.execute({ type: "thread.release", commandId: commandIdOf(params, true), threadId: threadIdOf(params), ...(params.interrupt ? { interrupt: true } : {}) }, callerOf(params)),
      "agents.takeOver": async (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        if (params.arm) await service.precheck(threadId);
        return service.orch.execute({ type: "thread.takeOver", commandId: commandIdOf(params, true), threadId, arm: params.arm !== false }, callerOf(params));
      },
      "agents.follow": async (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        const sub = subscriberOf(params);
        if (sub) ctx.runtime.agentSubs.subscribe(sub, threadId);
        await service.precheck(threadId);
        // Follow live (§8): the native file is tailed (fs.watch, 300 ms debounce) while this client follows it.
        service.native.follow(threadId, sub ?? callerOf(params).client, { subscriber: !!sub });
        return service.hub.subscribe(threadId, typeof params.afterSeq === "number" ? params.afterSeq : undefined,
          params.snapshot && typeof params.snapshot === "object" ? params.snapshot : undefined);
      },
      "agents.unfollow": (params) => {
        const sub = subscriberOf(params);
        const threadId = threadIdOf(params);
        if (sub) ctx.runtime.agentSubs.unsubscribe(sub, threadId);
        service.native.unfollow(threadId, sub ?? callerOf(params).client);
      },
      "agents.continue": async (params) => {
        const threadId = threadIdOf(params);
        const t = requireThread(threadId);
        if (t.activeTurnId) throw new RpcError("busy", "A turn is running.");
        const turn = params.turnId ? service.store.getTurn(params.turnId) : service.store.lastTurn(threadId);
        if (!turn || turn.threadId !== threadId) throw new RpcError("not_found", "That turn isn't in this session.");
        if (turn.status !== "interrupted" && turn.status !== "failed") throw new RpcError("conflict", "That turn wasn't cut short.");
        return dispatch(threadId, CONTINUE_PROMPT, "start", callerOf(params), { commandId: commandIdOf(params, true), origin: "continuation", continues: turn.turnId });
      },
      "agents.fork": async (params) => {
        const threadId = threadIdOf(params);
        const src = requireThread(threadId);
        const newId = randomUUID();
        const space = await ctx.store.getSpace(src.spaceId);
        const dir = join(ctx.config.spacesDir, src.spaceId, "agents", newId);
        await mkdir(dir, { recursive: true });
        const chosen = src.provider === "claude" && !space?.folder?.ssh ? randomUUID() : undefined;
        requireForkable(src.provider);
        service.ensureFolded(threadId);
        // Turns added outside Melon are part of the conversation being forked.
        await service.native.beforeResume(threadId);
        const atNativeId = src.provider === "claude" ? await claudeForkAt(threadId, params.atItemId) : undefined;
        const result = await service.orch.execute(
          {
            type: "thread.fork",
            commandId: commandIdOf(params, true),
            threadId,
            newThreadId: newId,
            transcriptPath: join(dir, "transcript.jsonl"),
            ...(params.atItemId ? { atItemId: params.atItemId } : {}),
            ...(params.title ? { title: params.title } : {}),
            ...(chosen ? { nativeId: chosen } : {}),
            ...(atNativeId ? { atNativeId } : {}),
          },
          callerOf(params),
        );
        // The copied messages' images and full outputs are read through the fork's own id.
        if (!result.duplicate && existsSync(mediaDir(threadId))) await cp(mediaDir(threadId), mediaDir(newId), { recursive: true }).catch((e: unknown) => logWarn("agents", `could not copy the media of ${threadId}`, e));
        return result;
      },
      "agents.stopTask": (params) =>
        service.orch.execute({ type: "thread.stopTask", commandId: commandIdOf(params, true), threadId: threadIdOf(params), itemId: params.itemId }, callerOf(params)),
      "agents.commandOutput": (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        const sub = subscriberOf(params);
        if (sub) ctx.runtime.agentSubs.watchOutput(sub, threadId, params.itemId);
        const r = service.output.read(threadId, params.itemId, typeof params.fromSeq === "number" ? params.fromSeq : 0);
        const item = service.store.getItem(params.itemId);
        return { chunks: r.chunks, done: r.done || (!!item && item.status !== "running" && item.status !== "pending") };
      },
      "agents.availability": async (params) => {
        const threadId = threadIdOf(params);
        requireThread(threadId);
        if (params.refresh) await service.precheck(threadId);
        return service.store.getThread(threadId)!.availability;
      },
    },
    async dispose() {
      clearInterval(busyTimer);
      sessionIndex.stop();
      if (indexStop) clearTimeout(indexStop);
      unsubscribe?.();
      unsubscribe = null;
      await service.dispose();
    },
  };

  /** A client has the thread open now: its last turn is "seen" (the shell stream's `unseen`). */
  function markSeen(threadId: string, tell = true): void {
    try {
      const before = standing(threadId);
      service.store.patchInternal(threadId, (i, t) => ({ ...i, seenSeq: t.lastSeq, seenAt: Date.now() }));
      // Read here, read everywhere: the other devices' dots and the run feed hear it now.
      if (tell && standing(threadId) !== before) announce(threadId);
    } catch {
      /* best effort */
    }
  }

  return self;
};

/**
 * The composer uploads attachments into the Space folder and names them from there (`.melon/attachments/…`); the agent
 * reads paths from ITS working folder, which isn't always the Space's (a session picked up from a terminal elsewhere,
 * a worktree). Named absolutely, the path is the same file for both.
 */
export function absoluteAttachments(text: string, root: string): string {
  if (!root.startsWith("/")) return text;
  return text.replace(/^\[Attached (image|file): (?![\/~])(.+)\]$/gm, (_m, kind: string, rel: string) =>
    `[Attached ${kind}: ${posix.join(root, rel)}]`);
}
