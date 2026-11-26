/**
 * Import, index and reconciliation of native sessions (docs/AGENT-SESSIONS.md §9, WP4): the full-history import (the
 * newest part first, then the rest, in file order), the fence rule (an external turn after a Melon turn shows up
 * exactly once; Melon's own turn is never read back), reconciliation before a resume, `/rewind` branches, rewrites and
 * inode swaps, a truncated last line, a Codex rollout that gets compressed, Follow live, startup recovery, the
 * plain-SSH byte-range mirror and the index's availability. Fixture HOMEs only; a scripted FakeRuntime.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as zlib from "node:zlib";
import { AsyncQueue } from "@melon/agent-adapters";
import type { PermissionDecision, ProviderEvent } from "@melon/types";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { AgentService } from "../src/agents/service.js";
import type { DispatchTurn, ProviderRuntime, SpawnSpec } from "../src/agents/runtimes.js";
import type { Exec } from "../src/agents/monitor/proc.js";
import { sessionAvailability } from "../src/agents/native/sessions.js";
import { syncRemoteNative } from "../src/modules/nativeRemote.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { ClaudeLog, CodexLog, uid, writeSubagent } from "../../packages/agent-adapters/test/native-fixtures.js";

/** A provider that, like Claude Code, writes its own turn into the native file while it runs. */
class WritingRuntime implements ProviderRuntime {
  readonly events = new AsyncQueue<ProviderEvent>();
  readonly provider: string;
  dispatched: DispatchTurn[] = [];
  private done!: () => void;
  private exitedP = new Promise<void>((r) => (this.done = r));
  private closed = false;
  constructor(
    readonly spec: SpawnSpec,
    private log: ClaudeLog | null,
    private path: string | null,
  ) {
    this.provider = spec.thread.provider;
  }
  pid(): number | undefined {
    return undefined;
  }
  dispatch(t: DispatchTurn): void {
    this.dispatched.push(t);
    this.events.push({ t: "turn.started", providerTurnId: `pt-${this.dispatched.length}` });
    let answer: string | undefined;
    if (this.log && this.path) {
      const from = this.log.lines.length;
      this.log.user(t.text, {});
      // The prompt's record carries the uuid Melon set (as the SDK does).
      const rec = JSON.parse(this.log.lines[this.log.lines.length - 1]!) as Record<string, unknown>;
      rec.uuid = t.promptUuid;
      this.log.lines[this.log.lines.length - 1] = JSON.stringify(rec);
      this.log.last = t.promptUuid;
      answer = this.log.text(`Melon answer to ${t.text}`);
      this.log.turnDuration();
      this.log.appendSince(this.path, from);
    }
    // "EARLY:": the turn ends at once (an earlier result taken for its end) though the answer is in the file.
    if (!t.text.startsWith("EARLY:"))
      this.events.push({ t: "item.open", key: "a1", type: "assistant_message", payload: { text: `Melon answer to ${t.text}` }, status: "completed", streaming: false, ...(answer ? { nativeId: answer } : {}) });
    this.events.push({ t: "turn.settled", outcome: "completed" });
  }
  async steer(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async respond(_id: string, _d: PermissionDecision): Promise<void> {}
  async configure(): Promise<boolean> {
    return true;
  }
  async release(): Promise<void> {
    this.exit();
    await this.exitedP;
  }
  forceClose(): void {
    this.exit();
  }
  exit(): void {
    if (this.closed) return;
    this.closed = true;
    this.events.push({ t: "exit" });
    this.events.close();
    this.done();
  }
  exited(): Promise<void> {
    return this.exitedP;
  }
}

const noProcs: Exec = async () => ({ code: 1, stdout: "" });

interface H {
  svc: AgentService;
  home: string;
  fake: string;
  repo: string;
  claudeDir: string;
  codexDir: string;
  stop(): Promise<void>;
}

async function harness(o: { log?: ClaudeLog; path?: string; ssh?: string } = {}): Promise<H> {
  const home = await mkdtemp(join(tmpdir(), "melon-wp4-"));
  const fake = await mkdtemp(join(tmpdir(), "melon-wp4home-"));
  const repo = await mkdtemp(join(tmpdir(), "melon-wp4repo-"));
  const claudeDir = join(fake, ".claude");
  const codexDir = join(fake, ".codex");
  mkdirSync(join(claudeDir, "sessions"), { recursive: true }); // a CLI with a sessions folder: no file-activity heuristic
  mkdirSync(join(codexDir, "sessions"), { recursive: true });
  process.env.MELON_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.CODEX_HOME = codexDir;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const ctx = createContext(config, bus, new SpaceStore(config));
  const svc = new AgentService(ctx, {
    factory: async (spec) => new WritingRuntime(spec, o.log ?? null, o.path ?? null),
    noMonitorLoop: true,
    interruptTimeoutMs: 2000,
    monitorExec: noProcs,
    monitorEnv: { HOME: fake, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir },
    monitorCorePid: 1,
    ...(o.ssh ? { isRemote: () => true, sshHostOf: () => o.ssh, nativeRemote: { sync: (threadId, host, t, nativeId) => syncRemoteNative(home, host, { threadId, provider: t.provider, nativeId, cwd: t.cwd }) } } : {}),
  });
  svc.init();
  return {
    svc,
    home,
    fake,
    repo,
    claudeDir,
    codexDir,
    async stop() {
      await svc.dispose();
      ctx.getDb()?.close();
    },
  };
}

const until = async (cond: () => boolean, ms = 8000, what = "condition"): Promise<void> => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

function importThread(h: H, provider: "claude" | "codex", nativeId: string, path: string, cwd: string, origin: "import" | "melon" = "import"): string {
  const id = randomUUID();
  h.svc.run({
    type: "thread.create",
    commandId: `c-${id}`,
    thread: { threadId: id, spaceId: "space-1", provider, title: "Untitled session", cwd, permissionMode: "auto", origin, nativeRef: { nativeId, strength: "strong", path } },
  });
  return id;
}
const turns = (h: H, id: string) => h.svc.store.turnsWhere(id).filter((t) => t.status !== "queued");
/** Items in timeline order (turn ordinal, then item ordinal). */
const items = (h: H, id: string) => {
  const ts = turns(h, id);
  const ord = new Map(ts.map((t) => [t.turnId, t.ordinal]));
  return h.svc.store.itemsOfTurns(id, ts.map((t) => t.turnId)).sort((a, b) => ord.get(a.turnId)! - ord.get(b.turnId)! || a.ordinal - b.ordinal);
};
const visible = (h: H, id: string) => items(h, id).filter((i) => !i.payload.superseded);

// ── import ────────────────────────────────────────────────────────────────────────────────────────────────────────

test("import: the whole history streams in (newest part first), turns in file order, tool calls, big outputs as refs, subagents; nothing twice", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    const N = 160;
    const big = "y".repeat(70 * 1024); // over 64 KB: stored beside the thread
    for (let i = 0; i < N; i++) {
      log.user(`prompt ${i}`);
      const t = log.tool("Bash", { command: `cat file${i}` });
      log.result(t, i === 5 ? big : `output ${i} ${"z".repeat(30_000)}`);
      log.text(`answer ${i}`);
      log.turnDuration();
    }
    const task = log.tool("Agent", { subagent_type: "Explore", description: "Scan", prompt: "Scan" });
    log.result(task, "Scanned.", { extra: { agentId: "ag1" } });
    log.text("final", "end_turn");
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    writeSubagent(path, "ag1", task, log.sessionId, h.repo, (s) => {
      s.user("Scan");
      const g = s.tool("Glob", { pattern: "*" });
      s.result(g, "a\nb");
      s.text("Two.", "end_turn");
    });
    assert.ok(statSync(path).size > 4 * 1024 * 1024, "big enough for the two-pass import");
    const id = importThread(h, "claude", log.sessionId, path, h.repo);
    const job = h.svc.native.importThread(id)!;
    await job.recent;
    // The newest page is there before the history is.
    const early = turns(h, id);
    assert.ok(early.some((t) => t.text === `prompt ${N - 1}`), "newest turn first");
    assert.ok(early.length < N, "history not in yet");
    await job.done;
    await h.svc.native.idle(id);
    const all = turns(h, id);
    assert.equal(all.length, N, "one turn per prompt (the Agent call is in the last turn)");
    assert.deepEqual(all.map((t) => t.ordinal), all.map((_, i) => i + 1), "ordinals renumbered, contiguous");
    assert.deepEqual(all.map((t) => t.text), Array.from({ length: N }, (_, i) => `prompt ${i}`), "file order");
    assert.ok(all.every((t) => t.origin === "import" && t.status === "completed"));
    const its = items(h, id);
    const bash5 = its.find((i) => i.type === "command_execution" && i.payload.command === "cat file5")!;
    assert.equal(bash5.status, "completed");
    assert.ok(bash5.payload.outputRef && bash5.payload.outputBytes === big.length);
    assert.ok(existsSync(join(h.home, "agent-media", id.replace(/[^\w-]/g, "_"), bash5.payload.outputRef!)));
    const agent = its.find((i) => i.type === "subagent")!;
    const kids = its.filter((i) => i.parentItemId === agent.itemId);
    assert.deepEqual(kids.map((k) => k.type), ["file_search", "assistant_message"]);
    const t = h.svc.store.getThread(id)!;
    assert.equal(t.importProgress, undefined, "progress cleared");
    assert.equal(t.counts.turns, N);
    const cursor = h.svc.store.getCursor(id)!;
    assert.equal(cursor.offset, statSync(path).size);
    assert.equal(h.svc.store.getRef(id)!.headRef, log.last);
    // Reading again changes nothing.
    const before = h.svc.store.eventCount(id);
    const r = await h.svc.native.reconcile(id, "open");
    assert.equal(r.status, "unchanged");
    assert.equal(h.svc.store.eventCount(id), before);
  } finally {
    await h.stop();
  }
});

