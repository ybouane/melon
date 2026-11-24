/**
 * Melon's MCP server (docs/AGENT-SESSIONS.md §14): agents (Melon's own and external MCP clients) list, read, launch,
 * send to, steer, interrupt and wait on agent threads.
 *
 * Transport (§14.1):
 * - `/mcp` on the Core's existing unix-socket HTTP handler (core/src/sync/server.ts): stateless Streamable HTTP with
 *   JSON responses, one request per connection (the socket's framing). No TCP port. `Authorization: Bearer <token>`
 *   names the client; without one the caller is "unpaired" (it can initialize and list tools, nothing else), which is
 *   how the bridge stays up while the user decides on its pairing.
 * - `/mcp/pair`, `/mcp/pair/wait`: the bridge's first-run pairing (auth.ts). `/mcp/events`: milestones for the bridge
 *   to forward as `notifications/message`.
 * - The `melon-mcp` stdio bridge (bridge.ts) forwards MCP stdio to `/mcp`. It finds the socket from `$MELON_SOCK` or
 *   `<home>/mcp/endpoint.json`, which this Core writes while it listens.
 * - Melon's own Claude threads get an in-process SDK server bound to the thread (no bridge, no token); its own Codex
 *   threads get the bridge with a session token, revoked when the process exits (`withMelonMcp`).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { RpcError } from "@melon/rpc-protocol";
import type { McpAccess, McpConnectInfo, MelonMcpSession, Thread, ThreadEvent } from "@melon/types";
import type { CoreContext } from "../../ctx.js";
import type { CoreModule } from "../../modules/module.js";
import { isMcpAccess, mcpCaller } from "../../capabilities.js";
import { logDebug, logWarn } from "../../log.js";
import { CORE_VERSION } from "../../version.js";
import { isCompiled } from "../../host-runtime.js";
import type { RuntimeFactory, SpawnSpec } from "../runtimes.js";
import { McpAuth } from "./auth.js";
import { callTool, LAUNCHES_PER_MINUTE, listTools, threadAccess, type McpIdentity, type Milestone, type MilestoneSource, type ToolEnv } from "./tools.js";

export const MCP_SERVER_NAME = "melon";
const MILESTONE_KEEP = 2000;

/** The router surface the hub needs (the Router, or a test double). */
export interface McpDispatcher {
  dispatch(method: never, params: never): Promise<unknown>;
}

export interface McpHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

// ── milestones (§14.4) ────────────────────────────────────────────────────────────────────────────────────────────

class MilestoneLog implements MilestoneSource {
  private list: Milestone[] = [];
  private seq = 0;
  private waiters = new Set<() => void>();
  /** Thread → its Space and title (turn and request events don't carry them). */
  private threads = new Map<string, { spaceId: string; title: string; availability: string }>();
  /** Already reported (a turn settles once; a request is asked and resolved once). */
  private seen = new Set<string>();

  head(): number {
    return this.seq;
  }

  after(cursor: number, o: { threadId?: string; spaceId?: string; types?: string[]; limit: number }): Milestone[] {
    const out: Milestone[] = [];
    for (const m of this.list) {
      if (m.cursor <= cursor) continue;
      if (o.threadId && m.threadId !== o.threadId) continue;
      if (o.spaceId && m.spaceId !== o.spaceId) continue;
      if (o.types && !o.types.includes(m.type)) continue;
      out.push(m);
      if (out.length >= o.limit) break;
    }
    return out;
  }

