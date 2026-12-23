/** Auto-reconnect for remote PTYs and the ssh LSP stream, driven by a fake `ssh` binary (exit 255 then success). */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RpcError, type CoreEventName } from "@melon/rpc-protocol";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { lspModule } from "../src/modules/lsp.js";
import { ptyModule } from "../src/modules/pty.js";
import {
  createReconnectingPty,
  remoteShellCommand,
  type IPtyLike,
  type PtyConnStatus,
} from "../src/modules/remote-pty.js";
import { SpaceStore } from "../src/store/spaceStore.js";

const noSleep = async (): Promise<void> => {};
async function until(cond: () => boolean, ms = 15_000, what = "condition"): Promise<void> {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A scripted fake child: tests drive data/exit by hand. */
function fakeChild(): IPtyLike & {
  emit(d: string): void;
  exit(code: number): void;
  written: string[];
  killed: boolean;
} {
  const dcb: ((d: string) => void)[] = [];
  const ecb: ((e: { exitCode: number }) => void)[] = [];
  const c = {
    written: [] as string[],
    killed: false,
    onData: (cb: (d: string) => void) => {
      dcb.push(cb);
    },
    onExit: (cb: (e: { exitCode: number }) => void) => {
      ecb.push(cb);
    },
    write: (d: string) => {
      c.written.push(d);
    },
    resize: () => {},
    kill: () => {
      c.killed = true;
    },
    emit: (d: string) => dcb.forEach((f) => f(d)),
    exit: (code: number) => ecb.forEach((f) => f({ exitCode: code })),
  };
  return c;
}

function harness(opts: { maxAttempts?: number; establishedMs?: number } = {}) {
  const children: ReturnType<typeof fakeChild>[] = [];
  const statuses: PtyConnStatus[] = [];
  const out: string[] = [];
  const exits: number[] = [];
  const pty = createReconnectingPty({
    cols: 80,
    rows: 24,
    maxAttempts: opts.maxAttempts ?? 3,
    establishedMs: opts.establishedMs ?? 60_000,
    sleep: noSleep,
    random: () => 0.5,
    spawn: () => {
      const c = fakeChild();
      children.push(c);
      return c;
    },
    onStatus: (s) => statuses.push(s),
  });
  pty.onData((d) => out.push(d));
  pty.onExit((e) => exits.push(e.exitCode));
  return { pty, children, statuses, out, exits };
}

test("pty: network drop (255) reconnects, marks [reconnected], resumes input", async () => {
  const h = harness({ establishedMs: 20 });
  assert.equal(h.statuses[0]!.state, "connecting");
  h.children[0]!.exit(255);
  await until(() => h.children.length === 2, 2000, "respawn");
  assert.deepEqual(
    h.statuses.slice(0, 2).map((s) => s.state),
    ["connecting", "reconnecting"],
  );
  assert.equal(h.statuses[1]!.attempt, 1);
  await until(() => h.statuses.at(-1)!.state === "connected", 2000, "connected");
  h.pty.write("ls\n");
  assert.deepEqual(h.children[1]!.written, ["ls\n"]);
  assert.ok(h.out.join("").includes("[reconnected]"));
  assert.deepEqual(h.exits, []);
});

test("pty: remote shell exit (0 or non-255) and user kill are NOT retried", () => {
  for (const code of [0, 1, 130]) {
    const h = harness();
    h.children[0]!.exit(code);
    assert.deepEqual(h.exits, [code]);
    assert.equal(h.children.length, 1);
  }
  const h = harness();
  h.pty.kill();
  h.children[0]!.exit(255); // kill makes ssh exit; must not respawn
  assert.deepEqual(h.exits, [255]);
  assert.equal(h.children.length, 1);
});

test("pty: gives up after N attempts with a typed unavailable error", async () => {
  const h = harness({ maxAttempts: 2 });
  h.children[0]!.exit(255);
  await until(() => h.children.length === 2);
  h.children[1]!.exit(255);
  await until(() => h.children.length === 3);
  h.children[2]!.exit(255);
  await until(() => h.exits.length === 1);
  const last = h.statuses.at(-1)!;
  assert.equal(last.state, "failed");
  assert.equal(last.error?.code, "unavailable");
  assert.equal(last.error?.retryable, true);
  assert.equal(h.pty.lastError() instanceof RpcError, true);
  assert.equal(h.children.length, 3);
});

test("pty: attempts reset once a session was established", async () => {
  const h = harness({ maxAttempts: 2, establishedMs: 20 });
  for (let i = 0; i < 4; i++) {
    h.children[i]!.exit(255);
    await until(() => h.children.length === i + 2);
    await until(() => h.statuses.at(-1)!.state === "connected"); // established resets the counter
  }
  assert.equal(h.exits.length, 0);
});

test("remoteShellCommand: tmux/screen persistence, quoting, fallbacks", () => {
  const c = remoteShellCommand("/srv/it's", "ab-12_X!", true);
  assert.match(c, /^cd '\/srv\/it'\\''s' 2>\/dev\/null; if command -v tmux/);
  assert.match(c, /tmux new-session -A -s melon-ab-12_X /);
  // tmux's own command separator must reach tmux escaped, or the shell splits it off and the status bar stays on.
  assert.ok(c.includes("-s melon-ab-12_X \\; set-option status off"), c);
  assert.match(c, /screen -dRR melon-ab-12_X;/);
  assert.match(c, /else exec "\$\{SHELL:-\/bin\/bash\}" -l; fi$/);
  assert.equal(remoteShellCommand("~", undefined), 'exec "${SHELL:-/bin/bash}" -l');
  assert.equal(remoteShellCommand("/x", "sid", false), `cd '/x' 2>/dev/null; exec "\${SHELL:-/bin/bash}" -l`);
});

async function ctxWithSshSpace() {
  const home = mkdtempSync(join(tmpdir(), "melon-reconn-"));
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const ctx = createContext(config, bus, new SpaceStore(config));
  await ctx.store.init();
  const space = await ctx.store.createSpace({ name: "R", folder: { path: "/srv/proj", ssh: "fakehost" } } as never);
  const events: { event: CoreEventName; payload: any }[] = [];
  bus.subscribe((event, payload) => events.push({ event, payload }));
  return { ctx, space, events, home };
}

test("pty module: real ssh process drop (exit 255) -> reconnect -> input works, status events emitted", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "melon-fakessh-pty-"));
  const bin = join(dir, "ssh");
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(cat "${dir}/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/count"
echo "$@" >> "${dir}/args"
if [ "$n" -le 1 ]; then echo "client_loop: send disconnect: Broken pipe" >&2; exit 255; fi
echo "REMOTE-READY"
while read line; do echo "got:$line"; done
`,
  );
  chmodSync(bin, 0o755);
  process.env.MELON_SSH_BIN = bin;
  process.env.MELON_PTY_RECONNECT_BASE_MS = "10";
  process.env.MELON_PTY_ESTABLISHED_MS = "1000";
  const { ctx, space, events } = await ctxWithSshSpace();
  const mod = ptyModule(ctx);
  const out: string[] = [];
  ctx.streamOut = (f) => {
    if (f.t === "stream.data") out.push(f.data);
  };
  let session: { id: string };
  try {
    session = (await mod.handlers["pty.create"]!({ spaceId: space.id, cols: 80, rows: 24, sid: "sid1" })) as {
      id: string;
    };
  } catch (e) {
    if (/node-pty/.test(String(e))) return t.skip("node-pty unavailable");
    throw e;
  }
  const states = () => events.filter((e) => e.event === "pty.status").map((e) => e.payload.state as string);
  await until(() => states().includes("connected"), 15_000, "connected");
  assert.deepEqual(states().slice(0, 3), ["connecting", "reconnecting", "connected"]);
  assert.equal(events.find((e) => e.event === "pty.status")!.payload.id, session.id);
  mod.onStreamData!(session.id, "hello\n");
  await until(() => out.join("").includes("got:hello"), 10_000, "echo after reconnect");
  const all = out.join("");
  assert.ok(all.includes("[reconnected]") && all.includes("REMOTE-READY"));
  assert.equal(readFileSync(join(dir, "args"), "utf8").trim().split("\n").length, 2);
  assert.match(readFileSync(join(dir, "args"), "utf8"), /tmux new-session -A -s melon-sid1/);
  mod.dispose!();
  delete process.env.MELON_SSH_BIN;
});

test("lsp module: ssh stream drop is reconnected, re-initialized and open docs replayed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-fakessh-lsp-"));
  const srvJs = join(dir, "fake-lsp.mjs");
  writeFileSync(
    srvJs,
    `
import { appendFileSync } from "node:fs";
const log = (m) => appendFileSync(process.env.LSP_LOG, m + "\\n");
const dropAfterInit = process.env.DROP === "1";
let buf = Buffer.alloc(0);
const send = (o) => { const b = JSON.stringify(o); process.stdout.write("Content-Length: " + Buffer.byteLength(b) + "\\r\\n\\r\\n" + b); };
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const i = buf.indexOf("\\r\\n\\r\\n"); if (i < 0) return;
    const len = Number(/Content-Length: (\\d+)/i.exec(buf.slice(0, i).toString())[1]);
    if (buf.length < i + 4 + len) return;
    const msg = JSON.parse(buf.slice(i + 4, i + 4 + len).toString()); buf = buf.slice(i + 4 + len);
    log(process.env.DROP + ":" + msg.method + (msg.params?.textDocument?.text ? ":" + msg.params.textDocument.text : ""));
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { hoverProvider: true } } });
    else if (msg.method === "textDocument/hover") send({ jsonrpc: "2.0", id: msg.id, result: { contents: "hover-from-" + process.env.DROP } });
    else if (msg.method === "textDocument/didOpen" && dropAfterInit) setTimeout(() => process.exit(255), 50);
  }
});
`,
  );
  const bin = join(dir, "ssh");
  const logf = join(dir, "lsp.log");
  writeFileSync(
    bin,
    `#!/bin/sh
