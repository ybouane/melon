#!/usr/bin/env node
/**
 * `melon-mcp`: the stdio bridge to Melon's MCP server (docs/AGENT-SESSIONS.md §14.1). It speaks MCP stdio
 * (newline-delimited JSON-RPC) to the agent and forwards each message to `/mcp` on the Core's unix socket, with
 * `Authorization: Bearer <token>`. No dependencies beyond Node's (it starts fast and runs under Node or Bun).
 *
 *   Claude Code:  claude mcp add melon -- "<Melon.app>/Contents/Resources/melon-service/bin/melon-mcp"
 *   Codex:        [mcp_servers.melon] command = "<…>/bin/melon-mcp"
 *
 * The socket: `--socket`, else `$MELON_SOCK`, else `<home>/mcp/endpoint.json` (written by the running Core).
 * The token: `$MELON_MCP_TOKEN`, `$MELON_MCP_TOKEN_FILE` (Melon's own sessions), `--token-file`, else
 * `<home>/mcp/<client>.token`. With none, the bridge asks Melon for a pairing (the user picks an access level in a
 * native card) and reads the token file Melon writes. Until then the client can initialize and list tools; calls say
 * to allow it in Melon. When it's allowed the bridge sends `notifications/tools/list_changed`.
 *
 * After the client sends `logging/setLevel`, milestones (a turn settled, a session needs input, …) arrive as
 * `notifications/message`.
 */
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";

interface Resp {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** One request over the Core socket's framing: [u32 len][head JSON][body] → [u32 len][head JSON] then [u32 len][chunk]… [u32 0]. */
export function framedRequest(socket: string, method: string, url: string, headers: Record<string, string>, body: Buffer, timeoutMs = 120_000): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const sock = connect(socket);
    let acc = Buffer.alloc(0);
    let head: { status: number; headers: Record<string, string> } | null = null;
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (err: Error | null, r?: Resp): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(r!);
    };
    const timer = setTimeout(() => finish(new Error("Melon didn't answer in time")), timeoutMs);
    sock.on("connect", () => {
      const h = Buffer.from(JSON.stringify({ method, url, headers, bodyLen: body.length }), "utf8");
      const len = Buffer.alloc(4);
      len.writeUInt32BE(h.length, 0);
      sock.write(Buffer.concat([len, h, body]));
    });
    sock.on("data", (d: Buffer) => {
      acc = Buffer.concat([acc, d]);
      for (;;) {
        if (acc.length < 4) return;
        const n = acc.readUInt32BE(0);
        if (!head) {
          if (acc.length < 4 + n) return;
          try {
            head = JSON.parse(acc.subarray(4, 4 + n).toString("utf8"));
          } catch {
            return finish(new Error("bad response from Melon"));
          }
          acc = acc.subarray(4 + n);
          continue;
        }
        if (n === 0) return finish(null, { status: head.status, headers: head.headers ?? {}, body: Buffer.concat(chunks) });
        if (acc.length < 4 + n) return;
        chunks.push(Buffer.from(acc.subarray(4, 4 + n)));
        acc = acc.subarray(4 + n);
      }
    });
    sock.on("error", (e) => finish(e));
    sock.on("close", () => {
      if (head && !settled) finish(null, { status: head.status, headers: head.headers ?? {}, body: Buffer.concat(chunks) });
      else finish(new Error("Melon closed the connection"));
    });
  });
}

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown };

const LEVELS = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"];
const PRETTY: Record<string, string> = { "claude-code": "Claude Code", "codex-mcp-client": "Codex", codex: "Codex", cursor: "Cursor", "cursor-vscode": "Cursor", vscode: "VS Code", "visual-studio-code": "VS Code" };

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (!t.startsWith("--")) continue;
    const eq = t.indexOf("=");
    if (eq > 0) out[t.slice(2, eq)] = t.slice(eq + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) out[t.slice(2)] = argv[++i]!;
    else out[t.slice(2)] = true;
  }
  return out;
}

export function defaultHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MELON_HOME) return env.MELON_HOME;
  return process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Melon") : join(homedir(), ".melon-service", "data");
}

const slugOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "mcp-client";
const shortPath = (p: string): string => {
  const h = homedir();
  return p === h ? "~" : p.startsWith(h + "/") ? "~" + p.slice(h.length) : p;
};

