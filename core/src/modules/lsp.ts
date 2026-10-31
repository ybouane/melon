/**
 * LSP module — Monaco language intelligence (PLAN.md §9.1). The Core hosts the actual LSP client: it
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
import { existsSync } from "node:fs";
import { delimiter, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import type { LspCapabilities, LspDiagnostic, Space } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

/** languageId (Monaco's id) → server binary + args. One binary may serve several language ids. */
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

/** Is `bin` on the Core's PATH? (Local check — scans PATH dirs; the Core's PATH is augmented by the shell.) */
function whichLocal(bin: string): boolean {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, bin))) return true;
  }
  return false;
}

/** A live language-server connection for one (space, server-binary). */
class LspServer {
  private proc: ChildProcess;
  private conn: MessageConnection;
  caps: LspCapabilities | null = null;
  private ready: Promise<void>;
  readonly opened = new Set<string>(); // canonical uris currently open
  private disposed = false;

  constructor(
    private readonly rootUri: string,
    bin: string,
    args: string[],
    ssh: string | undefined,
    onDiagnostics: (uri: string, diags: LspDiagnostic[]) => void,
  ) {
    if (ssh) {
      // Run on the remote host; stdio is the LSP byte stream. `bash -lc` picks up the login PATH so a
      // user-installed server is found; `exec` avoids an extra shell on stdout.
      const remoteCmd = `exec ${bin} ${args.join(" ")}`.trim();
      this.proc = spawn(
        "ssh",
        ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3", ssh,
          `cd ${shq(rootDirFromUri(rootUri))} && exec bash -lc ${shq(remoteCmd)}`],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
    } else {
      this.proc = spawn(bin, args, { cwd: rootDirFromUri(rootUri), stdio: ["pipe", "pipe", "pipe"] });
    }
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
    this.conn.onClose(() => { this.disposed = true; });
    this.conn.onError(() => {});
    this.conn.listen();

    this.ready = this.initialize();
  }

  private async initialize(): Promise<void> {
    const result = (await this.conn.sendRequest("initialize", {
      processId: process.pid,
      rootUri: this.rootUri,
      workspaceFolders: [{ uri: this.rootUri, name: "workspace" }],
      capabilities: {
        textDocument: {
          synchronization: { didSave: true, dynamicRegistration: false },
          completion: {
            completionItem: { snippetSupport: true, documentationFormat: ["markdown", "plaintext"], insertReplaceSupport: true },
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
    try { await this.ready; return this.caps; } catch { return null; }
  }

  async didOpen(uri: string, languageId: string, text: string): Promise<void> {
    await this.ready;
    this.opened.add(uri);
    this.conn.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text },
    });
  }

  didChange(uri: string, version: number, text: string): void {
    if (!this.opened.has(uri)) return;
    this.conn.sendNotification("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }], // full-document sync
    });
  }

  didClose(uri: string): void {
    if (!this.opened.delete(uri)) return;
    this.conn.sendNotification("textDocument/didClose", { textDocument: { uri } });
  }

  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    await this.ready;
    return this.conn.sendRequest(method, params);
  }

  isDisposed(): boolean { return this.disposed; }

  dispose(): void {
    this.disposed = true;
    try { this.conn.dispose(); } catch { /* ignore */ }
    try { this.proc.kill(); } catch { /* ignore */ }
  }
}

function rootDirFromUri(uri: string): string {
  return uri.startsWith("file://") ? decodeURIComponent(uri.slice("file://".length)) : uri;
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
    return abs.startsWith(base + "/") ? abs.slice(base.length + 1) : abs;
  }

  async function available(space: Space, bin: string): Promise<boolean> {
    if (!space.folder?.ssh) return whichLocal(bin);
    const key = `${space.folder.ssh}::${bin}`;
    const cached = remoteAvail.get(key);
    if (cached !== undefined) return cached;
    const ok = await new Promise<boolean>((resolve) => {
      const p = spawn("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", space.folder!.ssh!,
        `bash -lc 'command -v ${bin}'`], { stdio: ["ignore", "ignore", "ignore"] });
      const timer = setTimeout(() => p.kill("SIGKILL"), 15_000); // hard cap on top of ConnectTimeout
      p.on("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
      p.on("error", () => { clearTimeout(timer); resolve(false); });
    });
    if (ok) remoteAvail.set(key, ok); // don't cache a (possibly transient) failure forever
    return ok;
  }

  async function ensure(space: Space, languageId: string): Promise<LspServer | null> {
    const reg = SERVERS[languageId];
    if (!reg) return null;
    const key = `${space.id}::${reg.bin}`;
    let srv = servers.get(key);
    if (srv && srv.isDisposed()) { servers.delete(key); srv = undefined; }
    if (srv) return srv;
    if (!(await available(space, reg.bin))) return null;
    srv = new LspServer(rootUri(space), reg.bin, reg.args, space.folder?.ssh, (uri, diags) => {
      ctx.bus.emit("lsp.diagnostics", { spaceId: space.id, path: relFor(space, uri), diagnostics: diags });
    });
    servers.set(key, srv);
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
        const srv = servers.get(`${space.id}::${SERVERS[languageId]?.bin}`);
        srv?.didChange(uriFor(space, path), version, text);
      },
      "lsp.close": async ({ spaceId, path, languageId }) => {
        const space = await ctx.requireSpace(spaceId);
        const srv = servers.get(`${space.id}::${SERVERS[languageId]?.bin}`);
        srv?.didClose(uriFor(space, path));
      },
      "lsp.request": async ({ spaceId, path, languageId, method, params }) => {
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
    dispose() {
      for (const s of servers.values()) s.dispose();
      servers.clear();
    },
  };
};
