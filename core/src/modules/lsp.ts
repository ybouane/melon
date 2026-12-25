/**
 * LSP module — Monaco language intelligence. The Core hosts the actual LSP client: it
 * spawns a language server per language (TS, Python, Rust, Go, JSON/CSS/HTML, YAML, Bash, C/C++) and
 * speaks LSP JSON-RPC to it over stdio. The Monaco editor is a thin presentation layer that forwards
 * document sync (lsp.open/change/close) and feature requests (lsp.request) over the existing RPC bus.
 *
 * Local AND remote are symmetric (the only difference is how the server process is started):
 *   local  → spawn(bin, args, { cwd: repoRoot })
 *   remote → spawn("ssh", ["-T", host, "cd <root> && exec bash -lc '<bin> <args>'"])  (stdio = LSP stream)
 * Document content flows via didOpen/didChange, so the server uses the in-editor text (works for unsaved
 * buffers); cross-file analysis reads the server's own filesystem (local fs, or the REMOTE fs for an ssh
 * server) — which is correct as long as rootUri + every document URI are the server-side paths.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, posix, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import type { LspCapabilities, LspDiagnostic, Space } from "@melon/types";
import { RpcError } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import { backoffDelay } from "../retry.js";
import { isSafeSshHost, sshBin } from "../remote/ssh.js";
import { sshAuthArgs, sshEnv } from "../remote/sshAuth.js";
import { SSH_NETWORK_EXIT } from "./remote-pty.js";
import { findServerProgram, programPath } from "../programs.js";
import type { CoreModule, ModuleFactory } from "./module.js";

/** languageId (Monaco's id) → server binary + args. One binary may serve several language ids. */
/** The language-server requests the editor makes (lspClient.ts). */
const EDITOR_REQUESTS: ReadonlySet<string> = new Set(
  ["completion", "hover", "definition", "references", "signatureHelp", "formatting", "rename"].map((m) => `textDocument/${m}`),
);

const SERVERS: Record<string, { bin: string; args: string[] }> = {
  typescript: { bin: "typescript-language-server", args: ["--stdio"] },
  typescriptreact: { bin: "typescript-language-server", args: ["--stdio"] },
  javascript: { bin: "typescript-language-server", args: ["--stdio"] },
  javascriptreact: { bin: "typescript-language-server", args: ["--stdio"] },
  python: { bin: "pyright-langserver", args: ["--stdio"] },
  rust: { bin: "rust-analyzer", args: [] },
  go: { bin: "gopls", args: [] },
  json: { bin: "vscode-json-language-server", args: ["--stdio"] },
  jsonc: { bin: "vscode-json-language-server", args: ["--stdio"] },
  css: { bin: "vscode-css-language-server", args: ["--stdio"] },
  scss: { bin: "vscode-css-language-server", args: ["--stdio"] },
  less: { bin: "vscode-css-language-server", args: ["--stdio"] },
  html: { bin: "vscode-html-language-server", args: ["--stdio"] },
  yaml: { bin: "yaml-language-server", args: ["--stdio"] },
  shell: { bin: "bash-language-server", args: ["start"] },
  shellscript: { bin: "bash-language-server", args: ["start"] },
  c: { bin: "clangd", args: [] },
  cpp: { bin: "clangd", args: [] },
};

const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** A live language-server connection for one (space, server-binary). */
class LspServer {
  private proc: ChildProcess;
  private conn: MessageConnection;
  caps: LspCapabilities | null = null;
  private ready: Promise<void>;
  readonly opened = new Set<string>(); // canonical uris currently open
  private disposed = false;
  private userDisposed = false;
  private tsserver?: string;
  private markGone: () => void = () => {};
  private readonly gone: Promise<never>;
  /** Its crash has been counted (see `ensure`). */
  crashCounted = false;
  /** Latest text of every open document, so a reconnect can replay didOpen with current (unsaved) content. */
  readonly docs = new Map<string, { languageId: string; version: number; text: string }>();

