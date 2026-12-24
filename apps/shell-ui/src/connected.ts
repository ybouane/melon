import type { Host } from "@melon/bridge";
import { cleanLink, type Capture, type Tab } from "@melon/shell-model";
import { callCore } from "./core.js";
import { titleOf } from "./menus/commands.js";

/** Tasks, reminders and notes made from a tab or the command bar. The Core keeps them; the shell only says what came of it. */

const say = (host: Host, title: string, body: string) => host.send({ type: "app.notify", title, body });
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clock = (at: number) =>
  new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const website = (tab?: Tab) => (tab && /^https?:/.test(tab.url) ? cleanLink(tab.url) : undefined);

async function addTask(
  host: Host,
  spaceId: string,
  task: { title: string; url?: string; due?: number; remindAt?: number },
): Promise<void> {
  try {
    await callCore(host, "tasks.create", { spaceId, ...task });
    if (task.remindAt) say(host, "Reminder set", `${task.title} (${clock(task.remindAt)})`);
    else say(host, "Added to Tasks", task.due ? `${task.title} (${clock(task.due)})` : task.title);
  } catch (e) {
    say(host, "Couldn't add the task", reason(e));
  }
}

export function taskFromTab(host: Host, tab: Tab, remindAt?: number): void {
  void addTask(host, tab.space, {
    title: titleOf(tab) || tab.url,
    url: website(tab),
    ...(remindAt ? { remindAt } : {}),
  });
}

/** The note about the tab's page (made when there is none yet), in a tab of its own. */
export async function noteForTab(host: Host, tab: Tab, open: (url: string) => void): Promise<void> {
  const url = website(tab);
  if (!url) return;
  try {
    const { nodes } = await callCore<{ nodes: { id: string }[] }>(host, "notes.forUrl", { spaceId: tab.space, url });
    const id =
      nodes[0]?.id ??
      (
        await callCore<{ node: { id: string } }>(host, "notes.create", {
          spaceId: tab.space,
          parentId: null,
          kind: "note",
          title: titleOf(tab),
          url,
        })
      ).node.id;
    open(`melon://notes/?note=${encodeURIComponent(id)}`);
  } catch (e) {
    say(host, "Couldn't open the note", reason(e));
  }
}

/** Runs what the command bar understood. `tab` is the page in front, which a task or reminder typed over it goes with. */
export async function runCapture(
  host: Host,
  spaceId: string,
  c: Capture,
  tab: Tab | undefined,
  open: (url: string) => void,
): Promise<void> {
  if (c.kind === "note") {
    if (!c.title && website(tab)) return noteForTab(host, tab!, open);
    try {
      const { node } = await callCore<{ node: { id: string } }>(host, "notes.create", {
        spaceId,
        parentId: null,
        kind: "note",
        title: c.title,
      });
      open(`melon://notes/?note=${encodeURIComponent(node.id)}`);
    } catch (e) {
      say(host, "Couldn't make the note", reason(e));
    }
    return;
  }
  // A reminder with only a time is about the page; one with words of its own isn't.
  if (c.kind === "remind") {
    const page = c.title ? undefined : website(tab);
    return addTask(host, spaceId, {
      title: c.title || (tab && page ? titleOf(tab) || page : "Reminder"),
      ...(page ? { url: page } : {}),
      remindAt: c.at,
    });
  }
  return addTask(host, spaceId, { title: c.title, ...(c.due ? { due: c.due } : {}) });
}

/**
 * Report a Broken Page: reload the page and note what goes wrong on it, then save that as a note in the Space or hand it
 * to an agent's draft (docs/BROWSER-MCP.md). Answers whether the page is being watched.
 */
export async function watchForReport(host: Host, tab: Tab): Promise<boolean> {
  try {
    await callCore(host, "browser.watchPage", { tabId: tab.id }, 30_000);
    say(host, "Watching this page", "Make the problem happen again, then choose Save Problem Report in the command bar.");
    return true;
  } catch (e) {
    say(host, "Couldn't watch this page", reason(e));
    return false;
  }
}

export async function saveReport(host: Host, tab: Tab, to: "note" | "agent", open: (url: string) => void): Promise<void> {
  try {
    const r = await callCore<{ id: string; title: string; markdown: string; url?: string; watched: boolean }>(host, "browser.reportPage", { tabId: tab.id }, 15_000);
    const { node } = await callCore<{ node: { id: string } }>(host, "notes.create", {
      spaceId: tab.space,
      parentId: null,
      kind: "note",
      title: r.title,
      markdown: r.markdown,
      ...(r.url ? { url: r.url } : {}),
    });
    open(to === "agent" ? `melon://agents/?plan=report&report=${encodeURIComponent(r.id)}` : `melon://notes/?note=${encodeURIComponent(node.id)}`);
    if (!r.watched) say(host, "The page has loaded again since", "The report only has what the browser kept by itself. Report a Broken Page starts over.");
  } catch (e) {
    say(host, "Couldn't save the report", reason(e));
  }
}

/** The command bar's row for it. */
export function captureRow(c: Capture, page: boolean): { title: string; hint: string } {
  if (c.kind === "note")
    return { title: c.title ? `New note: ${c.title}` : page ? "Note on this page" : "New note", hint: "Note" };
  if (c.kind === "remind")
    return {
      title: `Remind me ${clock(c.at)}${c.title ? `: ${c.title}` : page ? " about this page" : ""}`,
      hint: "Remind",
    };
  return { title: `New task: ${c.title}${c.due ? ` (${clock(c.due)})` : ""}`, hint: "Add Task" };
}