  waitFor(cursor: number, ms: number): Promise<void> {
    if (this.seq > cursor || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
    });
  }

  private push(m: Omit<Milestone, "cursor" | "at"> & { at?: number }, key: string): void {
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > MILESTONE_KEEP * 4) this.seen = new Set([...this.seen].slice(-MILESTONE_KEEP * 2));
    const info = this.threads.get(m.threadId);
    this.list.push({ ...(info ? { spaceId: info.spaceId, title: info.title } : {}), ...m, at: m.at ?? Date.now(), cursor: ++this.seq } as Milestone);
    if (this.list.length > MILESTONE_KEEP) this.list.splice(0, this.list.length - MILESTONE_KEEP);
    for (const w of [...this.waiters]) w();
  }

  /** A committed thread event. */
  observe(ev: ThreadEvent): void {
    switch (ev.type) {
      case "thread.upserted": {
        const t = ev.thread;
        const prev = this.threads.get(t.threadId);
        this.threads.set(t.threadId, { spaceId: t.spaceId, title: t.title, availability: t.availability.availability });
        if (!prev && t.createdAt >= ev.at - 5000 && t.counts.turns <= 1)
          this.push({ type: "thread.created", threadId: t.threadId, spaceId: t.spaceId, title: t.title, at: ev.at }, `c:${t.threadId}`);
        if (prev && prev.availability !== t.availability.availability)
          this.push({ type: "thread.ownership_changed", threadId: t.threadId, availability: t.availability.availability, at: ev.at }, `o:${t.threadId}:${ev.seq}`);
        return;
      }
      case "ownership.changed": {
        const info = this.threads.get(ev.threadId);
        if (info) info.availability = ev.availability.availability;
        if (ev.previous.availability !== ev.availability.availability)
          this.push({ type: "thread.ownership_changed", threadId: ev.threadId, availability: ev.availability.availability, at: ev.at }, `o:${ev.threadId}:${ev.seq}`);
        return;
      }
      case "turn.upserted": {
        const t = ev.turn;
        if (t.status === "completed" || t.status === "interrupted" || t.status === "failed")
          this.push({ type: "thread.turn_settled", threadId: t.threadId, turnId: t.turnId, status: t.status, at: ev.at }, `t:${t.turnId}`);
        return;
      }
      case "request.upserted": {
        const r = ev.request;
        if (r.status === "pending") this.push({ type: "thread.needs_input", threadId: r.threadId, turnId: r.turnId, requestId: r.requestId, kind: r.kind, at: ev.at }, `r:${r.requestId}`);
        else this.push({ type: "thread.input_resolved", threadId: r.threadId, turnId: r.turnId, requestId: r.requestId, kind: r.kind, status: r.status, at: ev.at }, `rr:${r.requestId}`);
        return;
      }
      default:
        return;
    }
  }

  dispose(): void {
    for (const w of [...this.waiters]) w();
  }
}

// ── the hub ───────────────────────────────────────────────────────────────────────────────────────────────────────

export class McpHub {
  readonly auth: McpAuth;
  readonly milestones = new MilestoneLog();
  private router: McpDispatcher | null = null;
  private launches = new Map<string, number[]>();
  private unsubscribe: (() => void) | null = null;
  private endpointFile: string | null = null;
  socketPath: string | null = null;

  constructor(private ctx: CoreContext) {
    this.auth = new McpAuth(ctx.getDb(), ctx.config.home);
    this.auth.onChange = () => ctx.bus.emit("agentMcp.clientsChanged", {});
    this.auth.onPairing = (p) => ctx.bus.emit("agentMcp.pairing", p);
    this.auth.onPairingResolved = (pairingId, approved) => ctx.bus.emit("agentMcp.pairingResolved", { pairingId, approved });
    // Before any module starts a provider process: a restarted Core has none left, so their tokens go.
    try {
      this.auth.init();
    } catch (e) {
      logWarn("agents", "could not tidy MCP clients", e);
    }
  }

  /** The router the tools dispatch through (set once the Core assembled it). */
  attach(router: McpDispatcher): void {
    this.router = router;
  }

  init(): void {
    this.unsubscribe = this.ctx.bus.subscribe((event, payload) => {
      if (event !== "agent.thread") return;
      try {
        this.milestones.observe((payload as { event: ThreadEvent }).event);
      } catch (e) {
        logDebug("agents", "milestone skipped", e);
      }
    });
  }

  // ── identity and tools ──────────────────────────────────────────────────────────────────────────────────────────