  constructor(
    private readonly rootUri: string,
    bin: string,
    args: string[],
    ssh: string | undefined,
    onDiagnostics: (uri: string, diags: LspDiagnostic[]) => void,
    /** Called when the ssh transport itself died (exit 255) and we didn't dispose it. */
    onTransportDrop?: () => void,
  ) {
    if (ssh && !isSafeSshHost(ssh)) throw new Error("invalid ssh host");
    if (ssh) {
      // Run on the remote host; stdio is the LSP byte stream. `bash -lc` picks up the login PATH so a
      // user-installed server is found; `exec` avoids an extra shell on stdout.
      const remoteCmd = `exec ${bin} ${args.join(" ")}`.trim();
      this.proc = spawn(
        sshBin(),
        [
          "-T",
          ...sshAuthArgs(ssh),
          "-o",
          "ConnectTimeout=12",
          "-o",
          "ServerAliveInterval=20",
          "-o",
          "ServerAliveCountMax=3",
          ssh,
          `cd ${shq(rootDirFromUri(rootUri))} && exec bash -lc ${shq(remoteCmd)}`,
        ],
        { stdio: ["pipe", "pipe", "pipe"], env: sshEnv(ssh) },
      );
    } else {
      const cwd = rootDirFromUri(rootUri);
      const found = findServerProgram(bin, cwd);
      this.tsserver = found?.tsserver;
      this.proc = spawn(found?.command ?? programPath(bin), [...(found?.args ?? []), ...args], {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        // Windows: the server starts its helpers (python, npm, shellcheck) by name, and must not find them in the project.
        ...(process.platform === "win32" ? { env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" }, windowsHide: true } : {}),
      });
    }
    this.proc.on("error", () => {
      this.markGone();
    });
    this.gone = new Promise<never>((_, rej) => {
      this.markGone = () => rej(new Error("language server process exited"));
    });
    this.gone.catch(() => {});
    this.proc.on("exit", (code) => {
      this.disposed = true;
      this.markGone();
      if (ssh && !this.userDisposed && code === SSH_NETWORK_EXIT) onTransportDrop?.();
    });
    this.proc.stderr?.setEncoding("utf8"); // drain to avoid backpressure; servers log here
    this.proc.stderr?.on("data", () => {});

    this.conn = createMessageConnection(
      new StreamMessageReader(this.proc.stdout!),
      new StreamMessageWriter(this.proc.stdin!),
    );
    // Server→client requests we must answer so the server doesn't block (pyright/tsserver use these).
    this.conn.onRequest("workspace/configuration", (p: { items?: unknown[] }) => (p.items ?? []).map(() => ({})));
    this.conn.onRequest("client/registerCapability", () => null);
    this.conn.onRequest("client/unregisterCapability", () => null);
    this.conn.onRequest("window/workDoneProgress/create", () => null);
    this.conn.onRequest("workspace/applyEdit", () => ({ applied: false }));
    this.conn.onNotification("textDocument/publishDiagnostics", (p: { uri: string; diagnostics: LspDiagnostic[] }) => {
      onDiagnostics(p.uri, p.diagnostics ?? []);
    });
    this.conn.onClose(() => {
      this.disposed = true;
    });
    this.conn.onError(() => {});
    this.conn.listen();

    // A server that dies before answering `initialize` must fail `ready` (else every request would hang).
    this.ready = Promise.race([this.initialize(), this.gone]);
    this.ready.catch(() => {});
  }

  private async initialize(): Promise<void> {
    const result = (await this.conn.sendRequest("initialize", {
      processId: process.pid,
      rootUri: this.rootUri,
      ...(this.tsserver ? { initializationOptions: { tsserver: { path: this.tsserver } } } : {}),
      workspaceFolders: [{ uri: this.rootUri, name: "workspace" }],
      capabilities: {
        textDocument: {
          synchronization: { didSave: true, dynamicRegistration: false },
          completion: {
            completionItem: {
              snippetSupport: true,
              documentationFormat: ["markdown", "plaintext"],
              insertReplaceSupport: true,
            },
            contextSupport: true,
          },
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: { linkSupport: false },
          references: {},
          signatureHelp: { signatureInformation: { documentationFormat: ["markdown", "plaintext"] } },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          formatting: {},
          rename: { prepareSupport: false },
          publishDiagnostics: { relatedInformation: true },
        },
        workspace: { workspaceFolders: true, configuration: true, applyEdit: false },
      },
    })) as { capabilities?: Record<string, unknown> };
    this.caps = summarizeCaps(result.capabilities ?? {});
    this.conn.sendNotification("initialized", {});
  }

  async capabilities(): Promise<LspCapabilities | null> {
    try {
      await this.ready;
      return this.caps;
    } catch {
      return null;
    }
  }

  async didOpen(uri: string, languageId: string, text: string): Promise<void> {
    const again = this.opened.has(uri); // replayed after a crash, or open in a second tab
    // Track first so a reconnect can replay this document even if the server dies before it was ready.
    this.opened.add(uri);
    this.docs.set(uri, { languageId, version: 1, text });
    try {
      await this.ready;
    } catch {
      return;
    }
    const now = this.docs.get(uri); // typed in, or closed, while the server was starting
    if (this.disposed || !now) return;
    if (again) this.conn.sendNotification("textDocument/didClose", { textDocument: { uri } });
    this.conn.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId: now.languageId, version: now.version, text: now.text },
    });
  }

  didChange(uri: string, version: number, text: string): void {
    if (!this.opened.has(uri)) return;
    const d = this.docs.get(uri);
    if (d) {
      d.version = version;
      d.text = text;
    }
    // Down, or not started yet: the didOpen that follows carries the latest text.
    if (this.disposed || !this.caps) return;
    try {
      this.conn.sendNotification("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }], // full-document sync
      });
    } catch {
      /* connection closed mid-send */
    }
  }

  didClose(uri: string): void {
    if (!this.opened.delete(uri)) return;
    this.docs.delete(uri);
    if (this.disposed) return;
    try {
      this.conn.sendNotification("textDocument/didClose", { textDocument: { uri } });
    } catch {
      /* closed */
    }
  }

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    await this.ready;
    // It may crash over this very request, which would then never be answered.
    return Promise.race([this.conn.sendRequest(method, params), this.gone]);
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    this.disposed = true;
    this.userDisposed = true;
    try {
      this.conn.dispose();
    } catch {
      /* ignore */
    }
    try {
      this.proc.kill();
    } catch {
      /* ignore */
    }
  }
}

