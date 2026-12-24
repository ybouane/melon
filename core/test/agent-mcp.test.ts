/**
 * Melon's MCP server (docs/AGENT-SESSIONS.md §14, WP5): an MCP SDK client → the `melon-mcp` stdio bridge → a test Core
 * on a temp unix socket (temp MELON_HOME / MELON_SOCK), with a scripted FakeRuntime behind the agents module. Covers
 * the access matrix for every tool and level, approvals never over MCP, wait timeouts and `next`, launch depth and
 * rate limits, session-token revocation when the provider process exits, pairing, the in-process server Melon's
 * Claude threads get, and milestones as notifications.
 *
 * Run: /Volumes/ExternalSSD/tmp/cleanrun.sh node --import tsx test/agent-mcp.test.ts   (from core/)
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LoggingMessageNotificationSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { AsyncQueue } from "@melon/agent-adapters";
import type { McpAccess, PermissionDecision, ProviderEvent, Space } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext, type CoreContext } from "../src/ctx.js";
import { Router } from "../src/router.js";
import { tasksModule } from "../src/modules/tasks.js";
import { spacesModule } from "../src/modules/spaces.js";
import { agentsModule } from "../src/modules/agents.js";
import { mcpAgentsModule, type McpHub } from "../src/agents/mcp/server.js";
import { MCP_TOOL_ACCESS, MCP_ACCESS_LEVELS, mcpAccessRank } from "../src/capabilities.js";
import type { DispatchTurn, ProviderRuntime, SpawnSpec } from "../src/agents/runtimes.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { startSyncServer, type SyncServer } from "../src/sync/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const coreDir = join(here, "..");
const bin = join(coreDir, "bin", "melon-mcp.ts");

// ── a scripted provider ───────────────────────────────────────────────────────────────────────────────────────────

class FakeRuntime implements ProviderRuntime {
  readonly events = new AsyncQueue<ProviderEvent>();
  readonly provider: string;
  dispatched: DispatchTurn[] = [];
  responses: Array<{ id: string; d: PermissionDecision }> = [];
  private n = 0;
  private closed = false;
  private resolveDone!: () => void;
  private done = new Promise<void>((r) => (this.resolveDone = r));
  constructor(readonly spec: SpawnSpec) {
    this.provider = spec.thread.provider;
  }
  pid(): number | undefined {
    return undefined;
  }
  emit(e: ProviderEvent): void {
    this.events.push(e);
  }
  dispatch(t: DispatchTurn): void {
    this.dispatched.push(t);
    this.emit({ t: "turn.started", providerTurnId: `pt-${++this.n}` });
  }
  settle(text?: string): void {
    if (text) this.emit({ t: "item.open", key: `a${this.n}`, type: "assistant_message", payload: { text }, status: "completed", streaming: false });
    this.emit({ t: "turn.settled", outcome: "completed" });
  }
  async steer(_text: string, uuid: string): Promise<void> {
    this.emit({ t: "steer.delivered", promptUuid: uuid });
  }
  async interrupt(): Promise<void> {
    this.emit({ t: "turn.settled", outcome: "interrupted" });
  }
  async respond(id: string, d: PermissionDecision): Promise<void> {
    this.responses.push({ id, d });
    this.emit({ t: "request.resolved", requestId: id, by: "provider" });
  }
  async configure(): Promise<boolean> {
    return true;
  }
  async release(): Promise<void> {
    this.exit();
    await this.done;
  }
  forceClose(): void {
    this.exit();
  }
  exit(): void {
    if (this.closed) return;
    this.closed = true;
    this.events.push({ t: "exit" });
    this.events.close();
    this.resolveDone();
  }
  exited(): Promise<void> {
    return this.done;
  }
}

// ── the test Core ─────────────────────────────────────────────────────────────────────────────────────────────────

const root = mkdtempSync(join(tmpdir(), "mcpt-"));
const home = join(root, "home");
const sock = join(root, "c.sock");
let ctx: CoreContext;
let router: Router;
let server: SyncServer;
let hub: McpHub;
let space: Space;
const fakes = new Map<string, FakeRuntime>();
const clients: Client[] = [];

const until = async (cond: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> => {
  const t = Date.now();
  while (!(await cond())) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

before(async () => {
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, "proj"), { recursive: true });
  process.env.MELON_HOME = home;
  process.env.MELON_SOCK = sock;
  process.env.MELON_ENABLE_MOCK_AGENT = "1";
  const config = loadConfig();
  const store = new SpaceStore(config);
  await store.init();
  ctx = createContext(config, new EventBus(), store);
  router = new Router([
    spacesModule(ctx),
    tasksModule(ctx),
    agentsModule(ctx, {
      noMonitorLoop: true,
      runtimeFactory: (spec) => {
        const f = new FakeRuntime(spec);
        fakes.set(spec.thread.threadId, f);
        return f;
      },
    }),
    mcpAgentsModule(ctx),
  ]);
  hub = ctx.runtime.mcp!;
  hub.attach(router);
  server = await startSyncServer(ctx, router, 0);
  await router.init();
  await until(() => existsSync(join(home, "mcp", "endpoint.json")), 5000, "the endpoint file");
  space = await store.createSpace({ name: "Proj", folder: { path: join(root, "proj") } });
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await server.close();
  await router.dispose();
  ctx.getDb()?.close();
  assert.equal(existsSync(join(home, "mcp", "endpoint.json")), false, "the endpoint file goes with the Core");
  rmSync(root, { recursive: true, force: true });
});

/** A bridge process with this environment, and an MCP SDK client on it. */
async function bridgeClient(env: Record<string, string>, args: string[] = []): Promise<{ client: Client; stderr: () => string }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", bin, ...args],
    cwd: coreDir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? root, MELON_HOME: home, ...env },
    stderr: "pipe",
  });
  let err = "";
  transport.stderr?.on("data", (d: Buffer) => (err += d.toString()));
  const client = new Client({ name: "melon-test", version: "1.0.0" });
  await client.connect(transport);
  clients.push(client);
  return { client, stderr: () => err };
}

