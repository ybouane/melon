import type { NoteNode, Task, Thread } from "@melon/types";
import { describe, expect, it } from "vitest";
import { fromPicker, overdue, shortURL, todayOf, toPicker, websiteURL, whenLabel } from "./taskModel.js";

const at = (day: number, h = 0, m = 0) => new Date(2026, 11, day, h, m).getTime();
const NOW = at(23, 14, 30); // a Wednesday

describe("a website as typed", () => {
  it("takes addresses and nothing else", () => {
    expect(websiteURL("example.com/a")).toBe("https://example.com/a");
    expect(websiteURL(" http://localhost:3000 ")).toBe("http://localhost:3000/");
    for (const bad of [
      "",
      "two words.com",
      "javascript:alert(1)",
      "melon://terminal/",
      "file:///etc/passwd",
      "nothing",
    ])
      expect(websiteURL(bad)).toBeNull();
  });
  it("is shown short", () => expect(shortURL("https://www.example.com/a/?q=1")).toBe("example.com/a"));
});

describe("times", () => {
  it("reads near days by name", () => {
    expect(whenLabel(at(23, 16), NOW, "en-US").replace(/\s/g, " ")).toBe("Today 4:00 PM");
    expect(whenLabel(at(24), NOW, "en-US")).toBe("Tomorrow");
    expect(whenLabel(at(22), NOW, "en-US")).toBe("Yesterday");
    expect(whenLabel(at(27), NOW, "en-US")).toBe("Sun");
    expect(whenLabel(new Date(2027, 0, 31).getTime(), NOW, "en-US")).toBe("Jan 31, 2027");
  });
  it("a day without a time is late only once it's over", () => {
    expect(overdue(at(23), NOW)).toBe(false);
    expect(overdue(at(22), NOW)).toBe(true);
    expect(overdue(at(23, 14), NOW)).toBe(true);
  });
  it("goes to the picker and back", () => {
    expect(toPicker(at(3, 9, 5))).toBe("2026-12-03T09:05");
    expect(fromPicker(toPicker(NOW))).toBe(NOW);
    expect(toPicker(undefined)).toBe("");
    expect(fromPicker("")).toBeNull();
  });
});

it("a Space's day: late, due, started, then what waits and what was written", () => {
  const task = (id: string, t: Partial<Task>) =>
    ({ id, title: id, status: "todo", createdAt: 1, updatedAt: 1, ...t }) as Task;
  const tasks = [
    task("someday", {}),
    task("doing", { status: "doing" }),
    task("tonight", { due: at(23, 20) }),
    task("late", { due: at(20) }),
    task("tomorrow", { due: at(24) }),
    task("reminded", { remindedAt: at(23, 9) }),
    task("finished", { due: at(23), status: "done" }),
  ];
  const thread = (id: string, pendingRequests: number) => ({ threadId: id, counts: { pendingRequests } }) as Thread;
  const note = (id: string, updatedAt: number, kind = "note") => ({ id, kind, updatedAt }) as NoteNode;
  const day = todayOf(
    tasks,
    [thread("asks", 1), thread("fine", 0)],
    [note("old", at(20)), note("new", at(23, 8)), note("f", NOW, "folder")],
    NOW,
  );
  expect(day.tasks.map((t) => t.id)).toEqual(["late", "tonight", "doing", "reminded"]);
  expect(day.waiting.map((t) => t.threadId)).toEqual(["asks"]);
  expect(day.notes.map((n) => n.id)).toEqual(["new"]);
});