// ── the fence rule ────────────────────────────────────────────────────────────────────────────────────────────────

test("fence: an external turn added after a Melon turn shows up exactly once; Melon's own turn is never read back; a resume reconciles first, in order", async () => {
  const log = new ClaudeLog(uid(), "");
  const h0 = await harness();
  await h0.stop();
  const repo = h0.repo;
  (log as { cwd: string }).cwd = repo;
  const path = log.pathIn(join(h0.fake, ".claude"));
  log.turn("an earlier prompt in the terminal", "earlier answer");
  log.write(path);
  // The harness again, with the provider writing into this file.
  const h = await harness({ log, path });
  try {
    const id = importThread(h, "claude", log.sessionId, path, repo);
    await h.svc.native.importThread(id)!.done;
    assert.equal(turns(h, id).length, 1);
    // A Melon turn: Claude writes its records into the file; at settle the cursor moves to EOF.
    h.svc.run({ type: "turn.dispatch", commandId: "d1", threadId: id, text: "hello from Melon", mode: "start" });
    await until(() => turns(h, id).some((t) => t.text === "hello from Melon" && t.status === "completed"), 8000, "melon turn");
    await until(() => h.svc.store.getCursor(id)?.fenceAt === statSync(path).size, 8000, "fence");
    // Melon's process closes (idle TTL / release); the user carries on in the terminal.
    await h.svc.registry.release(id);
    await until(() => !h.svc.registry.has(id), 4000, "released");
    const from = log.lines.length;
    log.turn("typed in the terminal", "terminal answer");
    log.appendSince(path, from);
    const r = await h.svc.native.reconcile(id, "open");
    assert.equal(r.turns, 1);
    const all = turns(h, id);
    assert.deepEqual(all.map((t) => [t.text, t.origin]), [
      ["an earlier prompt in the terminal", "import"],
      ["hello from Melon", "user"],
      ["typed in the terminal", "external"],
    ]);
    const ext = all[2]!;
    assert.equal(ext.status, "completed");
    const extItems = items(h, id).filter((i) => i.turnId === ext.turnId);
    assert.ok(extItems.some((i) => i.type === "divider" && /added in Claude Code/.test(i.payload.text ?? "")), "divider");
    assert.ok(extItems.some((i) => i.type === "assistant_message" && i.payload.text === "terminal answer"));
    // Melon's turn has exactly its own live items (nothing read back from the file).
    const melonItems = items(h, id).filter((i) => i.turnId === all[1]!.turnId);
    assert.equal(melonItems.filter((i) => i.type === "assistant_message").length, 1);
    // Exactly once: again (and again) adds nothing.
    assert.equal((await h.svc.native.reconcile(id, "open")).turns, 0);
    assert.equal((await h.svc.native.reconcile(id, "follow")).turns, 0);
    assert.equal(turns(h, id).length, 3);
    // More was typed in the terminal; now the user sends from Melon: the resume reads it first, and it comes first.
    const from2 = log.lines.length;
    log.turn("one more in the terminal", "ok");
    log.appendSince(path, from2);
    h.svc.run({ type: "turn.dispatch", commandId: "d2", threadId: id, text: "back in Melon", mode: "start" });
    await until(() => turns(h, id).some((t) => t.text === "back in Melon" && t.status === "completed"), 8000, "second melon turn");
    const texts = turns(h, id).map((t) => t.text);
    assert.deepEqual(texts.slice(-2), ["one more in the terminal", "back in Melon"]);
    assert.equal(texts.filter((x) => x === "one more in the terminal").length, 1);
  } finally {
    await h.stop();
  }
});