const tokens = new Map<McpAccess, string>();
const byLevel = new Map<McpAccess, Client>();

/** A tool call's structured answer (errors included). */
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ type: string; text?: string }> };
  return { isError: !!r.isError, data: r.structuredContent ?? {}, text: r.content?.map((x) => x.text ?? "").join("") ?? "" };
}
const errCode = (r: { data: Record<string, unknown> }): string | undefined => (r.data.error as { code?: string } | undefined)?.code;

// ── tests ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test("a client per access level connects through the bridge, finding the Core from the endpoint file", async () => {
  await Promise.all(
    MCP_ACCESS_LEVELS.map(async (level) => {
      const { token } = hub.auth.create({ label: `test ${level}`, kind: "external", access: level });
      tokens.set(level, token);
      // No MELON_SOCK: the bridge reads <home>/mcp/endpoint.json.
      const { client } = await bridgeClient({ MELON_MCP_TOKEN: token });
      byLevel.set(level, client);
    }),
  );
  const info = byLevel.get("read-only")!.getServerVersion();
  assert.equal(info?.name, "melon");
  const st = statSync(join(home, "mcp", "endpoint.json"));
  assert.equal(st.mode & 0o077, 0, "the endpoint file is user-only");
});

test("access matrix: every tool and action, at every level (listing and calling)", async () => {
  const W = mcpAccessRank("approval-required");
  // Minimal args per tool/action: valid enough to get past the gate, aimed at nothing real (a gate refusal is the
  // only `forbidden` these can produce).
  const cases: Array<{ tool: string; action?: string; args: Record<string, unknown> }> = [];
  for (const [tool, need] of Object.entries(MCP_TOOL_ACCESS)) {
    const base: Record<string, unknown> = tool === "melon_space_list" || tool === "melon_thread_list" || tool === "melon_events" ? {} : tool.startsWith("melon_session") || tool === "melon_today" || tool === "melon_task" || tool === "melon_thread_launch" ? { spaceId: "no-such-space" } : { threadId: "no-such-thread" };
    if (tool === "melon_thread_launch") Object.assign(base, { prompt: "hi", provider: "mock", permissionMode: "default" });
    if (tool === "melon_thread_send") base.text = "hi";
    if (tool === "melon_session_import") Object.assign(base, { provider: "claude", sessionId: "abc" });
    if (typeof need === "string") {
      if (tool === "melon_thread_handoff") for (const action of ["status", "release", "take_over"]) cases.push({ tool, action, args: { ...base, action } });
      else cases.push({ tool, args: base });
    } else {
      const actions = tool === "melon_task" ? ["list", "create", "update"] : tool === "melon_queue" ? ["list", "read", "edit", "cancel", "reorder", "promote_to_steer"] : ["list", "read", "respond"];
      for (const action of actions) cases.push({ tool, action, args: { ...base, action, turnId: "t", title: "x", id: "x", requestId: "r", text: "x", answers: {} } });
    }
  }
  for (const level of MCP_ACCESS_LEVELS) {
    const c = byLevel.get(level)!;
    const listed = new Set((await c.listTools()).tools.map((t) => t.name));
    for (const { tool, action, args } of cases) {
      const need = MCP_TOOL_ACCESS[tool]!;
      const needRank = mcpAccessRank(typeof need === "string" ? need : (need[action!] ?? need["*"]!));
      const allowed = mcpAccessRank(level) >= needRank;
      const r = await call(c, tool, args);
      const gated = r.isError && errCode(r) === "forbidden" && /needs .* access/.test(r.text);
      assert.equal(!gated, allowed, `${level} → ${tool}${action ? ` ${action}` : ""}: ${r.text.slice(0, 160)}`);
      const minRank = typeof need === "string" ? mcpAccessRank(need) : Math.min(...Object.values(need).map(mcpAccessRank));
      assert.equal(listed.has(tool), mcpAccessRank(level) >= minRank, `${level} lists ${tool}`);
    }
    // Everyone at approval-required and above sees every tool; read-only sees the read side only.
    assert.equal(listed.has("melon_thread_launch"), mcpAccessRank(level) >= W);
  }
});

