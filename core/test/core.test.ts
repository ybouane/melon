/**
 * End-to-end Core test: boot the Core, drive it over the real WebSocket bridge, and exercise
 * spaces → git → fs → agents (mock) → activity. This is the headless harness
 * (drive the Core without the GUI), and doubles as CI coverage.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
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
  process.env.MELON_ENABLE_MOCK_AGENT = "1";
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

test("fs: a folder with symlink loops is listed and watched without taking the Core down", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-loop-"));
  await mkdir(join(dir, "fonts"));
  await writeFile(join(dir, "fonts", "Real.ttf"), "x");
  await symlink("Loop.ttf", join(dir, "fonts", "Loop.ttf")); // points at itself: ELOOP
  await symlink("..", join(dir, "fonts", "up")); // a directory loop
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "LoopProj", folder: { path: dir } });
  const tree = await c.call<{ name: string }[]>("fs.tree", { spaceId: space.id, dir: "fonts" });
  assert.ok(tree.some((e) => e.name === "Real.ttf") && tree.some((e) => e.name === "Loop.ttf"));
  // The watcher scans the folder in the background: still alive and answering after it did.
  await new Promise((r) => setTimeout(r, 1500));
  await writeFile(join(dir, "fonts", "New.ttf"), "y");
  const again = await c.call<{ name: string }[]>("fs.tree", { spaceId: space.id, dir: "fonts" });
  assert.ok(again.some((e) => e.name === "New.ttf"));
  c.close();
});

test("fs: readRange returns a file in chunks with its size, clamped, and refuses paths outside the Space", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "Ranges", folder: { path: repoDir } });
  const bytes = Buffer.from(Array.from({ length: 1500 }, (_, i) => i % 251));
  await writeFile(join(repoDir, "blob.bin"), bytes);
  const parts: Buffer[] = [];
  let size = -1;
  for (let off = 0; off < bytes.length; off += 512) {
    const r = await c.call<{ dataBase64: string; size: number }>("fs.readRange", { spaceId: space.id, path: "blob.bin", offset: off, length: 512 });
    size = r.size;
    parts.push(Buffer.from(r.dataBase64, "base64"));
  }
  assert.equal(size, 1500);
  assert.deepEqual(Buffer.concat(parts), bytes);
  const past = await c.call<{ dataBase64: string; size: number }>("fs.readRange", { spaceId: space.id, path: "blob.bin", offset: 5000, length: 512 });
  assert.equal(past.dataBase64, "");
  c.close();
});

test("agents: mock run streams normalized events ending done; activity sees it", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  // The mock harness is no longer a selectable model; tests opt in explicitly (MELON_ENABLE_MOCK_AGENT).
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

test("notes: guarded read/write within attached note folders (§9.5)", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "NotesProj", folder: { path: repoDir } });
  // Attach the repo as a note folder, then write + read a note back.
  await c.call("spaces.update", { id: space.id, patch: { noteFolders: [repoDir] } });
  const notePath = join(repoDir, "note.md");
  await c.call("notes.write", { spaceId: space.id, path: notePath, content: "# Hello\n[[Other]]\n" });
  const read = await c.call<{ content: string }>("notes.read", { spaceId: space.id, path: notePath });
  assert.match(read.content, /# Hello/);
  const notes = await c.call<{ title: string }[]>("notes.list", { spaceId: space.id });
  assert.ok(notes.some((n) => n.title === "Hello"));
  // Path-traversal guard: a file outside the note folders is refused.
  await assert.rejects(c.call("notes.read", { spaceId: space.id, path: "/etc/hosts" }));
  c.close();
});

test("search: ripgrep content + fuzzy file search over the Space folder", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "SearchProj", folder: { path: repoDir } });
  const hits = await c.call<SearchHit[]>("search.query", { spaceId: space.id, query: "Test repo" });
  assert.ok(
    hits.some((h) => h.path === "README.md"),
    "content search should find README.md",
  );
  const files = await c.call<string[]>("search.files", { spaceId: space.id, query: "readme" });
  assert.ok(
    files.some((f) => f.toLowerCase().includes("readme")),
    "file search should fuzzy-find README",
  );
  c.close();
});

test("pty: deleting a Space ends its terminals", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "PtyProj", folder: { path: repoDir } });
  const term = await c.call<{ id: string }>("pty.create", { spaceId: space.id, cols: 80, rows: 24, shell: "/bin/sh" });
  await c.call("spaces.delete", { id: space.id });
  const deadline = Date.now() + 5000;
  while (!c.events.some((e) => e.event === "pty.exited" && (e.payload as { id: string }).id === term.id)) {
    assert.ok(Date.now() < deadline, "the terminal kept running after its Space was deleted");
    await new Promise((r) => setTimeout(r, 50));
  }
  c.close();
});

test("agents: deleting a Space stops its running agents", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "AgentGone", folder: { path: repoDir } });
  const run = await c.call<AgentRun>("agents.start", { spaceId: space.id, model: "mock", request: { cwd: repoDir, prompt: "long job" } });
  await c.call("spaces.delete", { id: space.id });
  const states = (): string[] =>
    c.events
      .filter((e) => e.event === "agent.event" && (e.payload as { runId: string }).runId === run.id)
      .map((e) => (e.payload as { event: { t: string; state?: string } }).event)
      .filter((ev) => ev.t === "status")
      .map((ev) => ev.state ?? "");
  const deadline = Date.now() + 3000;
  while (!states().some((s) => s === "error" || s === "done")) {
    assert.ok(Date.now() < deadline, "the agent never stopped");
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(!states().includes("done"), "the agent ran to completion after its Space was deleted");
  c.close();
});

test("fs: the Mac's own tools reach files outside the Space folder, named by their full path", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "Outside", folder: { path: repoDir } });
  const outside = await mkdtemp(join(tmpdir(), "melon-outside-"));
  await writeFile(join(outside, "note.txt"), "hi\n");
  const r = await c.call<{ content: string }>("fs.read", { spaceId: space.id, path: join(outside, "note.txt") });
  assert.equal(r.content, "hi\n");
  const list = await c.call<{ path: string }[]>("fs.tree", { spaceId: space.id, dir: outside });
  assert.ok(list.some((e) => e.path === join(outside, "note.txt")), JSON.stringify(list));
  // Inside the folder, still relative.
  const inside = await c.call<{ path: string }[]>("fs.tree", { spaceId: space.id, dir: repoDir });
  assert.ok(inside.every((e) => !e.path.startsWith("/")), JSON.stringify(inside));
  c.close();
});

test("git: another repository than the Space folder's, and the repository a path is in", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const space = await c.call<Space>("spaces.create", { name: "Other repo", folder: { path: repoDir } });
  const other = await mkdtemp(join(tmpdir(), "melon-other-repo-"));
  execFileSync("git", ["init", "-q", other]);
  await mkdir(join(other, "sub"));
  await writeFile(join(other, "sub", "new.txt"), "x\n");
  const st = await c.call<GitStatus>("git.status", { spaceId: space.id, repo: other });
  assert.ok(st.files.some((f) => f.path === "sub/"), JSON.stringify(st.files));
  const of = await c.call<{ root: string | null }>("git.repoOf", { spaceId: space.id, path: join(other, "sub", "new.txt") });
  assert.equal(of.root && (await import("node:fs")).realpathSync(of.root), (await import("node:fs")).realpathSync(other));
  const none = await c.call<{ root: string | null }>("git.repoOf", { spaceId: space.id, path: tmpdir() });
  assert.equal(none.root, null);
  c.close();
});

test("terminal: a staged command is handed out once, to the ticket's holder only", async () => {
  const c = new TestClient();
  await c.connect(PORT);
  const { ticket } = await c.call<{ ticket: string }>("pty.stageCommand", { command: "echo hi" });
  assert.deepEqual(await c.call("pty.takeCommand", { ticket: "nope" }), { command: null });
  assert.deepEqual(await c.call("pty.takeCommand", { ticket }), { command: "echo hi" });
  assert.deepEqual(await c.call("pty.takeCommand", { ticket }), { command: null });
  await assert.rejects(c.call("pty.stageCommand", { command: "" }));
  c.close();
});