function rootDirFromUri(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  // `file:///C:/…` is `C:\…` there, not what follows the scheme.
  if (process.platform === "win32" && /^file:\/\/\/[a-z](:|%3a)/i.test(uri)) return fileURLToPath(uri);
  return decodeURIComponent(uri.slice("file://".length));
}

function summarizeCaps(c: Record<string, unknown>): LspCapabilities {
  const comp = c.completionProvider as { triggerCharacters?: string[] } | undefined;
  const sig = c.signatureHelpProvider as { triggerCharacters?: string[] } | undefined;
  return {
    completion: !!c.completionProvider,
    completionTriggers: comp?.triggerCharacters ?? [],
    hover: !!c.hoverProvider,
    definition: !!c.definitionProvider,
    references: !!c.referencesProvider,
    signatureHelp: !!c.signatureHelpProvider,
    signatureHelpTriggers: sig?.triggerCharacters ?? [],
    documentSymbol: !!c.documentSymbolProvider,
    formatting: !!c.documentFormattingProvider,
    rename: !!c.renameProvider,
  };
}

const MAX_CRASHES = 5;
const CRASH_WINDOW_MS = 3 * 60_000;

export const lspModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  // Key: `${spaceId}::${bin}` — one server process per binary per Space (ts+tsx+js share one).
  const servers = new Map<string, LspServer>();
  // Cache remote `command -v` results so we don't pay an SSH round-trip on every open.
  const remoteAvail = new Map<string, boolean>();

  function root(space: Space): string {
    return space.folder?.ssh ? (space.folder.path ?? "~") : ctx.spaceRoot(space);
  }
  function rootUri(space: Space): string {
    return space.folder?.ssh ? `file://${root(space)}` : pathToFileURL(root(space)).href;
  }
  /** Canonical server-side `file://` uri for a Space-relative path. */
  function uriFor(space: Space, rel: string): string {
    if (space.folder?.ssh) return `file://${posix.join(root(space), rel)}`;
    return pathToFileURL(ctx.resolveInSpace(space, rel)).href;
  }
  /** Map a server `file://` uri back to a Space-relative path (for diagnostics → the open model). */
  function relFor(space: Space, uri: string): string {
    const abs = rootDirFromUri(uri);
    const base = root(space);
    if (process.platform === "win32" && !space.folder?.ssh) {
      const rel = relative(base, abs);
      return rel.startsWith("..") || isAbsolute(rel) ? abs : rel.replace(/\\/g, "/");
    }
    return abs.startsWith(base + "/") ? abs.slice(base.length + 1) : abs;
  }

  async function available(space: Space, bin: string): Promise<boolean> {
    if (!space.folder?.ssh) return !!findServerProgram(bin, root(space));
    if (!isSafeSshHost(space.folder.ssh)) return false;
    const key = `${space.folder.ssh}::${bin}`;
    const cached = remoteAvail.get(key);
    if (cached !== undefined) return cached;
    const ok = await new Promise<boolean>((resolve) => {
      const p = spawn(
        sshBin(),
        ["-T", ...sshAuthArgs(space.folder!.ssh!), "-o", "ConnectTimeout=10", space.folder!.ssh!, `bash -lc 'command -v ${bin}'`],
        { stdio: ["ignore", "ignore", "ignore"], env: sshEnv(space.folder!.ssh!) },
      );
      const timer = setTimeout(() => p.kill("SIGKILL"), 15_000); // hard cap on top of ConnectTimeout
      p.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
      p.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (ok) remoteAvail.set(key, ok); // don't cache a (possibly transient) failure forever
    return ok;
  }

  const maxAttempts = Number(process.env.MELON_LSP_RECONNECT_ATTEMPTS) || 5;
  const baseMs = Number(process.env.MELON_LSP_RECONNECT_BASE_MS) || 500;
  const reconnecting = new Map<string, Promise<LspServer | null>>();
  /** When each server last crashed: one that keeps crashing is left alone for a while. */
  const crashes = new Map<string, number[]>();
  let unsubscribe: (() => void) | null = null;

  function create(space: Space, reg: { bin: string; args: string[] }, key: string): LspServer {
    const srv: LspServer = new LspServer(
      rootUri(space),
      reg.bin,
      reg.args,
      space.folder?.ssh,
      (uri, diags) => {
        ctx.bus.emit("lsp.diagnostics", { spaceId: space.id, path: relFor(space, uri), diagnostics: diags });
      },
      space.folder?.ssh
        ? () => {
            // Only reconnect the instance we still track (not one already replaced/disposed).
            if (servers.get(key) === srv && !reconnecting.has(key))
              reconnecting.set(key, reconnect(space, reg, key, srv));
          }
        : undefined,
    );
    return srv;
  }

  /** ssh transport died: re-spawn + re-initialize the server and replay open documents, with bounded backoff. */
  async function reconnect(
    space: Space,
    reg: { bin: string; args: string[] },
    key: string,
    old: LspServer,
  ): Promise<LspServer | null> {
    const ev = (
      state: "connecting" | "reconnecting" | "connected" | "failed",
      attempt: number,
      extra: { delayMs?: number; error?: RpcError } = {},
    ) =>
      ctx.bus.emit("lsp.status", {
        spaceId: space.id,
        server: reg.bin,
        state,
        attempt,
        maxAttempts,
        ...(extra.delayMs != null ? { delayMs: extra.delayMs } : {}),
        ...(extra.error ? { error: extra.error.toJSON() } : {}),
      });
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (servers.get(key) !== old) return null; // space closed / disposed meanwhile
        const delayMs = backoffDelay(attempt, baseMs, 15000);
        ev("reconnecting", attempt, { delayMs });
        await new Promise((r) => setTimeout(r, delayMs));
        if (servers.get(key) !== old) return null;
        const next = create(space, reg, key);
        if (await next.capabilities()) {
          for (const [uri, d] of old.docs) await next.didOpen(uri, d.languageId, d.text);
          servers.set(key, next);
          ev("connected", attempt);
          return next;
        }
        next.dispose();
      }
      servers.delete(key);
      ev("failed", maxAttempts, {
        error: new RpcError(
          "unavailable",
          `language server ${reg.bin} lost its ssh connection; gave up after ${maxAttempts} attempts`,
        ),
      });
      return null;
    } finally {
      reconnecting.delete(key);
    }
  }

  async function ensure(space: Space, languageId: string): Promise<LspServer | null> {
    const reg = SERVERS[languageId];
    if (!reg) return null;
    const key = `${space.id}::${reg.bin}`;
    const pending = reconnecting.get(key);
    if (pending) return pending; // wait for the transparent reconnect instead of starting a docless server
    const old = servers.get(key);
    if (old && !old.isDisposed()) return old;
    if (old && !old.crashCounted) {
      old.crashCounted = true;
      crashes.set(key, [...(crashes.get(key) ?? []), Date.now()].slice(-MAX_CRASHES));
    }
    const recent = crashes.get(key) ?? [];
    if (recent.length === MAX_CRASHES && Date.now() - recent[0]! < CRASH_WINDOW_MS) return null;
    if (!(await available(space, reg.bin))) return null;
    const now = servers.get(key);
    if (now && now !== old) return now; // another call started it meanwhile
    const srv = create(space, reg, key);
    servers.set(key, srv);
    // It crashed: the new one gets the documents that are open, or it would know nothing until each was reopened.
    for (const [uri, d] of old?.docs ?? []) void srv.didOpen(uri, d.languageId, d.text);
    return srv;
  }

  return {
    name: "lsp",
    handlers: {
      "lsp.open": async ({ spaceId, path, languageId, text }) => {
        const space = await ctx.requireSpace(spaceId);
        const srv = await ensure(space, languageId);
        if (!srv) return { ok: false, capabilities: null };
        await srv.didOpen(uriFor(space, path), languageId, text);
        return { ok: true, capabilities: await srv.capabilities() };
      },
      "lsp.change": async ({ spaceId, path, languageId, version, text }) => {
        const space = await ctx.requireSpace(spaceId);
        let srv = servers.get(`${space.id}::${SERVERS[languageId]?.bin}`);
        // Typing is what usually follows a crash: keep the text current for the one that replaces it, and start it.
        srv?.didChange(uriFor(space, path), version, text);
        if (srv?.isDisposed() && !space.folder?.ssh) srv = (await ensure(space, languageId)) ?? undefined;
      },
      "lsp.close": async ({ spaceId, path, languageId }) => {
        const space = await ctx.requireSpace(spaceId);
        const srv = servers.get(`${space.id}::${SERVERS[languageId]?.bin}`);
        srv?.didClose(uriFor(space, path));
      },
      "lsp.request": async ({ spaceId, path, languageId, method, params }) => {
        // What the editor asks, and nothing that acts (`workspace/executeCommand`, edits applied by the server).
        if (!EDITOR_REQUESTS.has(method)) return null;
        const space = await ctx.requireSpace(spaceId);
        const srv = await ensure(space, languageId);
        if (!srv) return null;
        const full = { ...(params ?? {}), textDocument: { uri: uriFor(space, path) } };
        try {
          return await srv.request(method, full as Record<string, unknown>);
        } catch {
          return null; // a server that doesn't implement the method (or errored) → no result, no crash
        }
      },
    },
    init() {
      // A deleted Space's language servers have no editor left to serve.
      unsubscribe = ctx.bus.subscribe((event, payload) => {
        if (event !== "space.removed") return;
        const prefix = `${(payload as { id: string }).id}::`;
        for (const [key, srv] of servers) {
          if (!key.startsWith(prefix)) continue;
          servers.delete(key); // before dispose, so a reconnect loop for it aborts
          reconnecting.delete(key);
          srv.dispose();
        }
      });
    },
    dispose() {
      unsubscribe?.();
      const live = [...servers.values()];
      servers.clear(); // clearing first makes any in-flight reconnect loop abort
      for (const s of live) s.dispose();
    },
  };
};