let threadId = "";
let turnId = "";

test("launch → wait (timeout without next while it runs) → settle → read", async () => {
  const c = byLevel.get("full-access")!;
  const spaces = await call(c, "melon_space_list");
  assert.ok((spaces.data.spaces as Array<{ spaceId: string }>).some((s) => s.spaceId === space.id));
  const r = await call(c, "melon_thread_launch", { spaceId: space.id, prompt: "Fix the build", provider: "mock" });
  assert.equal(r.isError, false, r.text);
  threadId = r.data.threadId as string;
  turnId = r.data.turnId as string;
  assert.ok(threadId && turnId);
  assert.equal(r.data.permissionMode, "auto", "full access launches in auto by default, never bypassPermissions");
  await until(() => !!fakes.get(threadId)?.dispatched.length, 5000, "the first turn reaching the provider");
  const t0 = Date.now();
  const w = await call(c, "melon_thread_wait", { threadId, timeoutMs: 300 });
  assert.equal(w.data.timedOut, true);
  assert.ok(Date.now() - t0 >= 250);
  assert.equal(w.data.next, undefined, "a running turn: call again");
  assert.match(String(w.data.hint), /call melon_thread_wait again/);
});

test("wait returns when the turn settles, with the last assistant text; read shows the transcript", async () => {
  const c = byLevel.get("auto")!;
  const p = call(c, "melon_thread_wait", { threadId, timeoutMs: 20_000 });
  setTimeout(() => fakes.get(threadId)!.settle("All green now."), 200);
  const w = await p;
  assert.equal(w.data.timedOut, false);
  assert.equal(w.data.status, "completed");
  assert.equal(w.data.lastAssistantText, "All green now.");
  const read = await call(c, "melon_thread_read", { threadId });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /User: Fix the build/);
  assert.match(read.text, /Assistant: All green now\./);
  assert.ok(read.text.length <= 16_000);
});