  private call = (identity: McpIdentity) => async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    if (!this.router) throw new RpcError("unavailable", "Melon is still starting.");
    // Who's calling: set here from the verified identity, never taken from the client.
    const p = method.startsWith("agents.") ? { ...params, __client: mcpCaller(identity.clientId) } : params;
    return (await this.router.dispatch(method as never, p as never)) as T;
  };

  envFor(identity: McpIdentity): ToolEnv {
    return {
      identity,
      call: this.call(identity),
      milestones: this.milestones,
      noteLaunch: (clientId) => this.noteLaunch(clientId),
    };
  }

  /** The caller's access now: an external client's level, a thread's permission mode (live), nothing when unpaired. */
  async accessOf(identity: McpIdentity): Promise<McpAccess | null> {
    if (identity.kind === "unpaired") return null;
    if (identity.kind === "external") return identity.access ?? null;
    if (!identity.threadId) return null;
    try {
      return threadAccess(await this.call(identity)<Thread>("agents.thread", { threadId: identity.threadId }));
    } catch {
      return null;
    }
  }

  private noteLaunch(clientId: string): void {
    const now = Date.now();
    const list = (this.launches.get(clientId) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= LAUNCHES_PER_MINUTE) {
      this.launches.set(clientId, list);
      throw new RpcError("rate_limited", `At most ${LAUNCHES_PER_MINUTE} sessions a minute can be started over MCP. Try again in a minute.`);
    }
    list.push(now);
    this.launches.set(clientId, list);
  }

  /** An MCP protocol server for one identity (tools only, plus logging so clients can subscribe to milestones). */
  private install(server: Server, identity: McpIdentity): void {
    const env = this.envFor(identity);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(await this.accessOf(identity), identity.kind === "unpaired") as never }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => (await callTool(req.params.name, req.params.arguments, env, await this.accessOf(identity))) as never);
  }

  private serverInfo() {
    return { name: MCP_SERVER_NAME, title: "Melon", version: CORE_VERSION };
  }

  private instructions(): string {
    return "Melon's agent sessions: list them (melon_thread_list), read one (melon_thread_read), start one (melon_thread_launch), send to it (melon_thread_send), and wait for it (melon_thread_wait). Approvals are always left to the person in Melon.";
  }

  // ── HTTP (/mcp on the Core socket) ──────────────────────────────────────────────────────────────────────────────

  /** null = unpaired (no token); "invalid" = a token Melon doesn't know or revoked. */
  identityFromAuthorization(header: string | undefined): McpIdentity | null | "invalid" {
    if (!header) return null;
    const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!m) return "invalid";
    const c = this.auth.verify(m[1]);
    if (!c) return "invalid";
    if (c.kind === "session") return { clientId: c.clientId, kind: "session", label: c.label, ...(c.threadId ? { threadId: c.threadId } : {}) };
    return { clientId: c.clientId, kind: "external", label: c.label, access: c.access };
  }

  async handleHttp(method: string, url: string, headers: Record<string, string>, body: Buffer): Promise<McpHttpResponse> {
    const path = url.split("?")[0] ?? "/mcp";
    const json = (status: number, v: unknown): McpHttpResponse => ({ status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(v)) });
    const parse = (): Record<string, unknown> => {
      try {
        const v = JSON.parse(body.toString("utf8") || "{}");
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
      } catch {
        return {};
      }
    };
    try {
      if (path === "/mcp/pair" && method === "POST") {
        const o = parse();
        return json(200, this.auth.requestPairing(o));
      }
      if (path === "/mcp/pair/wait" && method === "POST") {
        const o = parse();
        if (typeof o.pairingId !== "string") return json(400, { error: { code: "invalid_params", message: "pairingId is required." } });
        const timeoutMs = typeof o.timeoutMs === "number" ? Math.max(0, Math.min(45_000, o.timeoutMs)) : 30_000;
        return json(200, { status: await this.auth.pairingStatus(o.pairingId, timeoutMs) });
      }
      const identity = this.identityFromAuthorization(headers["authorization"]);
      if (identity === "invalid")
        return json(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Melon doesn't recognize this MCP client's token (it was revoked, or its Melon session ended)." } });
      if (path === "/mcp/events" && method === "POST") {
        if (!identity) return json(401, { error: { code: "unauthenticated", message: "Not paired." } });
        const o = parse();
        const after = typeof o.after === "number" ? o.after : this.milestones.head();
        const timeoutMs = typeof o.timeoutMs === "number" ? Math.max(0, Math.min(45_000, o.timeoutMs)) : 30_000;
        let events = this.milestones.after(after, { limit: 100 });
        if (!events.length) {
          await this.milestones.waitFor(after, timeoutMs);
          events = this.milestones.after(after, { limit: 100 });
        }
        return json(200, { events, cursor: events.length ? events[events.length - 1]!.cursor : Math.max(after, this.milestones.head()) });
      }
      if (path !== "/mcp") return json(404, { error: { code: "not_found", message: "No such MCP endpoint." } });
      if (method !== "POST")
        return { status: 405, headers: { allow: "POST", "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed: this server answers POST only (stateless, JSON responses)." } })) };
      return await this.handleMcpPost(identity ?? { clientId: `unpaired-${randomUUID().slice(0, 8)}`, kind: "unpaired", label: "unpaired" }, headers, body);
    } catch (e) {
      if (e instanceof RpcError) return json(e.code === "rate_limited" ? 429 : 400, { error: { code: e.code, message: e.message } });
      logWarn("agents", "MCP request failed", e);
      return json(500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    }
  }

  private async handleMcpPost(identity: McpIdentity, headers: Record<string, string>, body: Buffer): Promise<McpHttpResponse> {
    const server = new Server(this.serverInfo(), { capabilities: { tools: { listChanged: true }, logging: {} }, instructions: this.instructions() });
    this.install(server, identity);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      const h = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream" });
      const v = headers["mcp-protocol-version"];
      if (v) h.set("mcp-protocol-version", v);
      const res = await transport.handleRequest(new Request("http://melon.invalid/mcp", { method: "POST", headers: h, body: new Uint8Array(body) }));
      const out: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        if (key === "content-type" || key === "mcp-protocol-version") out[key] = value;
      });
      return { status: res.status, headers: out, body: Buffer.from(await res.arrayBuffer()) };
    } finally {
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
  }

  // ── Melon's own threads (§14.1) ─────────────────────────────────────────────────────────────────────────────────

  /** The in-process server for one of Melon's Claude threads: `{ type: "sdk", name, instance }` for the Agent SDK's
   *  `mcpServers`. Bound to the thread; its access follows the thread's permission mode. */
  sdkServerFor(threadId: string): { type: "sdk"; name: string; instance: McpServer } {
    const instance = new McpServer(this.serverInfo(), { capabilities: { tools: { listChanged: true } }, instructions: this.instructions() });
    this.install(instance.server, threadIdentity(threadId));
    return { type: "sdk", name: MCP_SERVER_NAME, instance };
  }

  /** An MCP session for a provider process Melon is about to start, or null (the provider can't reach this Core's
   *  MCP: a plain-SSH host, no bridge, MCP turned off). `close` revokes what it handed out. */
  openSession(spec: Pick<SpawnSpec, "thread">): { session: MelonMcpSession; close(): void } | null {
    if (process.env.MELON_AGENTS_MCP === "0") return null;
    const t = spec.thread;
    if (t.internal?.host) return null; // the provider runs on another machine
    if (t.provider === "claude")
      return { session: { name: MCP_SERVER_NAME, sdkServer: this.sdkServerFor(t.threadId), newSdkServer: () => this.sdkServerFor(t.threadId) }, close: () => {} };
    if (t.provider !== "codex" && t.provider !== "mock") return null;
    const bridge = bridgeCommand();
    if (!bridge || !this.socketPath) return null;
    const { clientId, tokenFile } = this.auth.mintSession(t.threadId, `${t.provider === "codex" ? "Codex" : t.provider} · ${t.title}`.slice(0, 120), threadAccess(t as Thread) ?? "read-only");
    const session: MelonMcpSession = {
      name: MCP_SERVER_NAME,
      stdio: {
        command: bridge[0]!,
        args: bridge.slice(1),
        env: { MELON_SOCK: this.socketPath, MELON_HOME: this.ctx.config.home, MELON_MCP_TOKEN_FILE: tokenFile },
      },
    };
    let closed = false;
    return {
      session,
      close: () => {
        if (closed) return;
        closed = true;
        this.auth.revoke(clientId);
      },
    };
  }

  // ── discovery and Settings ──────────────────────────────────────────────────────────────────────────────────────

  /** The Core listens on `socket`: tell bridges started outside Melon where (`<home>/mcp/endpoint.json`). */
  publishEndpoint(socket: string): void {
    this.socketPath = socket;
    const file = join(this.ctx.config.home, "mcp", "endpoint.json");
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ socket, pid: process.pid, version: CORE_VERSION }) + "\n", { mode: 0o600 });
      renameSync(tmp, file);
      this.endpointFile = file;
    } catch (e) {
      logWarn("agents", "could not publish the MCP endpoint", e);
    }
  }

  clearEndpoint(): void {
    const file = this.endpointFile;
    this.endpointFile = null;
    if (!file) return;
    try {
      const cur = JSON.parse(readFileSync(file, "utf8")) as { pid?: number };
      if (cur.pid === process.pid) rmSync(file, { force: true });
    } catch {
      /* already gone or another Core's */
    }
  }

  connectInfo(): McpConnectInfo {
    const cmd = bridgeCommand();
    const quote = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
    const tomlStr = (s: string): string => JSON.stringify(s);
    return {
      command: cmd,
      claudeCode: cmd ? `claude mcp add --scope user ${MCP_SERVER_NAME} -- ${cmd.map(quote).join(" ")}` : null,
      codexToml: cmd ? `[mcp_servers.${MCP_SERVER_NAME}]\ncommand = ${tomlStr(cmd[0]!)}\n${cmd.length > 1 ? `args = [${cmd.slice(1).map(tomlStr).join(", ")}]\n` : ""}` : null,
      socket: this.socketPath,
    };
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.milestones.dispose();
    this.auth.dispose();
    this.clearEndpoint();
  }
}

