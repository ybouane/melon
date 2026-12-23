/**
 * Reports to Melon Cloud for a shell that doesn't send them itself (the Windows shell), with the macOS app's payloads
 * (Diagnostics/Diagnostics.swift submitFeedback / feedbackBody / send): `POST /v1/feedback`.
 *
 * - Written by the person (Report a Problem, Request a Feature, the day-one check-in): `{kind, source: "user", comment,
 *   appVersion, locale, environment, email?}`, signed in when there is a session; with the log option, attachments: the
 *   window picture (`window.jpg`, kind raster), the last 600 lines of the log scrubbed (`Melon.log`, kind log) and the
 *   last crash report if the shell has one (kind log). Returns the report's id.
 * - Automatic (a crash): `{kind: "error", source: "auto", title, errors, …}`, never signed in; at most once a day for
 *   the same failure in the same version, and five per run.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { arch, cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { RpcError } from "@melon/rpc-protocol";
import type { CloudClient } from "./client.js";

const MAX_ATTACHMENT = 2 << 20;
const MAX_AUTO_PER_RUN = 5;

/** Addresses that say nothing about anyone. */
const PLAIN_ADDRESS = /^(?:127\.|0\.0\.0\.0$|255\.|::1?$)/;
const ip = (m: string) => (PLAIN_ADDRESS.test(m) ? m : "<ip>");

/**
 * Remove what could identify the person or what they were doing: addresses of any scheme, IP addresses, host names,
 * `user@host`, emails, home folders and volume names. Version numbers, timestamps and symbols stay.
 * (Diagnostics.scrub has the same patterns.)
 */
