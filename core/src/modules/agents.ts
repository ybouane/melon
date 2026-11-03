/**
 * Agents module — integrates existing agent tools (Claude/Codex/OpenCode) and normalizes
 * their status (PLAN.md §7). Melon does NOT orchestrate; it runs a tool per-Space with
 * the working dir pre-set to the Space's folder, persists the transcript as JSONL, and turns
 * the normalized AgentEvent stream into bus events that drive badges + Activity (§13).
 */
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  availableModels,
  availablePlatforms,
  createAdapter,
  detectModels,
  redactSecrets,
  RemoteClaudeAdapter,
  resolveModel,
} from "@melon/agent-adapters";
import { asAgentRunId, type AgentAdapter, type AgentEvent, type AgentRun } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { computeSnapshot } from "./activity.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { allSecrets } from "../secrets-store.js";
import { AgentStore } from "../remote/agentStore.js";
import { logDebug, logWarn } from "../log.js";
import { diffSince, isPinned, pinTree, restoreTree, snapshotTree } from "./checkpoint.js";

export const agentsModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const runs = ctx.runtime.agentRuns; // shared with the activity module
  const instances = new Map<string, AgentAdapter>();
  const transcripts = new Map<string, WriteStream>();
  const db = ctx.getDb();
  const store = db ? new AgentStore(db) : null; // durable sessions + sequenced event log (survives Core restarts)
  const providerSessions = new Map<string, string>();

  /** Append to the transcript + the durable sequenced log; returns the event's sequence number (0 if no store). */
  function persist(runId: string, event: AgentEvent): number {
    const stream = transcripts.get(runId);
    stream?.write(JSON.stringify({ ts: Date.now(), ...event }) + "\n");
    let seq = 0;
    try {
      seq = store?.appendEvent(runId, event) ?? 0;
    } catch (e) {
      logWarn("agents", `durable event log failed for run ${runId} (live stream unaffected)`, e);
    }
    return seq;
  }
  const emit = (runId: string, event: AgentEvent): void => {
    const seq = persist(runId, event);
    ctx.bus.emit("agent.event", { runId, event, ...(seq ? { seq } : {}) });
  };
  // Streamed text arrives token by token; persisting and broadcasting each one floods the SQLite log and every
  // connected client. Coalesce deltas for ~40ms (and always flush before any other event so order is preserved).
  const deltaBuf = new Map<string, { text: string; timer: ReturnType<typeof setTimeout> }>();
  const flushDelta = (runId: string): void => {
    const b = deltaBuf.get(runId);
    if (!b) return;
    clearTimeout(b.timer);
    deltaBuf.delete(runId);
    emit(runId, { t: "delta", text: b.text });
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

  const publish = (runId: string, event: AgentEvent): void => {
    if (event.t === "message" && event.role === "system") event = { ...event, text: redactSecrets(event.text, secretValues()) };
    if (event.t === "delta") {
      const b = deltaBuf.get(runId);
      if (b) b.text += event.text;
      else deltaBuf.set(runId, { text: event.text, timer: setTimeout(() => flushDelta(runId), 40) });
      return;
    }
    flushDelta(runId);
    emit(runId, event);
  };

  const AUTH_RE =
    /(unauthori[sz]ed|not logged in|please (run )?.*login|\/login|authentication|invalid (api )?key|credential|token (has )?expired|401|403)/i;

  function update(run: AgentRun): void {
    runs.set(run.id, run);
    try {
      store?.upsertRun(run, providerSessions.get(run.id));
    } catch (e) {
      logWarn("agents", `could not persist run ${run.id}`, e);
    }
    ctx.bus.emit("agent.updated", { run });
    ctx.bus.emit("activity.updated", { snapshot: snapshot() });
  }

  function snapshot() {
    return computeSnapshot(ctx);
  }

  /** Run the normalized event stream in the background (shared by start + resume). The Core owns this loop:
   *  clients attach/detach freely and the agent keeps running. */
  function drive(
    run: AgentRun,
    instance: AgentAdapter,
    req: Parameters<AgentAdapter["start"]>[0],
    spaceId: string,
  ): void {
    const runId = run.id as string;
    // Turn checkpoint: snapshot when a turn starts, publish the diff when it ends (local folders only).
    let before: Promise<string | null> | null = null;
    const local = !req.extra?.["ssh"]; // a remote cwd isn't on this machine
    const endTurn = async (): Promise<void> => {
      const base = before;
      before = null;
      if (!base) return;
      const tree = await base;
      if (!tree) return;
      const diff = await diffSince(run.cwd, tree);
      if (diff) {
        await pinTree(run.cwd, runId, tree);
        publish(runId, { t: "diff", diff, checkpoint: tree });
      }
    };
    void (async () => {
      try {
        for await (const event of instance.start(req)) {
          if (event.t === "status" && local) {
            if (event.state === "thinking" && !before) before = snapshotTree(run.cwd);
            else if (event.state === "done" || event.state === "error") await endTurn();
          }
          if (event.t === "rate_limit") {
            if (event.status === "rejected") limits.set(run.adapter, { window: event.window, resetsAt: event.resetsAt });
            else limits.delete(run.adapter);
          }
          publish(runId, event);
          if (event.t === "session") {
            providerSessions.set(runId, event.sessionId);
            update(run);
          } else if (event.t === "status") {
            run.state = event.state;
            // "done" here means the TURN finished; a multi-turn session stays alive (the favicon
            // shows ready). endedAt is stamped only when the stream truly closes (finally) or errors.
            if (event.state === "error") run.endedAt = Date.now();
            update(run);
          } else if (event.t === "permission_request" || event.t === "question") {
            run.state = "waiting";
            update(run);
          } else if (event.t === "usage") {
            run.usage = {
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
              costUsd: event.costUsd,
            };
            update(run);
          }
        }
      } catch (err) {
        run.state = "error";
        run.endedAt = Date.now();
        update(run);
        const msg = String(err);
        if (AUTH_RE.test(msg)) {
          // Expired / missing provider credentials: say so plainly and keep the session resumable.
          publish(runId, {
            t: "message",
            role: "system",
            text: `The ${run.adapter} credentials are missing or expired. Sign in again on the machine running this session, then send a message to resume.`,
          });
          ctx.bus.emit("notify", { level: "warn", title: "Agent sign-in required", body: msg.slice(0, 200), spaceId });
        } else {
          ctx.bus.emit("notify", { level: "error", title: "Agent failed", body: msg, spaceId });
        }
        publish(runId, { t: "status", state: "error" });
      } finally {
        flushDelta(runId);
        instances.delete(runId);
        transcripts.get(runId)?.end();
        transcripts.delete(runId);
      }
    })();
  }

  return {
    name: "agents",
    init() {
      if (!store) return;
      // Rehydrate durable sessions: a restarted Core still lists them; ones that were mid-flight are marked
      // interrupted (never auto-re-run — a half-finished tool call may have had side effects).
      for (const { run, providerSession } of store.listRuns()) {
        runs.set(run.id, run);
        if (providerSession) providerSessions.set(run.id, providerSession);
      }
      for (const r of store.markInterruptedOnStartup()) runs.set(r.id, r);
    },
    handlers: {
      "agents.models": () => availableModels(),
      // `force` = the Re-check button: bypass the 60s detection cache.
      "agents.platforms": async ({ force }) =>
        (await availablePlatforms({ force: Boolean(force) })).map((p) => {
          const lim = limits.get(p.id);
          if (!lim || !p.health || (lim.resetsAt && lim.resetsAt < Date.now())) return p;
          const when = lim.resetsAt ? ` until ${new Date(lim.resetsAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "";
          return { ...p, health: { ...p.health, status: "warning" as const, message: `Usage limit reached${lim.window ? ` (${lim.window.replace(/_/g, " ")})` : ""}${when}.` } };
        }),
      // Dynamic detection runs AFTER auth: merge stored secrets (API keys set via SecretField) over the
      // process env so a freshly-saved key is picked up, then query that platform's real model list.
      "agents.detectModels": ({ platform }) =>
        detectModels(platform, { ...process.env, ...allSecrets(ctx.config.home) }),

      "agents.start": async ({ spaceId, model, request }) => {
        const space = await ctx.requireSpace(spaceId);
        // Fork: continue from a finished run's provider session in a new run (native fork on both providers).
        const forkFrom = request.extra?.["forkFromRunId"];
        if (typeof forkFrom === "string") {
          const prov = providerSessions.get(forkFrom) ?? store?.providerSession(forkFrom) ?? undefined;
          if (!prov) throw new Error("That session has no saved provider session to fork from.");
          request = { ...request, resumeSessionId: prov, extra: { ...request.extra, fork: true } };
        }
        // Route the selected model to its harness (Claude Code / Codex / Cursor / …).
        const spec = resolveModel(model);
        const runId = randomUUID();
        const dir = join(ctx.config.spacesDir, space.id, "agents", runId);
        await mkdir(dir, { recursive: true });
        const transcriptPath = join(dir, "transcript.jsonl");
        transcripts.set(runId, createWriteStream(transcriptPath, { flags: "a" }));

        // REMOTE space → run the agent ON the host over ssh (Codex model); else run locally. cwd is the
        // remote project path for remote, the local Space folder otherwise.
        const remote = space.folder?.ssh;
        const cwd = remote ? (space.folder?.path ?? "~") : ctx.spaceRoot(space);
        const instance = remote
          ? new RemoteClaudeAdapter()
          : createAdapter(process.env.MELON_ENABLE_MOCK_AGENT && model === "mock" ? "mock" : spec.harness);
        // Inject stored secrets (e.g. API keys) as env for the agent process — local OR remote, for the
        // process lifetime only (never written to the remote disk). Anything the user typed in `extra.env`
        // wins over a stored secret of the same name (PLAN.md §7.4).
        const secretEnv = allSecrets(ctx.config.home);
        request = {
          ...request,
          extra: {
            ...request.extra,
            ...(remote ? { ssh: remote, remotePath: space.folder?.path } : {}),
            env: { ...secretEnv, ...((request.extra?.env as Record<string, string> | undefined) ?? {}) },
          },
        };
        instances.set(runId, instance);
        if (remote) {
          publish(runId, {
            t: "message",
            role: "system",
            text: "This Space reaches its host over plain SSH, so the agent runs non-interactively (no approvals, questions or resume). Add the host as an environment in Settings → Connections for the full agent experience.",
          });
        }

        const permissionMode =
          typeof request.extra?.["permissionMode"] === "string"
            ? (request.extra["permissionMode"] as string)
            : "default";
        const run: AgentRun = {
          id: asAgentRunId(runId),
          spaceId: space.id,
          adapter: process.env.MELON_ENABLE_MOCK_AGENT && model === "mock" ? "mock" : spec.harness,
          model,
          permissionMode,
          cwd,
          state: "thinking",
          title: request.prompt.slice(0, 60),
          startedAt: Date.now(),
          transcriptPath,
        };
        update(run);

        drive(run, instance, { ...request, cwd, model: spec.modelArg }, space.id);

        return run;
      },

      "agents.list": async ({ spaceId }) => {
        const all = [...runs.values()];
        if (!spaceId) return all;
        return all.filter((r) => r.spaceId === spaceId);
      },

      "agents.permission": ({ runId, requestId, decision }) => {
        instances.get(runId)?.respondToPermission(requestId, decision);
        const run = runs.get(runId);
        if (run) {
          run.state = "running";
          update(run);
        }
      },

      "agents.revert": async ({ runId, checkpoint }) => {
        const run = runs.get(runId);
        if (!run) throw new Error("Unknown run");
        if (instances.has(runId) && run.state !== "done") throw new Error("Wait for the agent to finish before reverting.");
        if (!(await isPinned(run.cwd, runId, checkpoint))) throw new Error("That checkpoint isn't available any more.");
        const paths = await restoreTree(run.cwd, checkpoint);
        publish(runId, { t: "message", role: "system", text: paths.length ? `Restored ${paths.length} file${paths.length === 1 ? "" : "s"} to how they were before that turn.` : "Files already match that checkpoint." });
        return { paths };
      },

      "agents.interrupt": ({ runId }) => {
        instances.get(runId)?.interrupt();
      },

      "agents.sendMessage": async ({ runId, text }) => {
        const run = runs.get(runId);
        const instance = instances.get(runId);
        if (run && !instance) {
          // The live process is gone (Core restart / earlier crash). Resume from the provider's own saved session
          // when it supports that; otherwise say so. This is an explicit user action — never automatic.
          const prov = providerSessions.get(runId) ?? store?.providerSession(runId) ?? undefined;
          if (!prov) {
            publish(runId, {
              t: "message",
              role: "system",
              text: "This session can no longer be resumed (no provider session was saved). Start a new session.",
            });
            return;
          }
          const space = await ctx.requireSpace(run.spaceId);
          const spec = resolveModel(run.model ?? "");
          const harness = process.env.MELON_ENABLE_MOCK_AGENT && run.adapter === "mock" ? "mock" : spec.harness;
          const resumed = space.folder?.ssh ? new RemoteClaudeAdapter() : createAdapter(harness);
          instances.set(runId, resumed);
          if (run.transcriptPath) transcripts.set(runId, createWriteStream(run.transcriptPath, { flags: "a" }));
          publish(runId, { t: "message", role: "user", text });
          run.state = "thinking";
          run.endedAt = undefined;
          update(run);
          drive(
            run,
            resumed,
            {
              cwd: run.cwd,
              prompt: text,
              model: spec.modelArg,
              resumeSessionId: prov,
              extra: { env: allSecrets(ctx.config.home) },
            },
            space.id,
          );
          return;
        }
        if (!instance || !run) return;
        if (!instance.send) {
          ctx.bus.emit("notify", {
            level: "info",
            title: "Follow-up not supported",
            body: "This platform runs one-shot; start a new session to continue.",
          });
          return;
        }
        // Echo the user turn into the transcript + live stream so every view shows it immediately.
        publish(runId, { t: "message", role: "user", text });
        instance.send(text);
        run.state = "running";
        update(run);
      },

      "agents.setModel": ({ runId, model }) => {
        const instance = instances.get(runId);
        const run = runs.get(runId);
        if (!instance || !run) return;
        instance.setModel?.(resolveModel(model).modelArg);
        run.model = model;
        update(run);
      },

      "agents.setPermission": ({ runId, mode }) => {
        const instance = instances.get(runId);
        const run = runs.get(runId);
        if (!instance || !run) return;
        instance.setPermissionMode?.(mode);
        run.permissionMode = mode;
        update(run);
      },

      "agents.events": ({ runId, afterSeq }) => {
        if (!store) return { events: [], headSeq: 0 };
        return store.events(runId, afterSeq ?? 0);
      },

      "agents.history": async ({ runId }) => {
        const run = runs.get(runId);
        if (!run) return [];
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
    },
  };
};
