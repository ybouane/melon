import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Task } from "@melon/types";
import type { CoreContext } from "../src/ctx.js";
import { tasksModule } from "../src/modules/tasks.js";

const spacesDir = mkdtempSync(join(tmpdir(), "melon-tasks-"));
after(() => rmSync(spacesDir, { recursive: true, force: true }));

function open(id: string) {
  mkdirSync(join(spacesDir, id), { recursive: true });
  const ctx = {
    config: { spacesDir },
    bus: { emit() {} },
    requireSpace: async () => ({ id }),
  } as unknown as CoreContext;
  const h = tasksModule(ctx).handlers as unknown as Record<string, (p: object) => Promise<unknown>>;
  return {
    file: join(spacesDir, id, "tasks.json"),
    add: (title: string) => h["tasks.create"]!({ spaceId: id, title }) as Promise<Task>,
    update: (t: string, patch: object) => h["tasks.update"]!({ spaceId: id, id: t, patch }) as Promise<Task>,
    titles: async () => ((await h["tasks.list"]!({ spaceId: id })) as Task[]).map((t) => t.title).sort(),
  };
}

test("tasks added and changed at the same moment are all kept", async () => {
  const space = open("together");
  const names = Array.from({ length: 20 }, (_, i) => `task ${String(i).padStart(2, "0")}`);
  const made = await Promise.all(names.map(space.add));
  await Promise.all(made.map((t, i) => space.update(t.id, { title: `${names[i]} changed` })));
  assert.deepEqual(
    await space.titles(),
    names.map((n) => `${n} changed`),
  );
});

test("a damaged file is read from its copy, set aside, and never saved over", async () => {
  const space = open("damaged");
  await space.add("one");
  await space.add("two");
  writeFileSync(space.file, readFileSync(space.file, "utf8").slice(0, 40));
  assert.deepEqual(await space.titles(), ["one", "two"]);
  await space.add("three");
  assert.deepEqual(await space.titles(), ["one", "three", "two"]);
});

test("with no copy either, the damaged file stays for someone to recover", async () => {
  const space = open("both");
  writeFileSync(space.file, "[{ not json");
  await space.add("new");
  assert.deepEqual(await space.titles(), ["new"]);
  const aside = readdirSync(join(space.file, "..")).filter((f) => f.includes("damaged"));
  assert.equal(aside.length, 1);
  assert.equal(readFileSync(join(space.file, "..", aside[0]!), "utf8"), "[{ not json");
});

test("a Space without tasks has none", async () => {
  assert.deepEqual(await open("empty").titles(), []);
});
