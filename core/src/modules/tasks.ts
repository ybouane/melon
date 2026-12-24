/**
 * Tasks module. Lightweight task list backed by tasks.json in the Space store. A task can carry a due time, a reminder,
 * and links to a website, a note, an agent run or a commit.
 */
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { RpcError } from "@melon/rpc-protocol";
import { asSpaceId, asTaskId, type AgentRunId, type Space, type SpaceId, type Task, type TaskDetails, type TaskStatus } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { ListFile } from "../store/listFile.js";
import { NODE_ID } from "../notes/ids.js";
import { logUnlessMissing } from "../log.js";

const TITLE_MAX = 500;
const URL_MAX = 4096;
const STATUSES: readonly TaskStatus[] = ["todo", "doing", "done"];
/** The longest sleep between looks at the clock: a computer that slept, or whose time was changed, isn't late by more. */
const LOOK_MS = 60_000;

const invalid = (m: string) => new RpcError("invalid_params", m);

function cleanTitle(v: unknown): string {
  // eslint-disable-next-line no-control-regex
  const title = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
  if (!title) throw invalid("title required");
  return title.slice(0, TITLE_MAX);
}

function cleanTime(v: unknown, name: string): number {
  if (typeof v !== "number" || !(v > 0) || v > 8.64e15) throw invalid(`${name} must be a time in ms`);
  return Math.floor(v);
}