case "$*" in *"command -v"*|*node_modules*) exit 0;; esac
n=$(cat "${dir}/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/count"
export LSP_LOG="${logf}"
if [ "$n" -le 1 ]; then DROP=1 exec "${process.execPath}" "${srvJs}"; fi
DROP=0 exec "${process.execPath}" "${srvJs}"
`,
  );
  chmodSync(bin, 0o755);
  process.env.MELON_SSH_BIN = bin;
  process.env.MELON_LSP_RECONNECT_BASE_MS = "10";
  const { ctx, space, events } = await ctxWithSshSpace();
  const mod = lspModule(ctx);
  const open = (await mod.handlers["lsp.open"]!({
    spaceId: space.id,
    path: "a.ts",
    languageId: "typescript",
    text: "const a = 1",
  })) as { ok: boolean };
  assert.equal(open.ok, true);
  await until(
    () => events.some((e) => e.event === "lsp.status" && e.payload.state === "connected"),
    15_000,
    "lsp reconnected",
  );
  const st = events.filter((e) => e.event === "lsp.status").map((e) => e.payload.state);
  assert.deepEqual(st, ["reconnecting", "connected"]);
  // The new server saw initialize + the replayed didOpen, and answers requests.
  await until(
    () => existsSync(logf) && readFileSync(logf, "utf8").includes("0:textDocument/didOpen:const a = 1"),
    10_000,
    "replayed didOpen",
  );
  const hover = (await mod.handlers["lsp.request"]!({
    spaceId: space.id,
    path: "a.ts",
    languageId: "typescript",
    method: "textDocument/hover",
    params: {},
  })) as { contents: string };
  assert.equal(hover.contents, "hover-from-0");
  mod.dispose!();
  delete process.env.MELON_SSH_BIN;
});

test("lsp module: gives up with a typed failed status after N attempts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-fakessh-lsp2-"));
  const bin = join(dir, "ssh");
  writeFileSync(
    bin,
    `#!/bin/sh
case "$*" in *"command -v"*|*node_modules*) exit 0;; esac
n=$(cat "${dir}/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/count"
exit 255
`,
  );
  chmodSync(bin, 0o755);
  process.env.MELON_SSH_BIN = bin;
  process.env.MELON_LSP_RECONNECT_BASE_MS = "5";
  process.env.MELON_LSP_RECONNECT_ATTEMPTS = "2";
  const { ctx, space, events } = await ctxWithSshSpace();
  const mod = lspModule(ctx);
  // Every server spawn dies with 255 before initialize: open must not hang, and the reconnect loop gives up.
  const r = (await mod.handlers["lsp.open"]!({
    spaceId: space.id,
    path: "a.ts",
    languageId: "typescript",
    text: "x",
  })) as { ok: boolean };
  void r;
  await until(() => events.some((e) => e.event === "lsp.status" && e.payload.state === "failed"), 15_000, "failed");
  const failed = events.find((e) => e.payload?.state === "failed")!.payload;
  assert.equal(failed.error.code, "unavailable");
  assert.equal(failed.attempt, 2);
  mod.dispose!();
  delete process.env.MELON_SSH_BIN;
  delete process.env.MELON_LSP_RECONNECT_ATTEMPTS;
});
