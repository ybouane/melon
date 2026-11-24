/**
 * Minimal JSON-RPC client for `codex app-server` (newline-delimited JSON over stdio). This is the same
 * protocol the Codex desktop app and T3 Code use: it exposes account/model discovery, threads, turns,
 * streamed item notifications and server-initiated approval requests, none of which `codex exec` (what
 * @openai/codex-sdk wraps) can offer.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lineSplitter } from "./util.js";

type Json = Record<string, unknown>;
export type CodexNotificationHandler = (method: string, params: Json) => void;
/** A server-initiated request in flight: its JSON-RPC id, and a signal that fires when Codex settled it itself
 *  (`serverRequest/resolved`: the turn ended, another client answered) or the process went away. No answer is sent
 *  for an aborted request. */
export interface CodexServerRequestContext {
  id: number | string;
  signal: AbortSignal;
}
/** Answer a server-initiated request (approvals, user input). Return the JSON-RPC result. */
export type CodexServerRequestHandler = (method: string, params: Json, ctx: CodexServerRequestContext) => Promise<unknown> | unknown;

export class CodexRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** Codex lets one app-server write to a thread at a time (a lock in `$CODEX_HOME/thread-writer-locks/`), and refuses a
 *  second one with this error (T3 `isCodexActiveWriterError`). */
export function isCodexActiveWriterError(e: unknown): boolean {
  return e instanceof CodexRpcError && e.code === -32600 && /already has an active writer/i.test(e.message);
}

export class CodexRpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private closed = false;
  stderrTail = "";
  onNotification: CodexNotificationHandler = () => {};
  onServerRequest: CodexServerRequestHandler = () => {
    throw new CodexRpcError("unsupported server request", -32601);
  };
  onClose: (code: number | null) => void = () => {};
  /** Server requests not answered yet, by JSON-RPC id. */
  private serverPending = new Map<string, AbortController>();
  /** Resolves when the app-server process is gone (it holds Codex's per-thread writer lock until then). */
  readonly exited: Promise<void>;

  /** `preamble` is written to stdin before any JSON-RPC (the remote launcher reads its env from it). */
  constructor(bin: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv; args?: string[]; preamble?: string } = {}) {
    this.proc = spawn(bin, opts.args ?? ["app-server"], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", lineSplitter((line) => this.handleLine(line)));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-2000);
    });
    this.exited = new Promise<void>((resolve) => {
      this.proc.once("exit", () => resolve());
      this.proc.once("error", () => resolve());
    });
    this.proc.on("error", (e) => this.shutdown(e));
    this.proc.on("exit", (code) => {
      this.shutdown(new CodexRpcError(`codex app-server exited (${code})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`));
      this.onClose(code);
    });
    // A closed stdin (e.g. the child died mid-write) must not crash the Core.
    this.proc.stdin.on("error", () => {});
    if (opts.preamble != null) this.proc.stdin.write(opts.preamble);
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  private shutdown(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    for (const a of this.serverPending.values()) a.abort();
    this.serverPending.clear();
  }

  /** How many server requests wait for an answer. */
  get pendingServerRequests(): number {
    return this.serverPending.size;
  }

  private write(msg: Json): void {
    if (this.closed) return;
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  private handleLine(line: string): void {
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      return; // non-protocol noise
    }
    const { id, method } = msg as { id?: number | string; method?: string };
    if (method !== undefined && id !== undefined) {
      // Server → client request: must be answered or the turn stalls (unless Codex settles it itself).
      const abort = new AbortController();
      const key = String(id);
      this.serverPending.set(key, abort);
      void (async () => {
        try {
          const result = await this.onServerRequest(method, (msg.params as Json) ?? {}, { id, signal: abort.signal });
          if (!abort.signal.aborted) this.write({ id, result: result ?? {} });
        } catch (e) {
          const err = e as CodexRpcError;
          if (!abort.signal.aborted) this.write({ id, error: { code: err.code ?? -32000, message: String(err.message ?? e) } });
        } finally {
          if (this.serverPending.get(key) === abort) this.serverPending.delete(key);
        }
      })();
    } else if (method !== undefined) {
      const params = (msg.params as Json) ?? {};
      if (method === "serverRequest/resolved") {
        // Codex settled a request itself (its turn ended, it was answered elsewhere): stop waiting on it.
        const rid = params.requestId;
        const a = rid !== undefined && rid !== null ? this.serverPending.get(String(rid)) : undefined;
        if (a) {
          this.serverPending.delete(String(rid));
          a.abort();
        }
      }
      this.onNotification(method, params);
    } else if (typeof id === "number") {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      const error = msg.error as { message?: string; code?: number } | undefined;
      if (error) p.reject(new CodexRpcError(error.message ?? "request failed", error.code));
      else p.resolve(msg.result);
    }
  }

  request<T = Json>(method: string, params: Json = {}, timeoutMs = 0): Promise<T> {
    if (this.closed) return Promise.reject(new CodexRpcError("codex app-server is not running"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new CodexRpcError(`${method} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      this.pending.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Json): void {
    this.write(params ? { method, params } : { method });
  }

  /** The mandatory handshake. Resolves with the server's identity (userAgent, codexHome, …). */
  async initialize(): Promise<{ userAgent?: string; codexHome?: string }> {
    const res = await this.request<{ userAgent?: string; codexHome?: string }>(
      "initialize",
      { clientInfo: { name: "melon", title: "Melon", version: "0.1.0" }, capabilities: { experimentalApi: true } },
      15_000,
    );
    this.notify("initialized");
    return res;
  }

  kill(): void {
    this.shutdown(new CodexRpcError("closed"));
    this.proc.kill("SIGTERM");
  }
}