export function scrub(s: string): string {
  return s
    .replace(/\b(?:[a-z][a-z0-9+.-]{1,30}:\/\/|(?:file|blob|data):)[^\s"'<>)\]]+/gi, "<url>")
    .replace(/(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\.?\w)/g, ip)
    .replace(/(?<![\w:.])(?=[a-f:]*\d)(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?:%\w+)?(?![\w:])/gi, ip)
    .replace(/[A-Za-z0-9._%+-]+@(?:<ip>|[A-Za-z][A-Za-z0-9._-]*)/g, "<email>")
    .replace(/\/Volumes\/(?:[^/\n"']+(?=\/)|[^/\s"']+)/g, "/Volumes/<volume>")
    .replace(/\/Users\/[^/\s"']+/g, "~")
    .replace(/\/home\/[^/\s"']+/g, "~")
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+/gi, "~")
    .replace(/(?<![\w.\/-])(?:[A-Za-z0-9-]+\.)+(?:com|net|org|io|surf|cloud|local|lan|internal|arpa|ts\.net)(?![\w-]|\.\w)/g, "<host>");
}

/** The last `lines` lines of a log file and of the run before it (`<file>.1`), at most 512 KB of each, scrubbed. */
export function recentLog(file: string | undefined, lines = 600): string | null {
  if (!file) return null;
  const tail = (path: string): string | null => {
    try {
      const size = statSync(path).size;
      const start = Math.max(0, size - 512_000);
      const fd = openSync(path, "r");
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      closeSync(fd);
      return buf.toString("utf8");
    } catch {
      return null;
    }
  };
  const runs = [tail(`${file}.1`), tail(file)].filter((t): t is string => t !== null);
  return runs.length ? scrub(runs.join("\n--- restart ---\n").split("\n").slice(-lines).join("\n")) : null;
}

type P = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** A `data:` URL as an attachment of the given name (its extension follows the type). */
function picture(url: string): P | null {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(url);
  const type = m?.[1];
  const data = m?.[2];
  if (!type || !data || (data.length * 3) / 4 > MAX_ATTACHMENT * 4) return null;
  const ext = type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg";
  return { kind: "raster", name: `window.${ext}`, contentType: type, base64: data };
}

/** The compressed minidump may take this much of the report (the server takes 10 MB of attachments in all). */
const MAX_DUMP = 6 << 20;

/** What the shell noted of the last crash (`melon-last-crash.json` in MELON_CRASH_DIR): the notice's facts and Crashpad's dump. */
export interface LastCrash {
  id: string;
  process: string;
  message: string;
  stack?: string;
  /** Epoch milliseconds the crash was noted. */
  time: number;
  /** The minidump's file name in Crashpad's database (MELON_CRASH_DUMPS), when it wrote one. */
  dump?: string;
}

/** The dump's file inside the database folder (a plain `<uuid>.dmp`, anywhere under it), or null. */
function findDump(root: string | undefined, name: string, depth = 0): string | null {
  if (!root || !/^[0-9A-Za-z-]{8,64}\.dmp$/.test(name) || depth > 3) return null;
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (e.isFile() && e.name === name) return join(root, e.name);
      if (e.isDirectory()) {
        const hit = findDump(join(root, e.name), name, depth + 1);
        if (hit) return hit;
      }
    }
  } catch {
    // an unreadable folder has no dump
  }
  return null;
}

/** The last crash the shell noted, if it is from the last day (as the Mac attaches the last day's `.ips`). */
export function lastCrash(now = Date.now(), dir = process.env.MELON_CRASH_DIR): LastCrash | null {
  if (!dir) return null;
  try {
    const c = JSON.parse(readFileSync(join(dir, "melon-last-crash.json"), "utf8")) as Partial<LastCrash>;
    if (typeof c.time !== "number" || now - c.time > 86_400_000 || typeof c.message !== "string") return null;
    return { id: String(c.id ?? ""), process: String(c.process ?? "Melon"), message: c.message, time: c.time, ...(typeof c.stack === "string" ? { stack: c.stack } : {}), ...(typeof c.dump === "string" ? { dump: c.dump } : {}) };
  } catch {
    return null;
  }
}

/** `{time, dumpBytes?}` for the last crash, for the report dialog's crash-dump switch (null when there is none). */
export function lastCrashInfo(now = Date.now()): { time: number; dumpBytes?: number } | null {
  const c = lastCrash(now);
  if (!c) return null;
  const file = c.dump ? findDump(process.env.MELON_CRASH_DUMPS, c.dump) : null;
  try {
    return { time: c.time, ...(file ? { dumpBytes: statSync(file).size } : {}) };
  } catch {
    return { time: c.time };
  }
}

/** Crashpad's minidump of the last crash, gzipped, as an attachment (null when there is none or it is too big). */
function dumpAttachment(c: LastCrash | null): P | null {
  const file = c?.dump ? findDump(process.env.MELON_CRASH_DUMPS, c.dump) : null;
  if (!file) return null;
  try {
    const zipped = gzipSync(readFileSync(file), { level: 9 });
    if (zipped.length > MAX_DUMP) return null;
    return { kind: "other", name: "crash.dmp.gz", contentType: "application/gzip", base64: zipped.toString("base64") };
  } catch {
    return null;
  }
}

export interface FeedbackOptions {
  /** The log to attach (default: MELON_LOG_FILE, the file the shell sends the Core's output to). */
  logFile?: () => string | undefined;
  /** Whether a person is signed in (their reports go with the account). */
  signedIn: () => boolean;
  /** This build's version (default: the cloud build's). */
  appVersion?: () => string | undefined;
  now?: () => number;
}

export class CloudFeedback {
  private readonly startedAt: number;
  private sentAuto = 0;
  private readonly sent = new Map<string, number>();

  constructor(
    private readonly client: CloudClient,
    private readonly o: FeedbackOptions,
  ) {
    this.startedAt = this.now();
  }

  private now() {
    return this.o.now?.() ?? Date.now();
  }
  private version() {
    return this.o.appVersion?.() || this.client.config?.build?.version || process.env.MELON_CLOUD_VERSION || "0.0.0";
  }

  /** What the computer is, for the triage (Diagnostics.environment, Windows values). */
  environment(locale: string): P {
    const v = this.version();
    return {
      os: process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux",
      osVersion: release(),
      arch: arch() === "arm64" ? "arm64" : "x64",
      chromium: v.split("-")[0] ?? "",
      build: this.client.config?.build ? "official" : "self",
      cpuCores: cpus().length,
      memoryGb: Math.floor(totalmem() / 2 ** 30),
      locale,
      uptimeSec: Math.round((this.now() - this.startedAt) / 1000),
    };
  }

  async submit(p: P): Promise<{ id: string; skipped?: boolean }> {
    if (!this.client.enabled) throw new RpcError("unavailable", "Melon Cloud isn't set up in this build.");
    const locale = str(p.locale) || "en";
    const auto = p.source === "auto";
    const crash = p.crashReport as { name?: unknown; base64?: unknown } | undefined;
    const crashAttachment =
      crash && typeof crash.base64 === "string" && (crash.base64.length * 3) / 4 <= MAX_ATTACHMENT
        ? { kind: "log", name: str(crash.name) || "crash.json", contentType: "application/json", base64: crash.base64 }
        : null;

    if (auto) {
      const title = str(p.title) || "Melon: crash";
      const errors = Array.isArray(p.errors) ? (p.errors as P[]) : [{ kind: "crash", message: title, stack: "", process: "Melon", t: this.now(), count: 1 }];
      const first = errors[0] ?? {};
      const key = `${this.version()}|${str(first.process) ?? ""}|${str(first.kind) ?? ""}|${(str(first.stack) ?? "").split("\n").slice(0, 8).join("|")}`;
      for (const [k, at] of this.sent) if (this.now() - at >= 86_400_000) this.sent.delete(k);
      if (this.sent.has(key) || this.sentAuto >= MAX_AUTO_PER_RUN) return { id: "", skipped: true };
      this.sentAuto++;
      const body: P = { kind: "error", source: "auto", title, appVersion: this.version(), locale, environment: this.environment(locale), errors };
      if (crashAttachment) body.attachments = [crashAttachment];
      // Never signed in: an automatic report isn't tied to the account.
      const o = await this.client.json<{ id?: string }>("POST", "/v1/feedback", { body, auth: false });
      this.sent.set(key, this.now());
      return { id: o.id ?? "" };
    }

    const kind = str(p.kind);
    if (kind !== "bug" && kind !== "feature" && kind !== "feedback") throw new RpcError("invalid_params", "kind must be bug, feature or feedback");
    const comment = str(p.comment)?.trim();
    if (!comment) throw new RpcError("invalid_params", "comment required");
    const body: P = { kind, source: "user", comment, appVersion: this.version(), locale, environment: this.environment(locale) };
    const email = str(p.email)?.trim();
    if (email) body.email = email;
    const attachments: P[] = [];
    const shot = str(p.screenshot) && picture(str(p.screenshot)!);
    if (shot) attachments.push(shot);
    if (p.includeLog === true) {
      const log = recentLog(this.o.logFile ? this.o.logFile() : process.env.MELON_LOG_FILE);
      if (log) attachments.push({ kind: "log", name: "Melon.log", contentType: "text/plain", base64: Buffer.from(log).toString("base64") });
      if (crashAttachment) attachments.push(crashAttachment);
      // Else what the shell noted of its last crash (modules and offsets only, no memory), like the Mac's last `.ips`.
      const last = lastCrash(this.now());
      if (!crashAttachment && last) {
        const note = JSON.stringify({ id: last.id, process: last.process, message: last.message, stack: last.stack ?? "", time: last.time });
        if (note.length <= MAX_ATTACHMENT) attachments.push({ kind: "state", name: "crash.json", contentType: "application/json", base64: Buffer.from(note).toString("base64") });
      }
    }
    // The minidump holds stack and memory excerpts, so it goes only when the person turned that on for this report.
    if (p.includeCrashDump === true) {
      const dump = dumpAttachment(lastCrash(this.now()));
      if (dump) attachments.push(dump);
    }
    if (attachments.length) body.attachments = attachments;
    const o = await this.client.json<{ id?: string }>("POST", "/v1/feedback", { body, auth: this.o.signedIn() });
    return { id: o.id ?? "" };
  }
}

