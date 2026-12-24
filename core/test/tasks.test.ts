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
  const notes: { body: string; spaceId: string }[] = [];
  const ctx = {
    config: { spacesDir },
    bus: { emit: (event: string, p: { body: string; spaceId: string }) => void (event === "notify" && p.spaceId === id && notes.push(p)) },
    requireSpace: async (space: string) => ({ id: space }),
  } as unknown as CoreContext;
  const mod = tasksModule(ctx);
  const h = mod.handlers as unknown as Record<string, (p: object) => Promise<unknown>>;
  const list = () => h["tasks.list"]!({ spaceId: id }) as Promise<Task[]>;
  after(() => mod.dispose?.());
  return {
    notes,
    list,
    start: () => mod.init?.(),
    close: () => mod.dispose?.(),
    create: (p: object) => h["tasks.create"]!({ spaceId: id, ...p }) as Promise<Task>,
    remove: (t: string) => h["tasks.remove"]!({ spaceId: id, id: t }),
    file: join(spacesDir, id, "tasks.json"),
    add: (title: string) => h["tasks.create"]!({ spaceId: id, title }) as Promise<Task>,
    update: (t: string, patch: object) => h["tasks.update"]!({ spaceId: id, id: t, patch }) as Promise<Task>,
    titles: async () => (await list()).map((t) => t.title).sort(),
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

/** Several reads of the same thing until it's so, or 3 s. */
async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 150 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ok(), what);
}

test("a task keeps its time and links, and null takes one off", async () => {
  const space = open("details");
  const t = await space.create({ title: " Review\nthe PR ", due: 2e12, url: "https://me:pw@example.com/a?b=1#c", noteId: "n_abc" });
  assert.equal(t.title, "Review the PR");
  assert.equal(t.due, 2e12);
  assert.equal(t.url, "https://example.com/a?b=1#c", "no name or password is kept");
  assert.equal(t.noteId, "n_abc");
  const u = await space.update(t.id, { due: null, status: "doing" });
  assert.equal("due" in u, false);
  assert.equal(u.url, t.url);
  assert.equal(u.status, "doing");
});

test("what isn't a task's is refused, or never saved", async () => {
  const space = open("strict");
  for (const bad of [{ title: "  " }, { title: "a", url: "javascript:alert(1)" }, { title: "a", url: "melon://terminal/?command=x" }, { title: "a", due: "soon" }, { title: "a", noteId: "../x" }])
    await assert.rejects(space.create(bad), /title|url|due|noteId/, JSON.stringify(bad));
  const t = await space.add("fine");
  await assert.rejects(space.update(t.id, { status: "later" }), /status/);
  const u = await space.update(t.id, { id: "other", createdAt: 1, anything: true, title: "still fine" });
  assert.equal(u.id, t.id);
  assert.equal(u.createdAt, t.createdAt);
  assert.equal("anything" in u, false);
});

test("a task can be removed", async () => {
  const space = open("remove");
  const t = await space.add("one");
  await space.add("two");
  await space.remove(t.id);
  await space.remove(t.id);
  assert.deepEqual(await space.titles(), ["two"]);
});

test("a reminder is given once, when it's time, and stays on the task", async () => {
  const space = open("remind");
  const t = await space.create({ title: "Call Dana", remindAt: Date.now() + 60 });
  await space.create({ title: "Much later", remindAt: Date.now() + 3_600_000 });
  assert.equal(space.notes.length, 0);
  await until("the reminder", () => space.notes.length > 0);
  assert.equal(space.notes[0]!.body, "Call Dana");
  assert.equal(space.notes[0]!.spaceId, "remind");
  assert.ok((await space.list()).find((x) => x.id === t.id)?.remindedAt);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(space.notes.length, 1);
  // Another time: reminded again.
  await space.update(t.id, { remindAt: Date.now() + 40 });
  await until("the second one", () => space.notes.length === 2);
});

test("a reminder missed while Melon was closed is given at the next start, and none for a done task", async () => {
  const before = open("missed");
  before.close(); // first, so no slow machine can give it early
  await before.create({ title: "Water the plants", remindAt: Date.now() + 80 });
  const done = await before.create({ title: "Finished", remindAt: Date.now() + 80 });
  await before.update(done.id, { status: "done" });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(before.notes.length, 0);
  const after = open("missed");
  after.start();
  await until("the reminder", () => after.notes.length > 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(
    after.notes.map((n) => n.body),
    ["Water the plants"],
  );
  after.close();
});