const threadIdentity = (threadId: string): McpIdentity => ({ clientId: `t_${threadId.replace(/[^\w-]/g, "_")}`.slice(0, 60), kind: "thread", label: "Melon session", threadId });

/**
 * How to run the bridge from this Core: `MELON_MCP_BRIDGE` (a path), the runtime's `bin/melon-mcp` launcher (packaged:
 * tooling/package-core.mjs), the compiled single binary's `mcp` subcommand, or `node <dist>/agents/mcp/bridge.js`.
 */
export function bridgeCommand(): string[] | null {
  const env = process.env.MELON_MCP_BRIDGE;
  if (env) return [env];
  // The single binary: `melon-service mcp` (its bin/melon-mcp launcher, when installed, says the same).
  if (isCompiled) return [process.execPath, "mcp"];
  const here = dirname(fileURLToPath(import.meta.url));
  // <runtime>/app/dist/agents/mcp → <runtime>/bin/melon-mcp
  const launcher = resolvePath(here, "..", "..", "..", "..", "bin", "melon-mcp");
  if (existsSync(launcher)) return [launcher];
  for (const f of ["bridge.js", "bridge.ts"]) {
    const p = join(here, f);
    if (!existsSync(p)) continue;
    return f.endsWith(".ts") ? [process.execPath, "--import", "tsx", p] : [process.execPath, p];
  }
  return null;
}