test("approvals are never answered over MCP; a wait stuck on one says to end the turn (next); questions can be", async () => {
  const c = byLevel.get("full-access")!;
  const sent = await call(c, "melon_thread_send", { threadId, text: "Deploy it", commandId: "deploy-1" });
  assert.equal(sent.isError, false, sent.text);
  const again = await call(c, "melon_thread_send", { threadId, text: "Deploy it", commandId: "deploy-1" });
  assert.equal(again.data.duplicate, true, "a retried commandId returns the first result");
  const f = fakes.get(threadId)!;
  await until(() => f.dispatched.length === 2, 5000, "the second turn");
  f.emit({ t: "request", requestId: "ap1", kind: "approval", resumable: false, payload: { tool: "Bash", args: { command: "rm -rf build" } } });
  const w = await call(c, "melon_thread_wait", { threadId, until: "needs_input", timeoutMs: 5000 });
  const pending = w.data.pendingRequests as Array<{ requestId: string; kind: string; answerable: boolean }>;
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "approval");
  assert.equal(pending[0]!.answerable, false);
  const reqId = pending[0]!.requestId;
  const refused = await call(c, "melon_pending_request", { threadId, action: "respond", requestId: reqId, answers: {} });
  assert.equal(refused.isError, true);
  assert.equal(errCode(refused), "forbidden");
  assert.match(refused.text, /Approvals can never be answered over MCP/);
  assert.equal(f.responses.length, 0, "nothing reached the provider");
  // Waiting for it to settle times out with `next`: only the person can unblock it.
  const stuck = await call(c, "melon_thread_wait", { threadId, timeoutMs: 300 });
  assert.equal(stuck.data.timedOut, true);
  assert.match(String(stuck.data.next), /approve/);
  // The person approves it in Melon (a pane client): the turn goes on; then it asks a question, which MCP may answer.
  await router.dispatch("agents.respond", { commandId: "pane-ap1", threadId, requestId: reqId, decision: { decision: "allow" }, __client: "pane:app" } as never);
  await until(() => f.responses.length === 1, 5000, "the approval reaching the provider");
  f.emit({ t: "request", requestId: "q1", kind: "question", resumable: false, payload: { questions: [{ id: "env", question: "Which environment?", options: [{ label: "staging" }, { label: "prod" }] }] } });
  const listed = await call(byLevel.get("read-only")!, "melon_pending_request", { threadId, action: "list" });
  const q = (listed.data.pendingRequests as Array<{ requestId: string; kind: string; answerable: boolean }>).find((x) => x.kind === "question");
  assert.ok(q?.answerable);
  const ro = await call(byLevel.get("read-only")!, "melon_pending_request", { threadId, action: "respond", requestId: q!.requestId, answers: { env: "staging" } });
  assert.equal(errCode(ro), "forbidden", "read-only can list, not answer");
  const lower = await call(byLevel.get("approval-required")!, "melon_pending_request", { threadId, action: "respond", requestId: q!.requestId, answers: { env: "prod" } });
  assert.equal(errCode(lower), "forbidden", "nor can a client steer a session with wider permissions than its own");
  const ok = await call(c, "melon_pending_request", { threadId, action: "respond", requestId: q!.requestId, answers: { env: "staging" } });
  assert.equal(ok.isError, false, ok.text);
  await until(() => f.responses.length === 2, 5000, "the answer reaching the provider");
  assert.deepEqual(f.responses[1]!.d, { decision: "allow", answers: { env: ["staging"] } });
  f.settle("Deployed to staging.");
  const done = await call(c, "melon_thread_wait", { threadId, timeoutMs: 5000 });
  assert.equal(done.data.status, "completed");
});

