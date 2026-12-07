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
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { arch, cpus, release, totalmem } from "node:os";
import { RpcError } from "@melon/rpc-protocol";
import type { CloudClient } from "./client.js";

const MAX_ATTACHMENT = 2 << 20;
const MAX_AUTO_PER_RUN = 5;

/** Remove what could identify the person or what they were doing: web addresses, emails, home folders (Diagnostics.scrub). */
export function scrub(s: string): string {
  return s
    .replace(/\b(?:https?|wss?|ftp|file|blob|data):[^\s"'<>)\]]+/g, "<url>")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>")
    .replace(/\/Users\/[^/\s"']+/g, "~")
    .replace(/\/home\/[^/\s"']+/g, "~")
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+/gi, "~");
}

/** The last `lines` lines of a log file (at most its last 512 KB), scrubbed. */
export function recentLog(file: string | undefined, lines = 600): string | null {
  if (!file) return null;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - 512_000);
    const fd = openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    return scrub(buf.toString("utf8").split("\n").slice(-lines).join("\n"));
  } catch {
    return null;
  }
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
    }
    if (attachments.length) body.attachments = attachments;
    const o = await this.client.json<{ id?: string }>("POST", "/v1/feedback", { body, auth: this.o.signedIn() });
    return { id: o.id ?? "" };
  }
}

