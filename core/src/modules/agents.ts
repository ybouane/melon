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
import { availableModels, availablePlatforms, createAdapter, detectModels, RemoteClaudeAdapter, resolveModel } from "@melon/agent-adapters";
import { asAgentRunId, type AgentAdapter, type AgentEvent, type AgentRun } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { computeSnapshot } from "./activity.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { allSecrets } from "../secrets-store.js";

export const agentsModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const runs = ctx.runtime.agentRuns; // shared with the activity module
  const instances = new Map<string, AgentAdapter>();
  const transcripts = new Map<string, WriteStream>();

  function persist(runId: string, event: AgentEvent): void {
    const stream = transcripts.get(runId);
    stream?.write(JSON.stringify({ ts: Date.now(), ...event }) + "\n");
  }

  function update(run: AgentRun): void {
    runs.set(run.id, run);
    ctx.bus.emit("agent.updated", { run });
    ctx.bus.emit("activity.updated", { snapshot: snapshot() });
  }

  function snapshot() {
    return computeSnapshot(ctx);
  }

  return {
    name: "agents",
    handlers: {
      "agents.models": () => availableModels(),
      "agents.platforms": () => availablePlatforms(),
      // Dynamic detection runs AFTER auth: merge stored secrets (API keys set via SecretField) over the
      // process env so a freshly-saved key is picked up, then query that platform's real model list.
      "agents.detectModels": ({ platform }) =>
        detectModels(platform, { ...process.env, ...allSecrets(ctx.config.home) }),

      "agents.start": async ({ spaceId, model, request }) => {
        const space = await ctx.requireSpace(spaceId);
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
        const instance = remote ? new RemoteClaudeAdapter() : createAdapter(spec.harness);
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

        const permissionMode =
          typeof request.extra?.["permissionMode"] === "string" ? (request.extra["permissionMode"] as string) : "default";
        const run: AgentRun = {
          id: asAgentRunId(runId),
          spaceId: space.id,
          adapter: spec.harness,
          model,
          permissionMode,
          cwd,
          state: "thinking",
          title: request.prompt.slice(0, 60),
          startedAt: Date.now(),
          transcriptPath,
        };
        update(run);

        // Drive the normalized stream in the background; cwd = the Space folder.
        void (async () => {
          try {
            for await (const event of instance.start({ ...request, cwd, model: spec.modelArg })) {
              persist(runId, event);
              ctx.bus.emit("agent.event", { runId, event });
              if (event.t === "status") {
                run.state = event.state;
                // "done" here means the TURN finished; a multi-turn session stays alive (the favicon
                // shows ready). endedAt is stamped only when the stream truly closes (finally) or errors.
                if (event.state === "error") run.endedAt = Date.now();
                update(run);
              } else if (event.t === "permission_request") {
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
            ctx.bus.emit("notify", { level: "error", title: "Agent failed", body: String(err), spaceId: space.id });
          } finally {
            transcripts.get(runId)?.end();
            transcripts.delete(runId);
          }
        })();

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

      "agents.interrupt": ({ runId }) => {
        instances.get(runId)?.interrupt();
      },

      "agents.sendMessage": ({ runId, text }) => {
        const instance = instances.get(runId);
        const run = runs.get(runId);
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
        const ev: AgentEvent = { t: "message", role: "user", text };
        persist(runId, ev);
        ctx.bus.emit("agent.event", { runId, event: ev });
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
            } catch {
              /* skip malformed line */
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