test("queue and steer while a turn runs; interrupt", async () => {
  const c = byLevel.get("auto")!;
  const running = await call(c, "melon_thread_send", { threadId, text: "Run the tests" });
  const f = fakes.get(threadId)!;
  await until(() => f.dispatched.length === 3, 5000, "the third turn");
  const queued = await call(c, "melon_thread_send", { threadId, text: "Then update the changelog", mode: "queue" });
  assert.equal(queued.data.outcome, "queued", queued.text);
  const list = await call(byLevel.get("read-only")!, "melon_queue", { threadId, action: "list" });
  const q = list.data.queue as Array<{ turnId: string; text: string }>;
  assert.equal(q.length, 1);
  const edited = await call(c, "melon_queue", { threadId, action: "edit", turnId: q[0]!.turnId, text: "Then update CHANGES.md" });
  assert.equal(edited.isError, false, edited.text);
  const read = await call(c, "melon_queue", { threadId, action: "read", turnId: q[0]!.turnId });
  assert.equal((read.data.turn as { text: string }).text, "Then update CHANGES.md");
  const steer = await call(c, "melon_thread_send", { threadId, text: "Skip the slow suite", mode: "steer" });
  assert.equal(steer.data.outcome, "steered", steer.text);
  const cancel = await call(c, "melon_queue", { threadId, action: "cancel", turnId: q[0]!.turnId });
  assert.equal(cancel.isError, false, cancel.text);
  const stop = await call(c, "melon_thread_interrupt", { threadId });
  assert.equal(stop.isError, false, stop.text);
  const w = await call(c, "melon_thread_wait", { threadId, turnId: running.data.turnId, timeoutMs: 5000 });
  assert.equal(w.data.status, "interrupted");
});

test("a client can't drive or start a session with broader permissions than its own", async () => {
  const c = byLevel.get("approval-required")!;
  const send = await call(c, "melon_thread_send", { threadId, text: "hi" });
  assert.equal(errCode(send), "forbidden");
  assert.match(send.text, /broader/);
  const launch = await call(c, "melon_thread_launch", { spaceId: space.id, prompt: "x", provider: "mock", permissionMode: "auto" });
  assert.equal(errCode(launch), "forbidden");
  const edits = await call(byLevel.get("auto-accept-edits")!, "melon_thread_launch", { spaceId: space.id, prompt: "x", provider: "mock", permissionMode: "bypassPermissions" });
  assert.equal(errCode(edits), "forbidden");
  const fine = await call(c, "melon_thread_launch", { spaceId: space.id, prompt: "Look around", provider: "mock" });
  assert.equal(fine.isError, false, fine.text);
  assert.equal(fine.data.permissionMode, "default");
  const t = (await router.dispatch("agents.thread", { threadId: fine.data.threadId } as never)) as { origin: string };
  assert.equal(t.origin, "mcp");
});

