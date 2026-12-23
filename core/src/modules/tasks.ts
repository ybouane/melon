/**
 * Tasks module. Lightweight task list backed by tasks.json in the Space
 * store, linkable to agents/commits.
 */
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { asTaskId, type Space, type Task } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { readJsonFile, writeFileAtomic } from "../store/atomicFile.js";

export const tasksModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  function file(space: Space): string {
    return join(ctx.config.spacesDir, space.id, "tasks.json");
  }

  async function read(space: Space): Promise<Task[]> {
    return (await readJsonFile<Task[]>(file(space), "tasks")) ?? [];
  }

  async function write(space: Space, tasks: Task[]): Promise<void> {
    await writeFileAtomic(file(space), JSON.stringify(tasks, null, 2));
  }

  /** Changes to one Space's tasks run one after another, so two at once don't drop each other's. */
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (turns.get(id) ?? Promise.resolve()).then(work, work);
    turns.set(id, run.catch(() => undefined));
    return run;
  }

  return {
    name: "tasks",
    handlers: {
      "tasks.list": async ({ spaceId }) => read(await ctx.requireSpace(spaceId)),
      "tasks.create": async ({ spaceId, title }) => {
        const space = await ctx.requireSpace(spaceId);
        return inTurn(space.id, async () => {
          const tasks = await read(space);
          const now = Date.now();
          const task: Task = { id: asTaskId(randomUUID()), title, status: "todo", createdAt: now, updatedAt: now };
          tasks.push(task);
          await write(space, tasks);
          ctx.bus.emit("task.updated", { spaceId, task });
          return task;
        });
      },
      "tasks.update": async ({ spaceId, id, patch }) => {
        const space = await ctx.requireSpace(spaceId);
        return inTurn(space.id, async () => {
          const tasks = await read(space);
          const idx = tasks.findIndex((t) => t.id === id);
          if (idx < 0) throw new Error(`task not found: ${id}`);
          const updated: Task = { ...tasks[idx]!, ...patch, updatedAt: Date.now() };
          tasks[idx] = updated;
          await write(space, tasks);
          ctx.bus.emit("task.updated", { spaceId, task: updated });
          return updated;
        });
      },
    },
  };
};
