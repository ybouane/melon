/**
 * End-to-end Core test: boot the Core, drive it over the real WebSocket bridge, and exercise
 * spaces → git → fs → agents (mock) → activity. This is the headless harness from PLAN.md §20
 * (drive the Core without the GUI), and doubles as CI coverage.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import type { ServerFrame } from "@melon/rpc-protocol";
import type { AgentRun, GitStatus, SearchHit, Space } from "@melon/types";
import { boot } from "../src/index.js";

const PORT = 8821;
let stop: () => Promise<void>;
let repoDir: string;

class TestClient {
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly events: { event: string; payload: unknown }[] = [];

  async connect(port: number): Promise<void> {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolve, reject) => {
      this.ws.on("open", () => resolve());
      this.ws.on("error", reject);
    });
    this.ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerFrame;
      if (frame.t === "res") {
        const p = this.pending.get(frame.id);
        if (!p) return;
        this.pending.delete(frame.id);
        if (frame.ok) p.resolve(frame.result);
        else p.reject(new Error(frame.error.message));
      } else if (frame.t === "evt") {
        this.events.push({ event: frame.event, payload: frame.payload });
      }
    });
  }

  call<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ t: "req", id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

before(async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-home-"));
  repoDir = await mkdtemp(join(tmpdir(), "melon-repo-"));
  // Make repoDir a real git repo with one commit.
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "t@t.dev"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  await writeFile(join(repoDir, "README.md"), "# Test repo\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  process.env.MELON_HOME = home;
  process.env.MELON_PORT = String(PORT);
  ({ stop } = await boot());
});

after(async () => {
  await stop?.();
});

test("spaces: create a folder-backed Space and list it", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "Proj", folder: { path: repoDir } });
  assert.equal(space.name, "Proj");
  assert.equal(space.folder?.path, repoDir);
  const list = await c.call<Space[]>("spaces.list", {});
  assert.ok(list.some((s) => s.id === space.id));
  c.close();
});

test("git: status reflects the bound folder as the repo", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "GitProj", folder: { path: repoDir } });
  await writeFile(join(repoDir, "new.txt"), "hi\n");
  const status = await c.call<GitStatus>("git.status", { spaceId: space.id });
  assert.ok(typeof status.branch === "string" && status.branch.length > 0);
  assert.ok(status.files.some((f) => f.path === "new.txt"));
  c.close();
});

test("fs: tree lists files under the Space folder", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "FsProj", folder: { path: repoDir } });
  const tree = await c.call<{ name: string }[]>("fs.tree", { spaceId: space.id, dir: "." });
  assert.ok(tree.some((e) => e.name === "README.md"));
  c.close();
});

test("agents: mock run streams normalized events ending done; activity sees it", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const models = await c.call<{ id: string; available: boolean }[]>("agents.models", {});
  assert.ok(models.some((m) => m.id === "mock" && m.available));
  const space = await c.call<Space>("spaces.create", { name: "AgentProj", folder: { path: repoDir } });
  const run = await c.call<AgentRun>("agents.start", {
    spaceId: space.id,
    model: "mock",
    request: { cwd: repoDir, prompt: "do the thing" },
  });
  assert.equal(run.spaceId, space.id);

  // Wait for the terminal "done" status event for this run.
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("agent did not finish")), 3000);
    const check = setInterval(() => {
      const done = c.events.some(
        (e) =>
          e.event === "agent.event" &&
          (e.payload as { runId: string; event: { t: string; state?: string } }).runId === run.id &&
          (e.payload as { event: { t: string; state?: string } }).event.t === "status" &&
          (e.payload as { event: { state?: string } }).event.state === "done",
      );
      if (done) {
        clearTimeout(timeout);
        clearInterval(check);
        resolve();
      }
    }, 25);
  });

  const snapshot = await c.call<{ agents: AgentRun[] }>("activity.snapshot", {});
  assert.ok(snapshot.agents.some((a) => a.id === run.id && a.state === "done"));
  c.close();
});

test("git worktrees: add, list, agent isolation, prune (§7.3/§12)", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "WtProj", folder: { path: repoDir } });
  const wt = await c.call<{ path: string; branch: string }>("git.worktreeAdd", { spaceId: space.id, name: "wt1" });
  assert.ok(wt.path.includes("/worktrees/wt1"));
  assert.equal(wt.branch, "melon/wt1");
  const list = await c.call<{ path: string; branch: string; primary: boolean }[]>("git.worktrees", { spaceId: space.id });
  assert.ok(list.some((w) => w.branch === "melon/wt1"));
  assert.ok(list.some((w) => w.primary), "primary worktree present");
  const run = await c.call<AgentRun>("agents.start", {
    spaceId: space.id,
    model: "mock",
    request: { cwd: ".", prompt: "isolated" },
    isolation: "worktree",
  });
  assert.ok(run.cwd.includes("/worktrees/"), "agent cwd should be an isolated worktree");
  await c.call("git.worktreePrune", { spaceId: space.id, path: wt.path });
  c.close();
});

test("search: ripgrep content + fuzzy file search over the Space folder", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "SearchProj", folder: { path: repoDir } });
  const hits = await c.call<SearchHit[]>("search.query", { spaceId: space.id, query: "Test repo" });
  assert.ok(hits.some((h) => h.path === "README.md"), "content search should find README.md");
  const files = await c.call<string[]>("search.files", { spaceId: space.id, query: "readme" });
  assert.ok(files.some((f) => f.toLowerCase().includes("readme")), "file search should fuzzy-find README");
  c.close();
});