test("Melon's own Claude thread: an in-process server bound to it (no token); launches nest at most 3 deep; it can't drive itself", async () => {
  const connect = async (id: string): Promise<Client> => {
    const s = hub.sdkServerFor(id);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await s.instance.connect(a);
    const c = new Client({ name: "claude-thread", version: "1" });
    await c.connect(b);
    clients.push(c);
    return c;
  };
  let parent = threadId; // a top-level session (depth 0), permission mode auto
  const chain: string[] = [];
  for (let depth = 1; depth <= 3; depth++) {
    const c = await connect(parent);
    const r = await call(c, "melon_thread_launch", { spaceId: space.id, prompt: `level ${depth}`, provider: "mock" });
    assert.equal(r.isError, false, `depth ${depth}: ${r.text}`);
    assert.equal(r.data.depth, depth);
    assert.equal(r.data.parentThreadId, parent);
    const t = (await router.dispatch("agents.thread", { threadId: r.data.threadId } as never)) as { parentThreadId?: string; origin: string };
    assert.equal(t.parentThreadId, parent, "launches record their parent");
    chain.push(r.data.threadId as string);
    parent = r.data.threadId as string;
  }
  const deepest = await connect(parent);
  const refused = await call(deepest, "melon_thread_launch", { spaceId: space.id, prompt: "level 4", provider: "mock" });
  assert.equal(errCode(refused), "forbidden");
  assert.match(refused.text, /at most 3 deep/);
  const self = await call(deepest, "melon_thread_send", { threadId: parent, text: "hello me" });
  assert.equal(errCode(self), "invalid_params");
  const selfWait = await call(deepest, "melon_thread_wait", { threadId: parent, timeoutMs: 100 });
  assert.equal(errCode(selfWait), "invalid_params");
  // Its access follows its permission mode, live: in plan mode it may only read.
  await router.dispatch("agents.configure", { commandId: "plan-1", threadId: parent, permissionMode: "plan", __client: "pane:app" } as never);
  const planned = await call(deepest, "melon_thread_send", { threadId, text: "x" });
  assert.equal(errCode(planned), "forbidden");
  assert.match(planned.text, /needs approval-required access; this client has read-only/);
  const reads = await call(deepest, "melon_thread_list", { limit: 3 });
  assert.equal(reads.isError, false);
});

test("a Space's day and its tasks: read by anyone allowed in, changed only with access; a session is linked to what it takes on", async () => {
  const ro = byLevel.get("read-only")!;
  const c = byLevel.get("approval-required")!;
  const made = await call(c, "melon_task", { action: "create", spaceId: space.id, title: "Send the report", due: "2020-01-31T16:00:00-05:00", url: "https://example.com/r" });
  assert.ok(!made.isError, made.text);
  const task = made.data.task as { id: string; due: string; overdue?: boolean };
  assert.equal(task.due, "2020-01-31T21:00:00.000Z");
  assert.equal(task.overdue, true);
  // A time without its offset would be somebody's guess.
  const vague = await call(c, "melon_task", { action: "create", spaceId: space.id, title: "x", due: "2027-01-31T16:00:00" });
  assert.equal(errCode(vague), "invalid_params");
  const day = await call(ro, "melon_today", { spaceId: space.id });
  assert.ok(!day.isError, day.text);
  assert.deepEqual((day.data.tasks as { title: string }[]).map((t) => t.title), ["Send the report"]);
  assert.ok(Array.isArray(day.data.waiting) && Array.isArray(day.data.recentNotes));
  assert.equal(errCode(await call(ro, "melon_task", { action: "update", spaceId: space.id, id: task.id, status: "done" })), "forbidden");
  assert.equal(errCode(await call(ro, "melon_today", {})), "invalid_params");

  // One of Melon's own sessions: its own Space without naming it.
  const s = hub.sdkServerFor(threadId);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await s.instance.connect(a);
  const own = new Client({ name: "claude-thread", version: "1" });
  await own.connect(b);
  clients.push(own);
  const took = await call(own, "melon_task", { action: "update", id: task.id, status: "doing", due: "" });
  assert.ok(!took.isError, took.text);
  const now = took.data.task as { threadId?: string; due?: string; status: string };
  assert.equal(now.threadId, threadId);
  assert.equal(now.due, undefined);
  assert.equal(now.status, "doing");
});