/**
 * Wrap the agents RuntimeFactory: each provider process Melon starts gets its MCP session in `spec.mcp` (the factory
 * passes it on to the adapter as `extra.melonMcp`), and a session token is revoked when that process exits.
 */
export function withMelonMcp(ctx: CoreContext, inner: RuntimeFactory): RuntimeFactory {
  return async (spec) => {
    let opened: ReturnType<McpHub["openSession"]> = null;
    try {
      opened = ctx.runtime.mcp?.openSession(spec) ?? null;
    } catch (e) {
      logWarn("agents", "could not prepare the MCP session", e);
    }
    try {
      const rt = await inner(opened ? { ...spec, mcp: opened.session } : spec);
      if (opened) {
        const close = opened.close;
        void rt.exited().then(close, close);
      }
      return rt;
    } catch (e) {
      opened?.close();
      throw e;
    }
  };
}

// ── the RPC module (Settings ▸ Agents) ────────────────────────────────────────────────────────────────────────────

/** `agentMcp.*`: trusted callers only (the shell). No web tool has the prefix in its capabilities. */
export function mcpAgentsModule(ctx: CoreContext): CoreModule {
  const hub = new McpHub(ctx);
  ctx.runtime.mcp = hub;
  const accessParam = (v: unknown): McpAccess => {
    if (!isMcpAccess(v)) throw new RpcError("invalid_params", "access must be read-only, approval-required, auto-accept-edits, auto or full-access.");
    return v;
  };
  return {
    name: "agentMcp",
    init() {
      hub.init();
    },
    handlers: {
      "agentMcp.clients": (p) => hub.auth.list(p?.includeRevoked === true),
      "agentMcp.addClient": (p) => {
        if (typeof p?.label !== "string") throw new RpcError("invalid_params", "label is required.");
        return hub.auth.create({ label: p.label, kind: "external", access: accessParam(p.access) });
      },
      "agentMcp.revoke": (p) => {
        if (typeof p?.clientId !== "string") throw new RpcError("invalid_params", "clientId is required.");
        hub.auth.revoke(p.clientId);
      },
      "agentMcp.pairings": () => hub.auth.pendingPairings(),
      "agentMcp.answerPairing": (p) => {
        if (typeof p?.pairingId !== "string") throw new RpcError("invalid_params", "pairingId is required.");
        const client = hub.auth.answerPairing(p.pairingId, p.approve === true, p.approve === true ? accessParam(p.access ?? "approval-required") : "read-only");
        return client ? { client } : {};
      },
      "agentMcp.connectInfo": () => hub.connectInfo(),
    },
    dispose() {
      hub.dispose();
      if (ctx.runtime.mcp === hub) delete ctx.runtime.mcp;
    },
  };
}
