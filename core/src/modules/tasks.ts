/**
 * Tasks module. Lightweight task list backed by tasks.json in the Space
 * store, linkable to agents/commits.
 */
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { asTaskId, type Space, type Task } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { ListFile } from "../store/listFile.js";

export const tasksModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const files = new Map<string, ListFile<Task>>();
  const tasksOf = (space: Space): ListFile<Task> => {
    let file = files.get(space.id);
    if (!file) files.set(space.id, (file = new ListFile<Task>(join(ctx.config.spacesDir, space.id, "tasks.json"))));
    return file;
  };

  return {
    name: "tasks",
    handlers: {
      "tasks.list": async ({ spaceId }) => tasksOf(await ctx.requireSpace(spaceId)).list(),
      "tasks.create": async ({ spaceId, title }) => {
        const now = Date.now();
        const task: Task = { id: asTaskId(randomUUID()), title, status: "todo", createdAt: now, updatedAt: now };
        await tasksOf(await ctx.requireSpace(spaceId)).change(async (all) => ({ list: [...all, task], result: task }));
        ctx.bus.emit("task.updated", { spaceId, task });
        return task;
      },
      "tasks.update": async ({ spaceId, id, patch }) => {
        const updated = await tasksOf(await ctx.requireSpace(spaceId)).change<Task>(async (all) => {
          const was = all.find((t) => t.id === id);
          if (!was) throw new Error(`task not found: ${id}`);
          const result: Task = { ...was, ...patch, updatedAt: Date.now() };
          return { list: all.map((t) => (t.id === id ? result : t)), result };
        });
        ctx.bus.emit("task.updated", { spaceId, task: updated });
        return updated;
      },
    },
  };
};