test("at most 10 launches a minute per client", async () => {
  const { token } = hub.auth.create({ label: "burst", kind: "external", access: "auto" });
  const { client } = await bridgeClient({ MELON_MCP_TOKEN: token, MELON_SOCK: sock });
  for (let i = 0; i < 10; i++) {
    const r = await call(client, "melon_thread_launch", { spaceId: space.id, prompt: `job ${i}`, provider: "mock" });
    assert.equal(r.isError, false, `launch ${i}: ${r.text}`);
  }
  const eleventh = await call(client, "melon_thread_launch", { spaceId: space.id, prompt: "job 10", provider: "mock" });
  assert.equal(errCode(eleventh), "rate_limited");
  // Another client has its own budget.
  const other = await call(byLevel.get("auto")!, "melon_thread_launch", { spaceId: space.id, prompt: "other", provider: "mock" });
  assert.equal(other.isError, false, other.text);
});

test("a Melon session's token (Codex-style stdio bridge) works while its process runs and is revoked when it exits", async () => {
  const r = await call(byLevel.get("full-access")!, "melon_thread_launch", { spaceId: space.id, prompt: "codex-ish", provider: "mock" });
  const id = r.data.threadId as string;
  await until(() => !!fakes.get(id), 5000, "the runtime");
  const first = fakes.get(id)!;
  assert.equal(first.spec.mcp, undefined, "a session has no Melon MCP unless the person turns it on");
  assert.deepEqual(await router.dispatch("agents.getMelonMcp" as never, { runId: id } as never), { enabled: false });
  first.settle("ok");
  await until(async () => !(await call(byLevel.get("full-access")!, "melon_thread_read", { threadId: id })).text.includes('"running"'), 5000, "the turn to settle");
  await new Promise((r) => setTimeout(r, 200));
  await router.dispatch("agents.setMelonMcp" as never, { runId: id, enabled: true } as never);
  assert.deepEqual(await router.dispatch("agents.getMelonMcp" as never, { runId: id } as never), { enabled: true });
  await until(() => !hub.auth.list().some((x) => x.kind === "session" && x.threadId === id), 5000, "no session yet");
  fakes.delete(id);
  const again = await call(byLevel.get("full-access")!, "melon_thread_send", { threadId: id, text: "again" });
  assert.equal(again.isError, false, again.text);
  await until(() => !!fakes.get(id), 5000, "the restarted runtime");
  const f = fakes.get(id)!;
  const stdio = f.spec.mcp?.stdio;
  assert.ok(stdio, "once turned on, the provider process got the bridge and a token file");
  assert.equal(stdio!.env.MELON_MCP_TOKEN, undefined, "the secret itself isn't in the provider's config");
  const tokenFile = stdio!.env.MELON_MCP_TOKEN_FILE!;
  assert.ok(existsSync(tokenFile));
  assert.equal(statSync(tokenFile).mode & 0o077, 0, "the token file is user-only");
  const transport = new StdioClientTransport({ command: stdio!.command, args: stdio!.args, cwd: coreDir, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? root, ...stdio!.env }, stderr: "pipe" });
  const c = new Client({ name: "codex", version: "1" });
  await c.connect(transport);
  clients.push(c);
  const ok = await call(c, "melon_thread_list", { limit: 2 });
  assert.equal(ok.isError, false, ok.text);
  const selfSend = await call(c, "melon_thread_send", { threadId: id, text: "me" });
  assert.equal(errCode(selfSend), "invalid_params", "a session can't drive itself");
  const session = hub.auth.list().find((x) => x.kind === "session" && x.threadId === id);
  assert.ok(session);
  f.exit();
  await until(() => !hub.auth.list().some((x) => x.clientId === session!.clientId), 5000, "the revocation");
  assert.equal(existsSync(tokenFile), false, "the token file is gone");
  await assert.rejects(() => c.callTool({ name: "melon_thread_list", arguments: {} }), /revoked|session ended/);
});

