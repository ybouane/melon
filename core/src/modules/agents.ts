/**
 * Agents module — integrates existing agent tools (Claude/Codex/OpenCode) and normalizes
 * their status (PLAN.md §7). Melon does NOT orchestrate; it runs a tool per-Space with
 * the working dir pre-set to the Space's folder, persists the transcript as JSONL, and turns
 * the normalized AgentEvent stream into bus events that drive badges + Activity (§13).
 */
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { simpleGit } from "simple-git";
import { availableModels, createAdapter, resolveModel } from "@melon/agent-adapters";
import { asAgentRunId, type AgentAdapter, type AgentEvent, type AgentRun } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { computeSnapshot } from "./activity.js";
import type { CoreModule, ModuleFactory } from "./module.js";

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

      "agents.start": async ({ spaceId, model, request, isolation }) => {
        const space = await ctx.requireSpace(spaceId);
        const root = ctx.spaceRoot(space); // agents require a folder (working dir, §7.2)
        // Route the selected model to its harness (Claude Code / Codex / Cursor / …).
        const spec = resolveModel(model);
        const runId = randomUUID();
        const dir = join(ctx.config.spacesDir, space.id, "agents", runId);
        await mkdir(dir, { recursive: true });
        const transcriptPath = join(dir, "transcript.jsonl");
        transcripts.set(runId, createWriteStream(transcriptPath, { flags: "a" }));

        // Optional worktree isolation so parallel agents never clobber each other (§7.3, §12).
        // The checkout lives in the external Space store (no pollution of the working tree).
        let cwd = root;
        if (isolation === "worktree") {
          const wtPath = join(ctx.config.spacesDir, space.id, "worktrees", runId);
          try {
            await simpleGit(root).raw(["worktree", "add", wtPath, "-b", `melon/${runId}`]);
            cwd = wtPath;
          } catch (e) {
            ctx.bus.emit("notify", {
              level: "warn",
              title: "Worktree isolation failed; running in-place",
              body: String(e),
              spaceId: space.id,
            });
          }
        }

        const instance = createAdapter(spec.harness);
        instances.set(runId, instance);

        const run: AgentRun = {
          id: asAgentRunId(runId),
          spaceId: space.id,
          adapter: spec.harness,
          model,
          cwd,
          state: "thinking",
          title: request.prompt.slice(0, 60),
          startedAt: Date.now(),
          transcriptPath,
        };
        update(run);

        // Drive the normalized stream in the background; cwd = worktree or Space folder.
        void (async () => {
          try {
            for await (const event of instance.start({ ...request, cwd, model: spec.modelArg })) {
              persist(runId, event);
              ctx.bus.emit("agent.event", { runId, event });
              if (event.t === "status") {
                run.state = event.state;
                if (event.state === "done" || event.state === "error") run.endedAt = Date.now();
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

      "agents.sendMessage": ({ runId }) => {
        // One-shot CLI adapters don't accept follow-ups; the richer path (resume / serve)
        // lands with the SDK-backed adapters. Surface that rather than silently dropping.
        ctx.bus.emit("notify", {
          level: "info",
          title: "Follow-up not supported",
          body: `This adapter runs one-shot; start a new run to continue (${runId}).`,
        });
      },
    },
  };
};