test("a Melon turn that ended at an earlier result gets its answer from the file", async () => {
  const log = new ClaudeLog(uid(), "");
  const h0 = await harness();
  await h0.stop();
  const repo = h0.repo;
  (log as { cwd: string }).cwd = repo;
  const path = log.pathIn(join(h0.fake, ".claude"));
  log.turn("an earlier prompt in the terminal", "earlier answer");
  log.write(path);
  const h = await harness({ log, path });
  try {
    const id = importThread(h, "claude", log.sessionId, path, repo);
    await h.svc.native.importThread(id)!.done;
    h.svc.run({ type: "turn.dispatch", commandId: "d1", threadId: id, text: "EARLY: You may resume now", mode: "start" });
    await until(() => turns(h, id).some((t) => t.text === "EARLY: You may resume now" && t.status === "completed"), 8000, "melon turn");
    const melon = turns(h, id).find((t) => t.text === "EARLY: You may resume now")!;
    assert.ok(items(h, id).filter((i) => i.turnId === melon.turnId).every((i) => i.type === "user_message"), "ended with only its prompt");
    await h.svc.registry.release(id);
    await until(() => !h.svc.registry.has(id), 4000, "released");
    await h.svc.native.reconcile(id, "open");
    const mine = items(h, id).filter((i) => i.turnId === melon.turnId);
    assert.ok(mine.some((i) => i.type === "assistant_message" && i.payload.text === "Melon answer to EARLY: You may resume now"), JSON.stringify(mine.map((i) => i.type)));
    assert.equal(mine.filter((i) => i.type === "user_message").length, 1, "its prompt once");
    assert.equal(turns(h, id).length, 2, "no extra turn");
    // Once: again adds nothing.
    await h.svc.native.reconcile(id, "open");
    assert.equal(items(h, id).filter((i) => i.turnId === melon.turnId).length, mine.length);
  } finally {
    await h.stop();
  }
});