export async function runBridge(argv: string[] = process.argv.slice(2), io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream } = process): Promise<void> {
  const args = parseArgs(argv);
  if (args.help) {
    io.stdout.write("melon-mcp [--client NAME] [--label TEXT] [--socket PATH] [--home DIR] [--token-file FILE] [--no-pair]\nMCP stdio bridge to Melon's agent sessions.\n");
    return;
  }
  const env = process.env;
  const home = typeof args.home === "string" ? args.home : defaultHome(env);
  const log = (m: string): void => {
    io.stderr.write(`[melon-mcp] ${m}\n`);
  };
  const out = (m: Msg): void => {
    io.stdout.write(JSON.stringify(m) + "\n");
  };

  // ── where Melon is ──────────────────────────────────────────────────────────────────────────────────────────────
  const fixedSocket = typeof args.socket === "string" ? args.socket : env.MELON_SOCK || null;
  const endpointSocket = (): string | null => {
    try {
      const e = JSON.parse(readFileSync(join(home, "mcp", "endpoint.json"), "utf8")) as { socket?: string };
      return typeof e.socket === "string" && e.socket ? e.socket : null;
    } catch {
      return null;
    }
  };
  /** The Core's socket now (Melon picks a new one each launch: re-read the endpoint when the old one is gone). */
  const sockets = (): string[] => [...new Set([fixedSocket, endpointSocket()].filter((s): s is string => !!s && existsSync(s)))];
  const request = async (method: string, url: string, headers: Record<string, string>, body: Buffer, timeoutMs?: number): Promise<Resp> => {
    const list = sockets();
    if (!list.length) throw new Error("Melon isn't running (no Melon socket found). Open Melon and try again.");
    let last: unknown;
    for (const s of list) {
      try {
        return await framedRequest(s, method, url, headers, body, timeoutMs);
      } catch (e) {
        last = e;
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ECONNREFUSED") throw e;
      }
    }
    throw new Error(`Melon isn't reachable: ${(last as Error)?.message ?? "no socket"}`);
  };

  // ── who we are ──────────────────────────────────────────────────────────────────────────────────────────────────
  let client = typeof args.client === "string" ? slugOf(args.client) : null;
  let label = typeof args.label === "string" ? args.label : null;
  const tokenFile = (): string | null =>
    env.MELON_MCP_TOKEN_FILE || (typeof args["token-file"] === "string" ? args["token-file"] : null) || (client ? join(home, "mcp", `${client}.token`) : null);
  const readToken = (): string | null => {
    if (env.MELON_MCP_TOKEN) return env.MELON_MCP_TOKEN.trim();
    const f = tokenFile();
    if (!f) return null;
    try {
      return readFileSync(f, "utf8").trim() || null;
    } catch {
      return null;
    }
  };
  let token: string | null = readToken();
  const canPair = !args["no-pair"] && !env.MELON_MCP_TOKEN && !env.MELON_MCP_TOKEN_FILE && typeof args["token-file"] !== "string";
  let protocolVersion: string | null = null;
  let pairing: Promise<void> | null = null;
  let denied = false;

  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
  });

  const pair = (): void => {
    if (pairing || token || !canPair || denied) return;
    pairing = (async () => {
      try {
        const cwd = process.cwd();
        const who = label ?? (client ? (PRETTY[client] ?? client) : "MCP client");
        const r = await request("POST", "/mcp/pair", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ client: client ?? "mcp-client", label: `${who} (${shortPath(cwd)})`, cwd, pid: process.ppid })));
        const p = JSON.parse(r.body.toString("utf8")) as { pairingId?: string; tokenFile?: string; error?: { message?: string } };
        if (r.status !== 200 || !p.pairingId) {
          log(`Melon refused the pairing request: ${p.error?.message ?? r.status}`);
          return;
        }
        log("Waiting for you to allow this client in Melon…");
        for (;;) {
          const w = await request("POST", "/mcp/pair/wait", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ pairingId: p.pairingId, timeoutMs: 30_000 })), 60_000);
          const s = (JSON.parse(w.body.toString("utf8")) as { status?: string }).status;
          if (s === "pending") continue;
          if (s === "approved") {
            const f = p.tokenFile ?? tokenFile();
            token = f ? (() => { try { return readFileSync(f, "utf8").trim() || null; } catch { return null; } })() : null;
            if (token) {
              log("Allowed in Melon.");
              out({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
              if (logLevel) startEvents();
            } else log("Melon allowed this client, but its token file couldn't be read.");
          } else if (s === "denied") {
            denied = true;
            log("Melon declined this client.");
          } else log("The pairing request expired. Use a Melon tool again to ask once more.");
          return;
        }
      } catch (e) {
        log(`Couldn't ask Melon for access: ${(e as Error).message}`);
      } finally {
        pairing = null;
      }
    })();
  };

  // ── milestones → notifications/message ──────────────────────────────────────────────────────────────────────────
  let logLevel: string | null = null;
  let eventsRunning = false;
  let closing = false;
  const startEvents = (): void => {
    if (eventsRunning || !token) return;
    eventsRunning = true;
    void (async () => {
      let cursor: number | undefined;
      while (!closing && token) {
        try {
          const r = await request("POST", "/mcp/events", headers(), Buffer.from(JSON.stringify({ ...(cursor !== undefined ? { after: cursor } : {}), timeoutMs: cursor === undefined ? 0 : 30_000 })), 60_000);
          if (r.status === 401) break;
          const b = JSON.parse(r.body.toString("utf8")) as { events?: Array<Record<string, unknown>>; cursor?: number };
          const first = cursor === undefined;
          if (typeof b.cursor === "number") cursor = b.cursor;
          if (first) continue; // start from now
          for (const ev of b.events ?? []) {
            const level = ev.type === "thread.needs_input" ? "notice" : "info";
            if (LEVELS.indexOf(level) >= LEVELS.indexOf(logLevel ?? "info")) out({ jsonrpc: "2.0", method: "notifications/message", params: { level, logger: "melon", data: ev } });
          }
        } catch {
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
      eventsRunning = false;
    })();
  };

  // ── forwarding ──────────────────────────────────────────────────────────────────────────────────────────────────
  const inflight = new Set<Promise<void>>();
  const errorReply = (id: Msg["id"], code: number, message: string): void => {
    if (id !== undefined && id !== null) out({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const forward = async (m: Msg): Promise<void> => {
    if (m.method === "initialize") {
      const info = (m.params?.clientInfo ?? {}) as { name?: string; title?: string };
      if (!client) client = slugOf(info.name ?? "mcp-client");
      if (!label && (info.title || info.name)) label = info.title ?? PRETTY[slugOf(info.name ?? "")] ?? info.name ?? null;
      if (!token) token = readToken();
      if (!token) pair();
    }
    if (m.method === "logging/setLevel") {
      logLevel = typeof m.params?.level === "string" ? m.params.level : "info";
      startEvents();
    }
    if (m.method === "tools/call" && !token) {
      token = readToken();
      if (!token) pair();
    }
    let r: Resp;
    try {
      r = await request("POST", "/mcp", headers(), Buffer.from(JSON.stringify(m)));
    } catch (e) {
      return errorReply(m.id, -32000, (e as Error).message);
    }
    if (r.status === 401 && token) {
      // Revoked, or a new pairing replaced it: one more try with what's on disk now.
      const fresh = readToken();
      if (fresh && fresh !== token) {
        token = fresh;
        try {
          r = await request("POST", "/mcp", headers(), Buffer.from(JSON.stringify(m)));
        } catch (e) {
          return errorReply(m.id, -32000, (e as Error).message);
        }
      }
    }
    if (r.status === 202 || r.status === 204) return;
    let body: unknown;
    try {
      body = r.body.length ? JSON.parse(r.body.toString("utf8")) : null;
    } catch {
      return errorReply(m.id, -32603, `Melon answered ${r.status} with something that isn't JSON.`);
    }
    if (r.status !== 200) {
      const e = body as { error?: { message?: string; code?: unknown } } | null;
      return errorReply(m.id, typeof e?.error?.code === "number" ? (e.error.code as number) : -32000, e?.error?.message ?? `Melon answered ${r.status}.`);
    }
    for (const reply of Array.isArray(body) ? body : [body]) {
      if (!reply) continue;
      const rr = reply as Msg;
      if (m.method === "initialize" && rr.result && typeof rr.result.protocolVersion === "string") protocolVersion = rr.result.protocolVersion;
      out(rr);
    }
  };

  await new Promise<void>((resolve) => {
    let buf = "";
    const handle = (line: string): void => {
      if (!line.trim()) return;
      let m: Msg;
      try {
        m = JSON.parse(line);
      } catch {
        out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (!m || typeof m !== "object" || Array.isArray(m)) return;
      if (!m.method) return; // a reply to a server request: this server sends none
      const p = forward(m).catch((e) => errorReply(m.id, -32603, (e as Error).message));
      inflight.add(p);
      void p.finally(() => inflight.delete(p));
    };
    io.stdin.setEncoding?.("utf8");
    io.stdin.on("data", (d: string | Buffer) => {
      buf += typeof d === "string" ? d : d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        handle(line);
      }
    });
    io.stdin.on("end", () => {
      if (buf) handle(buf);
      closing = true;
      void Promise.allSettled([...inflight]).then(() => resolve());
    });
  });
}

const isMain = (() => {
  const a = process.argv[1] ?? "";
  return basename(a) === "bridge.js" || basename(a) === "bridge.ts";
})();
if (isMain) {
  runBridge().then(
    () => process.exit(0),
    (e) => {
      process.stderr.write(`[melon-mcp] ${(e as Error).message}\n`);
      process.exit(1);
    },
  );
}