/** A website's address, as it's kept: http or https, and never with a name and password in it. */
function cleanURL(v: unknown): string {
  let u: URL;
  try {
    u = new URL(String(v));
  } catch {
    throw invalid("url must be a website's address");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw invalid("url must be a website's address");
  u.username = u.password = "";
  if (u.href.length > URL_MAX) throw invalid("url is too long");
  return u.href;
}

function matching(v: unknown, re: RegExp, name: string): string {
  if (typeof v !== "string" || !re.test(v)) throw invalid(`${name} is not valid`);
  return v;
}

/** `task` with `d` applied: a value set, null taken off, anything not given left as it was. */
function withDetails(task: Task, d: TaskDetails): Task {
  const t: Task = { ...task };
  const set = <K extends "due" | "remindAt" | "url" | "noteId" | "agentRunId">(k: K, clean: (v: unknown) => NonNullable<Task[K]>) => {
    if (d[k] === undefined) return;
    if (d[k] === null) delete t[k];
    else t[k] = clean(d[k]);
  };
  set("due", (v) => cleanTime(v, "due"));
  set("remindAt", (v) => cleanTime(v, "remindAt"));
  set("url", cleanURL);
  set("noteId", (v) => matching(v, NODE_ID, "noteId"));
  set("agentRunId", (v) => matching(v, /^[A-Za-z0-9_-]{1,128}$/, "agentRunId") as AgentRunId);
  if (d.remindAt !== undefined) delete t.remindedAt;
  return t;
}

/** Still to be given: not for a task that's done. */
const reminderOf = (t: Task): number | null => (t.remindAt && !t.remindedAt && t.status !== "done" ? t.remindAt : null);

export const tasksModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const files = new Map<string, ListFile<Task>>();
  const fileOf = (spaceId: string): ListFile<Task> => {
    let file = files.get(spaceId);
    if (!file) files.set(spaceId, (file = new ListFile<Task>(join(ctx.config.spacesDir, spaceId, "tasks.json"))));
    return file;
  };
  const tasksOf = (space: Space) => fileOf(space.id);

  // ── reminders ──
  /** Each Space's next reminder. The timer runs only while there is one. */
  const next = new Map<string, number>();
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (closed || !next.size) return;
    const wait = Math.min(...next.values()) - Date.now();
    timer = setTimeout(() => void remind(), Math.max(0, Math.min(wait, LOOK_MS)));
    timer.unref();
  };
  const watch = (spaceId: string, all: readonly Task[]) => {
    const times = all.flatMap((t) => reminderOf(t) ?? []);
    if (times.length) next.set(spaceId, times.reduce((a, b) => Math.min(a, b)));
    else next.delete(spaceId);
  };

  async function remind(): Promise<void> {
    const now = Date.now();
    for (const [id, at] of [...next]) {
      if (at > now) continue;
      try {
        const space = await ctx.requireSpace(asSpaceId(id));
        const given = await change(space, async (all) => {
          const due = all.filter((t) => (reminderOf(t) ?? Infinity) <= now);
          const ids = new Set(due.map((t) => t.id));
          // Kept on the task, so one given while nobody was looking still shows in its list.
          return { list: due.length ? all.map((t) => (ids.has(t.id) ? { ...t, remindedAt: now } : t)) : null, result: due };
        });
        for (const task of given) {
          ctx.bus.emit("notify", { level: "info", title: "Reminder", body: task.title, spaceId: space.id, scope: "tasks" });
          ctx.bus.emit("task.updated", { spaceId: space.id, task: { ...task, remindedAt: now } });
        }
      } catch (e) {
        // The Space is gone, or its list can't be read or saved: looked at again when it next changes.
        next.delete(id);
        logUnlessMissing("tasks", `no reminders for ${id}`, e);
      }
    }
    schedule();
  }

  /** Every change to a list goes through here, so its next reminder is always known. */
  async function change<R>(space: Space, edit: (all: Task[]) => Promise<{ list: Task[] | null; result: R }>): Promise<R> {
    const file = tasksOf(space);
    return file.change(async (all) => {
      const out = await edit(all);
      watch(space.id, out.list ?? all);
      schedule();
      return out;
    });
  }

  async function findReminders(): Promise<void> {
    const dirs = await readdir(ctx.config.spacesDir, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (!d.isDirectory() || closed) continue;
      try {
        const all = await fileOf(d.name).list();
        if (!next.has(d.name)) watch(d.name, all);
      } catch (e) {
        logUnlessMissing("tasks", `cannot read the tasks of ${d.name}`, e);
      }
    }
    schedule();
  }

  const changed = (spaceId: SpaceId, task: Task) => ctx.bus.emit("task.updated", { spaceId, task });

  return {
    name: "tasks",
    init() {
      void findReminders(); // not waited for: the Core's start doesn't depend on it
    },
    dispose() {
      closed = true;
      if (timer) clearTimeout(timer);
    },
    handlers: {
      "tasks.list": async ({ spaceId }) => tasksOf(await ctx.requireSpace(spaceId)).list(),
      "tasks.create": async ({ spaceId, title, ...details }) => {
        const now = Date.now();
        const task = withDetails(
          { id: asTaskId(randomUUID()), title: cleanTitle(title), status: "todo", createdAt: now, updatedAt: now },
          details,
        );
        await change(await ctx.requireSpace(spaceId), async (all) => ({ list: [...all, task], result: task }));
        changed(spaceId, task);
        return task;
      },
      "tasks.update": async ({ spaceId, id, patch }) => {
        const updated = await change<Task>(await ctx.requireSpace(spaceId), async (all) => {
          const was = all.find((t) => t.id === id);
          if (!was) throw new RpcError("not_found", `task not found: ${id}`);
          const result = withDetails(was, patch ?? {});
          if (patch?.title !== undefined) result.title = cleanTitle(patch.title);
          if (patch?.status !== undefined) {
            if (!STATUSES.includes(patch.status)) throw invalid("status must be todo, doing or done");
            result.status = patch.status;
          }
          result.updatedAt = Date.now();
          return { list: all.map((t) => (t.id === id ? result : t)), result };
        });
        changed(spaceId, updated);
        return updated;
      },
      "tasks.remove": async ({ spaceId, id }) => {
        const gone = await change(await ctx.requireSpace(spaceId), async (all) => {
          const was = all.find((t) => t.id === id) ?? null;
          return { list: was ? all.filter((t) => t.id !== id) : null, result: was };
        });
        if (gone) changed(spaceId, gone);
      },
    },
  };
};