test("threads from before cursors: a Melon thread, or one picked up with the old capped history, is fenced — never read back as duplicates", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    log.turn("old prompt", "old answer");
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    const id = randomUUID();
    h.svc.run({
      type: "thread.create",
      commandId: `c-${id}`,
      thread: {
        threadId: id,
        spaceId: "space-1",
        provider: "claude",
        title: "old import",
        cwd: h.repo,
        permissionMode: "auto",
        origin: "import",
        nativeRef: { nativeId: log.sessionId, strength: "strong", path },
        history: [
          { role: "user", text: "old prompt" },
          { role: "assistant", text: "old answer" },
        ],
      },
    });
    const r = await h.svc.native.reconcile(id, "open");
    assert.equal(r.status, "new");
    assert.equal(turns(h, id).length, 1, "no second copy of the history");
    assert.equal(h.svc.store.getCursor(id)?.offset, statSync(path).size);
    // From here on it is tailed like any other.
    const from = log.lines.length;
    log.turn("newer", "n");
    log.appendSince(path, from);
    await h.svc.native.reconcile(id, "open");
    assert.deepEqual(turns(h, id).map((t) => t.text), ["old prompt", "newer"]);
  } finally {
    await h.stop();
  }
});

// ── branches, rewrites, truncation ────────────────────────────────────────────────────────────────────────────────

