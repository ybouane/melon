/**
 * What went wrong on a page (docs/BROWSER-MCP.md "Problems on a page"): the scripts' findings bounded, with passwords,
 * cookies and tokens taken out, as text for an agent or a report to keep. Everything here was written by a web page: it
 * is measured and cleaned again on this side, whatever the page says it did.
 */
import { redactText, redactUrl } from "./redact.js";

type Json = Record<string, unknown>;

export interface FailedRequest {
  method: string;
  url: string;
  /** 0: no answer (blocked, refused, offline). */
  status: number;
  error?: string;
  times: number;
}

export interface Problems {
  url: string;
  title: string;
  /** The page's own HTTP status, 0 when unknown. */
  status: number;
  watching: boolean;
  /** Watched where the page's console and unanswered requests can be seen (macOS). */
  console: boolean;
  /** Seconds after the page began loading that watching began. */
  since: number;
  /** Older entries dropped to keep the newest. */
  missed: number;
  log: { level: string; text: string; where?: string; times: number }[];
  requests: FailedRequest[];
  steps: string[];
  setup: string;
}

const MAX = 100;
const list = (v: unknown): Json[] =>
  Array.isArray(v) ? v.slice(-200).filter((x): x is Json => !!x && typeof x === "object") : [];
const text = (v: unknown, max: number): string =>
  typeof v === "string" ? redactText(v.slice(0, max * 2)).slice(0, max) : "";
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
const line = (s: string): string => s.replace(/\s+/g, " ").trim();
const url = (v: unknown): string => (typeof v === "string" ? redactUrl(v.slice(0, 4000)).slice(0, 500) : "");

export function problemsOf(raw: Json): Problems {
  const log = new Map<string, Problems["log"][number]>();
  for (const e of list(raw.log)) {
    const level = e.level === "warn" ? "warning" : e.level === "exception" ? "exception" : "error";
    const t = text(e.text, 1500).trim();
    if (!t) continue;
    const key = `${level}\n${t}`;
    const seen = log.get(key);
    const where = url(e.where);
    if (seen) seen.times++;
    else log.set(key, { level, text: t, ...(where && where !== ":0" ? { where } : {}), times: 1 });
  }
  const requests = new Map<string, FailedRequest>();
  const watched = list(raw.net);
  for (const r of watched) {
    const u = url(r.url);
    if (!u) continue;
    const method = /^[A-Z]{1,12}$/.test(String(r.method)) ? String(r.method) : "GET";
    const status = num(r.status);
    const key = `${method} ${status} ${u}`;
    const seen = requests.get(key);
    const error = line(text(r.error, 200));
    if (seen) seen.times++;
    else requests.set(key, { method, url: u, status, ...(error ? { error } : {}), times: 1 });
  }
  // The browser's own list has no method, and repeats what was watched: only what that missed is added.
  const known = new Set([...requests.values()].map((r) => `${r.status} ${r.url}`));
  for (const r of list(raw.kept)) {
    const u = url(r.url);
    const key = `${num(r.status)} ${u}`;
    if (u && !known.has(key)) {
      known.add(key);
      requests.set(key, { method: "", url: u, status: num(r.status), times: 1 });
    }
  }
  const [w, h] = Array.isArray(raw.viewport) ? raw.viewport.map(num) : [];
  return {
    url: url(raw.url),
    title: line(text(raw.title, 200)),
    status: num(raw.status),
    watching: raw.watching === true,
    console: raw.watching === true && raw.console === true,
    since: Math.round(num(raw.since) / 100) / 10,
    missed: num(raw.missed),
    log: [...log.values()].slice(-MAX),
    requests: [...requests.values()].slice(-MAX),
    steps: list(raw.steps)
      .slice(-MAX)
      .map((s) => line(`${text(s.did, 20)} ${s.did === "Went to" ? url(s.on) : text(s.on, 120)}`)),
    setup: line(
      `${text(raw.browser, 300)}${w && h ? `, window ${w}×${h}` : ""}${raw.language ? `, ${text(raw.language, 20)}` : ""}${raw.online === false ? ", offline" : ""}`,
    ),
  };
}

export const requestLine = (r: FailedRequest): string =>
  `${r.method ? `${r.method} ` : ""}${r.url}: ${r.status || "no answer"}${r.error ? ` (${r.error})` : ""}${r.times > 1 ? ` ×${r.times}` : ""}`;

export const NO_CONSOLE =
  "Errors the page threw or wrote to its console, and requests that got no answer, can't be seen on this system.";

/** For an agent: everything, most telling first. */
export function problemsText(p: Problems): string {
  const block = (title: string, rows: string[]): string => `${title} (${rows.length}):\n${rows.join("\n") || "(none)"}`;
  return [
    `${p.title} — ${p.url}${p.status >= 400 ? `\nThe page itself answered ${p.status}.` : ""}`,
    block("Failed requests", p.requests.map(requestLine)),
    block(
      "Console",
      p.log.map((e) => `[${e.level}] ${e.text}${e.where ? ` at ${e.where}` : ""}${e.times > 1 ? ` ×${e.times}` : ""}`),
    ),
    ...(p.steps.length
      ? [
          block(
            "What was done",
            p.steps.map((s, i) => `${i + 1}. ${s}`),
          ),
        ]
      : []),
    p.setup,
  ].join("\n\n");
}

/** Text a page wrote, in Markdown that is only ever text: no link, picture or heading of its own. */
const plain = (s: string): string => s.replace(/[\\`*_[\]<>#|!~]/g, "\\$&");
/** The same in a block of code, whose fence it can't close. */
const code = (rows: string[]): string => `\`\`\`\n${rows.join("\n").replace(/`{3,}/g, "'''")}\n\`\`\``;

export interface ReportWords {
  title?: string;
  summary?: string;
  steps?: string[];
}

/** The report as a note. `words`: a title, summary and steps an agent wrote; without them, what was clicked stands in. */
export function reportMarkdown(p: Problems, words: ReportWords = {}, at = new Date()): string {
  const steps = words.steps?.length ? words.steps : p.steps;
  const out = [
    ...(words.summary ? [plain(redactText(words.summary)), ""] : []),
    `**Page:** ${plain(p.title || p.url)}`,
    "",
    plain(p.url),
    "",
    `**When:** ${at.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    "",
    ...(p.status >= 400 ? [`**The page itself answered:** ${p.status}`, ""] : []),
    ...(steps.length ? ["## Steps", "", ...steps.map((s, i) => `${i + 1}. ${plain(line(redactText(s)))}`), ""] : []),
    `## Failed requests`,
    "",
    p.requests.length ? code(p.requests.map(requestLine)) : "None seen.",
    "",
    `## Console`,
    "",
    p.log.length
      ? code(p.log.map((e) => `[${e.level}] ${e.text}${e.times > 1 ? ` ×${e.times}` : ""}`))
      : p.console
        ? "No errors or warnings."
        : p.watching
          ? NO_CONSOLE
          : "Not watched, so errors written there aren't in this report.",
    "",
    `## Setup`,
    "",
    plain(p.setup),
  ];
  return out.join("\n");
}

export const reportTitle = (p: Problems, words: ReportWords = {}): string =>
  line(redactText(words.title || `Problem on ${p.title || p.url}`)).slice(0, 200);
