/**
 * What the command bar can note down without leaving the page: `task Review the PR tomorrow 4pm`, `remind 4pm call Dana`,
 * `note` on the page in front. Times are the person's own, so this is read where they type it, never on a server.
 */
export type Capture =
  | { kind: "task"; title: string; due?: number }
  /** `title` is empty when only a time was typed: the reminder is then for the page in front. */
  | { kind: "remind"; title: string; at: number }
  | { kind: "note"; title: string };

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const TIME = "(?:at\\s+)?(?:(noon|midnight)|(\\d{1,2})(?::([0-5]\\d))?\\s*(am|pm)?)";
const DAY = `(?:on\\s+)?(today|tonight|tomorrow|(?:next\\s+)?(?:${DAYS.map((d) => `${d}|${d.slice(0, 3)}`).join("|")}))`;
const IN = "in\\s+(an?|\\d{1,3})\\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)";
/** One way of saying when, whole words only. */
const WHEN = `(?:${IN}|${DAY}(?:\\s+(morning|afternoon|evening))?(?:\\s+${TIME})?|${TIME}(?:\\s+${DAY})?)`;
/** The hour a day without a time means. */
const PART: Record<string, number> = { morning: 9, afternoon: 14, evening: 18 };

function clock(word?: string, h?: string, m?: string, half?: string): { h: number; m: number } | null {
  if (word) return { h: word.toLowerCase() === "noon" ? 12 : 0, m: 0 };
  if (h === undefined) return null;
  let hour = Number(h);
  // "4" alone is a number, not a time: it needs minutes or am/pm.
  if (m === undefined && !half) return null;
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
  }
  return hour > 23 ? null : { h: hour, m: Number(m ?? 0) };
}

/** `text` as a time, or null when it isn't one. A time already past today means tomorrow. */
export function parseWhen(text: string, now = Date.now()): number | null {
  const x = new RegExp(`^${WHEN}$`, "i").exec(text.trim());
  if (!x) return null;
  const [, n, unit, day1, part, w1, h1, m1, ap1, w2, h2, m2, ap2, day2] = x;
  const d = new Date(now);
  if (unit) {
    const count = /^an?$/i.test(n!) ? 1 : Number(n);
    const u = unit[0]!.toLowerCase();
    if (!count) return null;
    if (u === "m") return now + count * 60_000;
    if (u === "h") return now + count * 3_600_000;
    d.setDate(d.getDate() + count * (u === "w" ? 7 : 1));
    return d.getTime();
  }
  const typed = w1 !== undefined || h1 !== undefined ? clock(w1, h1, m1, ap1) : clock(w2, h2, m2, ap2);
  if (!typed && (w1 ?? h1 ?? w2 ?? h2) !== undefined) return null;
  const day = (day1 ?? day2)?.toLowerCase().replace(/^next\s+/, "");
  const at = typed ?? { h: part ? PART[part.toLowerCase()]! : day === "tonight" ? 20 : day === "today" ? 18 : 9, m: 0 };
  d.setHours(at.h, at.m, 0, 0);
  if (day === "tomorrow") d.setDate(d.getDate() + 1);
  else if (day && day !== "today" && day !== "tonight") {
    const ahead = (DAYS.findIndex((name) => name.startsWith(day.slice(0, 3))) - d.getDay() + 7) % 7;
    d.setDate(d.getDate() + (ahead || 7));
  } else if (d.getTime() <= now) {
    if (day) return null; // "today 9am", said in the afternoon
    d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

const LEAD = new RegExp(`^(${WHEN})(?:\\s+(?:to\\s+)?(.+))?$`, "i");
const TAIL = new RegExp(`^(.+?)\\s+(?:by\\s+)?(${WHEN})$`, "i");

/** The time `text` starts or ends with, and the rest of it. */
function split(text: string, now: number, ends: readonly ("lead" | "tail")[]): { at: number; rest: string } | null {
  for (const end of ends) {
    const x = (end === "lead" ? LEAD : TAIL).exec(text);
    if (!x) continue;
    const at = parseWhen(end === "lead" ? x[1]! : x[2]!, now);
    if (at) return { at, rest: (end === "lead" ? (x.at(-1) ?? "") : x[1]!).trim() };
  }
  return null;
}

/** What typed text would note down, or null when it's something else (a search, an address). */
export function parseCapture(input: string, now = Date.now()): Capture | null {
  const x = /^(task|todo|remind(?:\s+me)?|note)(?::\s*|\s+|$)(.*)$/is.exec(input.trim().replace(/\s+/g, " "));
  if (!x) return null;
  const word = x[1]!.toLowerCase();
  const rest = x[2]!.trim();
  if (word === "note") return { kind: "note", title: rest };
  if (word.startsWith("remind")) {
    const at = split(rest.replace(/^to\s+/i, ""), now, ["lead", "tail"]);
    return at ? { kind: "remind", title: at.rest, at: at.at } : null;
  }
  if (!rest) return null;
  const at = split(rest, now, ["tail"]);
  return at ? { kind: "task", title: at.rest, due: at.at } : { kind: "task", title: rest };
}

/** The time a reminder menu row stands for. */
export function reminderChoices(now = Date.now()): { label: string; at: number }[] {
  const evening = parseWhen("today 6pm", now);
  return [
    { label: "In 1 Hour", at: now + 3_600_000 },
    ...(evening && evening - now > 3_600_000 ? [{ label: "This Evening", at: evening }] : []),
    { label: "Tomorrow Morning", at: parseWhen("tomorrow 9am", now)! },
    { label: "Next Week", at: parseWhen("next monday 9am", now)! },
  ];
}
