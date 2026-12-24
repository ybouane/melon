import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCapture, parseWhen, reminderChoices } from "../src/capture.js";

// Wednesday 23 December 2026, 14:30, in whatever time zone the test runs.
const NOW = new Date(2026, 11, 23, 14, 30).getTime();
const at = (day: number, h: number, m = 0, month = 11, year = 2026) => new Date(year, month, day, h, m).getTime();

test("times as people type them", () => {
  const cases: [string, number | null][] = [
    ["4pm", at(23, 16)],
    ["at 4:15 pm", at(23, 16, 15)],
    ["16:45", at(23, 16, 45)],
    ["9am", at(24, 9)], // past today: tomorrow
    ["noon", at(24, 12)],
    ["in 20 minutes", NOW + 20 * 60_000],
    ["in an hour", NOW + 3_600_000],
    ["in 2 days", at(25, 14, 30)],
    ["tomorrow", at(24, 9)],
    ["tomorrow 4pm", at(24, 16)],
    ["4pm tomorrow", at(24, 16)],
    ["tomorrow evening", at(24, 18)],
    ["tonight", at(23, 20)],
    ["friday", at(25, 9)],
    ["on fri 10:30", at(25, 10, 30)],
    ["wednesday", at(30, 9)], // today's name: the next one
    ["next monday 9am", at(28, 9)],
    ["today 9am", null], // gone by
    ["4", null],
    ["25:00", null],
    ["13pm", null],
    ["", null],
    ["monster", null],
  ];
  for (const [text, want] of cases) assert.equal(parseWhen(text, NOW), want, text);
});

test("the command bar's words", () => {
  const p = (s: string) => parseCapture(s, NOW);
  assert.deepEqual(p("task Review the PR"), { kind: "task", title: "Review the PR" });
  assert.deepEqual(p("Task: Review the PR by friday"), { kind: "task", title: "Review the PR", due: at(25, 9) });
  assert.deepEqual(p("todo send notes tomorrow 4pm"), { kind: "task", title: "send notes", due: at(24, 16) });
  // Only what ends it is a time.
  assert.deepEqual(p("task Read Chapter 4"), { kind: "task", title: "Read Chapter 4" });
  assert.deepEqual(p("task plan friday demo"), { kind: "task", title: "plan friday demo" });
  assert.deepEqual(p("remind 4pm"), { kind: "remind", title: "", at: at(23, 16) });
  assert.deepEqual(p("remind 4pm call Dana"), { kind: "remind", title: "call Dana", at: at(23, 16) });
  assert.deepEqual(p("remind me to call Dana tomorrow at 10am"), {
    kind: "remind",
    title: "call Dana",
    at: at(24, 10),
  });
  assert.deepEqual(p("remind me in 20 min to stretch"), { kind: "remind", title: "stretch", at: NOW + 20 * 60_000 });
  assert.deepEqual(p("note"), { kind: "note", title: "" });
  assert.deepEqual(p("note Ideas"), { kind: "note", title: "Ideas" });
});

test("a search or an address stays one", () => {
  for (const s of [
    "",
    "task",
    "tasks",
    "taskrabbit.com",
    "notebook deals",
    "reminders app",
    "remind call Dana",
    "todoist",
    "how to take a note",
  ])
    assert.equal(parseCapture(s, NOW), null, s);
});

test("reminder rows are all still ahead, soonest first", () => {
  for (const now of [NOW, at(23, 23, 50), at(28, 0, 5)]) {
    const times = reminderChoices(now).map((c) => c.at);
    assert.ok(times.every((t) => t > now));
    assert.deepEqual(
      times,
      [...times].sort((a, b) => a - b),
      new Date(now).toString(),
    );
  }
});