test("rewind: /rewind in the CLI after the import — later items become an earlier attempt, the new branch shows", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    const t1 = log.turn("first", "one");
    log.turn("second", "two");
    log.turn("third", "three");
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    const id = importThread(h, "claude", log.sessionId, path, h.repo);
    await h.svc.native.importThread(id)!.done;
    const from = log.lines.length;
    log.user("second, again", { parent: t1.answer });
    log.text("two, again");
    log.turnDuration();
    log.appendSince(path, from);
    await h.svc.native.reconcile(id, "open");
    const vis = visible(h, id).filter((i) => i.type === "user_message" || i.type === "assistant_message").map((i) => i.payload.text);
    assert.deepEqual(vis, ["first", "one", "second, again", "two, again"]);
    const sup = items(h, id).filter((i) => i.payload.superseded).map((i) => i.payload.text).filter(Boolean);
    assert.ok(sup.includes("second") && sup.includes("three"));
    assert.equal(h.svc.store.getRef(id)!.headRef, log.last);
  } finally {
    await h.stop();
  }
});

test("rewrite: other bytes under the file (or a shrunk file) → read again with dedupe, lost items superseded; same bytes under a new inode → only the new turn", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    log.turn("alpha", "A");
    log.turn("beta", "B");
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    const id = importThread(h, "claude", log.sessionId, path, h.repo);
    await h.svc.native.importThread(id)!.done;
    // An atomic replace with the same bytes plus a turn: an inode swap, read as an append.
    const tmpCopy = path + ".tmp";
    copyFileSync(path, tmpCopy);
    const from = log.lines.length;
    log.turn("gamma", "C");
    appendFileSync(tmpCopy, log.lines.slice(from).join("\n") + "\n");
    renameSync(tmpCopy, path);
    const r1 = await h.svc.native.reconcile(id, "open");
    assert.equal(r1.status, "append");
    assert.deepEqual(turns(h, id).map((t) => t.text), ["alpha", "beta", "gamma"]);
    // Now rewritten: "beta" is gone (a compaction tool, a manual edit).
    const kept = log.lines.filter((l) => !l.includes('"beta"') && !l.includes('"B"') && !l.includes("Thinking about beta"));
    writeFileSync(path, kept.join("\n") + "\n");
    const r2 = await h.svc.native.reconcile(id, "open");
    assert.equal(r2.status, "rewrite");
    assert.deepEqual(turns(h, id).map((t) => t.text), ["alpha", "beta", "gamma"], "nothing deleted, nothing duplicated");
    const vis = visible(h, id).filter((i) => i.type === "assistant_message").map((i) => i.payload.text);
    assert.deepEqual(vis, ["A", "C"]);
  } finally {
    await h.stop();
  }
});

test("truncated last line: a half-written record waits; completed, it shows once", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    log.turn("one", "1");
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    const id = importThread(h, "claude", log.sessionId, path, h.repo);
    await h.svc.native.importThread(id)!.done;
    const from = log.lines.length;
    log.turn("two", "2");
    const tail = log.lines.slice(from).join("\n") + "\n";
    const cut = tail.indexOf('"two"') + 3;
    appendFileSync(path, tail.slice(0, cut));
    await h.svc.native.reconcile(id, "follow");
    assert.equal(turns(h, id).length, 1, "the torn record is not read");
    appendFileSync(path, tail.slice(cut));
    await h.svc.native.reconcile(id, "follow");
    assert.deepEqual(turns(h, id).map((t) => t.text), ["one", "two"]);
    assert.equal(items(h, id).filter((i) => i.payload.text === "2").length, 1);
  } finally {
    await h.stop();
  }
});

