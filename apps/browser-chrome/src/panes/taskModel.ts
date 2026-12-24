/** What tasks and notes share: a website as typed and shown, and a time as shown and picked. */
import type { NoteNode, Task } from "@melon/types";

/** The website `text` names (https unless it says http), or null when it isn't one. */
export function websiteURL(text: string): string | null {
  const s = text.trim();
  if (!s || /\s/.test(s)) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.includes(".") || u.hostname === "localhost" || u.hostname.startsWith("[") ? u.href : null;
  } catch {
    return null;
  }
}

/** An address as it's shown: no scheme, no "www.", no trailing slash. */
export function shortURL(raw: string): string {
  try {
    const u = new URL(raw);
    return (u.host.replace(/^www\./, "") + u.pathname).replace(/\/$/, "");
  } catch {
    return raw;
  }
}

const startOfDay = (ms: number, add = 0): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + add).getTime();
};

/** A time near now, in few words: "Today 4:00 PM", "Tomorrow", "Fri", "3 Jan". Midnight is a day without a time. */
export function whenLabel(ms: number, now = Date.now(), locale?: string): string {
  const d = new Date(ms);
  const time =
    d.getHours() || d.getMinutes() ? d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }) : "";
  const day =
    ms >= startOfDay(now, -1) && ms < startOfDay(now)
      ? "Yesterday"
      : ms >= startOfDay(now) && ms < startOfDay(now, 1)
        ? "Today"
        : ms >= startOfDay(now, 1) && ms < startOfDay(now, 2)
          ? "Tomorrow"
          : ms >= startOfDay(now, 2) && ms < startOfDay(now, 7)
            ? d.toLocaleDateString(locale, { weekday: "short" })
            : d.toLocaleDateString(locale, {
                day: "numeric",
                month: "short",
                ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}),
              });
  return time ? `${day} ${time}` : day;
}

/** Whether a due time has gone by: a day without a time lasts until it ends. */
export function overdue(due: number, now = Date.now()): boolean {
  return due === startOfDay(due) ? startOfDay(due, 1) <= now : due <= now;
}

const two = (n: number) => String(n).padStart(2, "0");
/** ms ↔ the value of `<input type="datetime-local">` (the person's own time). */
export function toPicker(ms: number | undefined): string {
  if (!ms) return "";
  const d = new Date(ms);
  return `${String(d.getFullYear()).padStart(4, "0")}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}
export function fromPicker(value: string): number | null {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** An agent session waiting for an answer: its name, no more (`agents.waiting`). */
export interface WaitingSession {
  threadId: string;
  title: string;
}

export interface Today {
  /** Overdue, then due today, then started: each task once. */
  tasks: Task[];
  /** Sessions waiting for an answer. */
  waiting: readonly WaitingSession[];
  /** Notes changed since yesterday began, newest first. */
  notes: NoteNode[];
}

/** A Space's day, from its tasks, sessions and notes. */
export function todayOf(
  tasks: readonly Task[],
  waiting: readonly WaitingSession[],
  notes: readonly NoteNode[],
  now = Date.now(),
): Today {
  const open = tasks.filter((t) => t.status !== "done");
  const due = open.filter((t) => t.due !== undefined && t.due < startOfDay(now, 1)).sort((a, b) => a.due! - b.due!);
  const rest = open
    .filter((t) => !due.includes(t) && (t.status === "doing" || (!!t.remindedAt && t.remindedAt >= startOfDay(now))))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    tasks: [...due, ...rest],
    waiting,
    notes: notes
      .filter((n) => n.kind === "note" && n.updatedAt >= startOfDay(now, -1))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 5),
  };
}