test("pairing: an unpaired bridge initializes and lists tools; calls wait for Melon; allowing it writes the token and the bridge picks it up", async () => {
  const pairings: unknown[] = [];
  const off = ctx.bus.subscribe((e, p) => {
    if (e === "agentMcp.pairing") pairings.push(p);
  });
  const { client } = await bridgeClient({ MELON_SOCK: sock }, ["--client", "test-cli"]);
  const changed = new Promise<void>((resolve) => client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
  const all = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(all.includes("melon_thread_launch"), "an unpaired client sees every tool");
  const early = await call(client, "melon_thread_list");
  assert.equal(errCode(early), "unauthenticated");
  assert.match(early.text, /allow it in the card Melon shows/i);
  await until(() => hub.auth.pendingPairings().length === 1, 5000, "the pairing request");
  const p = hub.auth.pendingPairings()[0]!;
  assert.match(p.label, /^melon-test|test-cli/i);
  assert.equal(pairings.length, 1, "the shell was told (agentMcp.pairing)");
  await router.dispatch("agentMcp.answerPairing", { pairingId: p.pairingId, approve: true, access: "read-only" } as never);
  const file = join(home, "mcp", "test-cli.token");
  assert.ok(existsSync(file));
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.ok(readFileSync(file, "utf8").startsWith("mlnmcp_"));
  await changed;
  const now = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!now.includes("melon_thread_launch") && now.includes("melon_thread_read"), "read-only now");
  const works = await call(client, "melon_thread_list", { limit: 1 });
  assert.equal(works.isError, false, works.text);
  // A second run of the same client reads the file (no new pairing).
  const { client: second } = await bridgeClient({ MELON_SOCK: sock }, ["--client", "test-cli"]);
  assert.equal((await call(second, "melon_space_list")).isError, false);
  assert.equal(hub.auth.pendingPairings().length, 0);
  // Revoked in Settings: the next call fails.
  const listed = (await router.dispatch("agentMcp.clients", {} as never)) as Array<{ clientId: string; label: string }>;
  const mine = listed.find((x) => x.label === p.label)!;
  await router.dispatch("agentMcp.revoke", { clientId: mine.clientId } as never);
  await assert.rejects(() => second.callTool({ name: "melon_space_list", arguments: {} }), /revoked/);
  off();
});

test("milestones: melon_events long-polls after a cursor; a client that set a log level gets notifications/message", async () => {
  const c = byLevel.get("auto")!;
  const notes: Array<Record<string, unknown>> = [];
  c.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
    notes.push(n.params.data as Record<string, unknown>);
  });
  await c.setLoggingLevel("info");
  const start = await call(c, "melon_events", {});
  const cursor = start.data.cursor as number;
  const empty = await call(c, "melon_events", { after: cursor, timeoutMs: 200 });
  assert.equal(empty.data.timedOut, true);
  await new Promise((r) => setTimeout(r, 300)); // the bridge's event loop takes its cursor
  const poll = call(c, "melon_events", { after: cursor, threadId, types: ["thread.turn_settled"], timeoutMs: 10_000 });
  await call(c, "melon_thread_send", { threadId, text: "One more" });
  const f = fakes.get(threadId)!;
  await until(() => f.dispatched.length >= 4, 5000, "the fourth turn");
  f.settle("Done.");
  const got = await poll;
  const evs = got.data.events as Array<{ type: string; threadId: string; status: string }>;
  assert.equal(evs[0]?.type, "thread.turn_settled");
  assert.equal(evs[0]?.threadId, threadId);
  assert.equal(evs[0]?.status, "completed");
  await until(() => notes.some((n) => n.type === "thread.turn_settled" && n.threadId === threadId), 10_000, "the notification");
});

test("agentMcp.* is for the shell only: no web tool can mint or list MCP tokens", async () => {
  const { isAllowed } = await import("../src/capabilities.js");
  for (const tool of ["agents", "activity", "terminal", "editor"]) assert.equal(isAllowed(tool, "agentMcp.addClient"), false, tool);
  assert.equal(isAllowed(null, "agentMcp.addClient"), true);
});