// ── Codex: zstd ───────────────────────────────────────────────────────────────────────────────────────────────────

test("codex: an imported rollout that gets compressed (renamed .jsonl.zst) carries on without duplicates; a compressed import works", async () => {
  const h = await harness();
  try {
    const log = new CodexLog(uid(), h.repo, true);
    log.turn("t1", "List files", "Two files.");
    const path = log.pathIn(h.codexDir);
    log.write(path);
    const id = importThread(h, "codex", log.threadId, path, h.repo);
    await h.svc.native.importThread(id)!.done;
    assert.equal(turns(h, id).length, 1);
    const from = log.lines.length;
    log.turn("t2", "And now?", "Done.");
    log.appendSince(path, from);
    // Codex compresses it (the plain file disappears).
    writeFileSync(path + ".zst", (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(readFileSync(path)));
    unlinkSync(path);
    await h.svc.native.reconcile(id, "open");
    assert.deepEqual(turns(h, id).map((t) => [t.text, t.origin]), [
      ["List files", "import"],
      ["And now?", "external"],
    ]);
    assert.equal(items(h, id).filter((i) => i.type === "command_execution").length, 2);
    // A rollout that is already compressed imports in one pass.
    const log2 = new CodexLog(uid(), h.repo, false);
    log2.turn("u1", "old one", "old answer");
    const p2 = log2.pathIn(h.codexDir, "2026/05/01") + ".zst";
    mkdirSync(join(p2, ".."), { recursive: true });
    writeFileSync(p2, (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(log2.body())));
    const id2 = importThread(h, "codex", log2.threadId, p2, h.repo);
    await h.svc.native.importThread(id2)!.done;
    assert.deepEqual(turns(h, id2).map((t) => t.text), ["old one"]);
  } finally {
    await h.stop();
  }
});

// ── Follow live, recovery ─────────────────────────────────────────────────────────────────────────────────────────

test("follow live: records show up as the other program writes them (running → completed), and stop when unfollowed", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    log.turn("start", "ok");
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    const id = importThread(h, "claude", log.sessionId, path, h.repo);
    await h.svc.native.importThread(id)!.done;
    h.svc.native.follow(id, "tab-1");
    let from = log.lines.length;
    log.user("live prompt");
    log.thinking("hmm");
    log.appendSince(path, from);
    await until(() => turns(h, id).some((t) => t.text === "live prompt"), 5000, "live turn");
    assert.equal(turns(h, id).find((t) => t.text === "live prompt")!.status, "running");
    from = log.lines.length;
    log.text("live answer");
    log.turnDuration();
    log.appendSince(path, from);
    await until(() => turns(h, id).find((t) => t.text === "live prompt")?.status === "completed", 5000, "settled");
    h.svc.native.unfollow(id, "tab-1");
    assert.equal(h.svc.native.following(id), false);
    from = log.lines.length;
    log.turn("not followed", "x");
    log.appendSince(path, from);
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(!turns(h, id).some((t) => t.text === "not followed"));
  } finally {
    await h.stop();
  }
});

test("recovery: a turn another program is still running when Melon restarts is not marked interrupted by the restart", async () => {
  const h = await harness();
  try {
    const log = new ClaudeLog(uid(), h.repo);
    log.user("long job");
    log.tool("Bash", { command: "sleep 100" });
    const path = log.pathIn(h.claudeDir);
    log.write(path);
    const id = importThread(h, "claude", log.sessionId, path, h.repo);
    await h.svc.native.importThread(id)!.done;
    const t = turns(h, id)[0]!;
    assert.equal(t.status, "running", "fresh file, no end yet: still running");
    h.svc.run({ type: "thread.recover", commandId: "", threadId: id });
    assert.equal(h.svc.store.getTurn(t.turnId)!.status, "running");
    assert.ok(!items(h, id).some((i) => i.type === "divider"));
  } finally {
    await h.stop();
  }
});

// ── plain SSH ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("plain SSH: the host's file is mirrored by byte range (only new bytes travel) and reconciled like a local one", async () => {
  const hostHome = await mkdtemp(join(tmpdir(), "melon-wp4host-"));
  const bin = await mkdtemp(join(tmpdir(), "melon-wp4bin-"));
  const traffic = join(bin, "traffic.log");
  // A fake ssh: runs the command locally with the host's HOME, and logs how many bytes it sent back.
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh\nfor a; do last="$a"; done\nout=$(mktemp)\nHOME=${hostHome} CLAUDE_CONFIG_DIR= sh -c "$last" > "$out"\nwc -c < "$out" >> ${traffic}\ncat "$out"\nrm -f "$out"\n`,
  );
  chmodSync(join(bin, "ssh"), 0o755);
  process.env.MELON_SSH_BIN = join(bin, "ssh");
  const cwd = "/srv/app";
  const log = new ClaudeLog(uid(), cwd);
  log.turn("remote one", "r1");
  const remotePath = log.pathIn(join(hostHome, ".claude"));
  log.write(remotePath);
  // The provider runs on the host and writes its turns there.
  const h = await harness({ ssh: "devbox", log, path: remotePath });
  try {
    const id = importThread(h, "claude", log.sessionId, "", cwd);
    // No local path: the reconciler mirrors it from the host.
    const job = h.svc.native.importThread(id)!;
    await job.done;
    assert.deepEqual(turns(h, id).map((t) => t.text), ["remote one"]);
    // A Melon turn on the host: at settle the mirror catches up and the cursor fences at its end.
    h.svc.run({ type: "turn.dispatch", commandId: "s1", threadId: id, text: "from Melon over ssh", mode: "start" });
    await until(() => turns(h, id).some((t) => t.text === "from Melon over ssh" && t.status === "completed"), 8000, "melon turn");
    await until(() => h.svc.store.getCursor(id)?.offset === statSync(remotePath).size, 8000, "remote fence");
    await h.svc.registry.release(id);
    const size1 = statSync(remotePath).size;
    const from = log.lines.length;
    log.turn("remote two", "r2");
    log.appendSince(remotePath, from);
    writeFileSync(traffic, "");
    await h.svc.native.reconcile(id, "follow");
    assert.deepEqual(turns(h, id).map((t) => t.text), ["remote one", "from Melon over ssh", "remote two"], "Melon's own turn is not read back");
    const sent = readFileSync(traffic, "utf8").trim().split("\n").map(Number);
    const grown = statSync(remotePath).size - size1;
    assert.ok(sent.reduce((a, b) => a + b, 0) < grown + 4096 + 512, `only the new bytes travel (${sent} vs ${grown})`);
    const mirror = readdirSync(join(h.home, "native-mirror", "threads"));
    assert.equal(mirror.length, 1);
    assert.equal(readFileSync(join(h.home, "native-mirror", "threads", mirror[0]!), "utf8"), readFileSync(remotePath, "utf8"));
  } finally {
    delete process.env.MELON_SSH_BIN;
    await h.stop();
  }
});

// ── the index's availability ──────────────────────────────────────────────────────────────────────────────────────

function sleeper(): ChildProcess {
  return spawn("sleep", ["30"], { stdio: "ignore" });
}

test("index: a listed session another program has open (sessions file, pid + start time) says so; Melon's own pids don't", async () => {
  const fake = await mkdtemp(join(tmpdir(), "melon-wp4idx-"));
  mkdirSync(join(fake, "sessions"), { recursive: true });
  const p = sleeper();
  try {
    await new Promise((r) => setTimeout(r, 100));
    const lstart = execFileSync("ps", ["-o", "lstart=", "-p", String(p.pid)], { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).toString().trim().replace(/\s+/g, " ");
    const sid = uid();
    writeFileSync(join(fake, "sessions", `${p.pid}.json`), JSON.stringify({ pid: p.pid, sessionId: sid, cwd: "/tmp", startedAt: Date.now(), procStart: lstart, status: "busy", kind: "interactive", entrypoint: "cli" }));
    const env = { HOME: fake, CLAUDE_CONFIG_DIR: fake, CODEX_HOME: join(fake, "codex") };
    const a = await sessionAvailability([{ provider: "claude", sessionId: sid }, { provider: "claude", sessionId: uid() }], { env, corePid: 1 });
    assert.equal(a.size, 1);
    assert.equal(a.get(`claude:${sid}`)?.state, "running_external");
    // (The test runner is a node process: the monitor labels a child of it "another Melon".)
    assert.ok(a.get(`claude:${sid}`)!.label);
    const own = await sessionAvailability([{ provider: "claude", sessionId: sid }], { env, corePid: 1, ownPids: new Set([p.pid!]) });
    assert.equal(own.size, 0);
  } finally {
    p.kill();
  }
});

// ── a big session (opt-in: MELON_NATIVE_BIG=<dir> [MELON_NATIVE_BIG_MB=700]) ──────────────────────────────────────

test("big session: a full import streams (bounded memory) and a tail costs only the new bytes", { skip: !process.env.MELON_NATIVE_BIG }, async () => {
  const dir = await mkdtemp(join(process.env.MELON_NATIVE_BIG!, "melon-wp4big-"));
  const { createWriteStream } = await import("node:fs");
  const h = await harness();
  try {
    const mb = Number(process.env.MELON_NATIVE_BIG_MB) || 700;
    const log = new ClaudeLog(uid(), h.repo);
    const path = join(dir, `${log.sessionId}.jsonl`);
    const out = createWriteStream(path);
    const image = "A".repeat(1024 * 1024); // a screenshot in a tool result: never copied
    let written = 0;
    let n = 0;
    const flush = async () => {
      const body = log.lines.join("\n") + "\n";
      log.lines = [];
      written += Buffer.byteLength(body);
      if (!out.write(body)) await new Promise((r) => out.once("drain", r));
    };
    while (written < mb * 1024 * 1024) {
      log.user(`prompt ${n}`);
      for (let k = 0; k < 20; k++) {
        const t = log.tool("Read", { file_path: `/src/f${n}-${k}.ts` });
        log.result(t, `contents ${n}.${k} ${"x".repeat(600)}`);
      }
      const shot = log.tool("Screenshot", {});
      log.rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: shot, content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: image } }] }] } });
      log.text(`answer ${n}`);
      log.turnDuration();
      n++;
      await flush();
    }
    await new Promise<void>((r) => out.end(r));
    const size = statSync(path).size;
    const id = importThread(h, "claude", log.sessionId, path, h.repo);
    let peak = 0;
    const base = process.memoryUsage().rss;
    const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 100);
    const t0 = Date.now();
    const job = h.svc.native.importThread(id)!;
    await job.recent;
    const tRecent = Date.now() - t0;
    await job.done;
    const tAll = Date.now() - t0;
    clearInterval(sampler);
    assert.equal(turns(h, id).length, n);
    console.log(`# big: ${(size / 1048576).toFixed(0)} MB, ${n} turns, ${items(h, id).length} items; newest page ${tRecent} ms, all ${tAll} ms; RSS ${(base / 1048576).toFixed(0)} → peak ${(peak / 1048576).toFixed(0)} MB`);
    assert.ok(peak < 300 * 1024 * 1024 + base, `import RSS stays under ~300 MB above the start (peak ${peak})`);
    // A tail after it: only what was appended is read.
    const from = log.lines.length;
    log.turn("one more", "ok");
    log.appendSince(path, from);
    const t1 = Date.now();
    const r = await h.svc.native.reconcile(id, "open");
    const tTail = Date.now() - t1;
    console.log(`# big: tail of ${statSync(path).size - size} new bytes in ${tTail} ms`);
    assert.equal(r.turns, 1);
    assert.ok(tTail < 1000, `a tail costs O(new bytes) (${tTail} ms)`);
  } finally {
    await h.stop();
    const { rmSync } = await import("node:fs");
    rmSync(dir, { recursive: true, force: true });
  }
});
