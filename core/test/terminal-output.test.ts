/** Terminal output: put together, sent to the pages that show the terminal, never lost and never doubled. */
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext, type CoreContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { startSyncServer } from "../src/sync/server.js";

let home: string;
let sock: string;
let server: Awaited<ReturnType<typeof startSyncServer>>;
let router: Router;
let ctx: CoreContext;
let spaceId: string;
const open: Socket[] = [];
before(async () => {
  home = await mkdtemp(join(tmpdir(), "melon-out-"));
  process.env.MELON_HOME = home;
  process.env.SHELL = "/bin/sh";
  process.env.ENV = "";
  sock = join(home, "s.sock");
  const config = loadConfig();
  ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  router = new Router(buildModules(ctx));
  await router.init();
  server = await startSyncServer(ctx, router, 0, sock);
  spaceId = (await router.dispatch("spaces.create", { name: "T", folder: { path: home } })).id;
});
after(async () => {
  for (const s of open) s.destroy();
  await server.close();
  await router.dispose();
});

const framed = (method: string, url: string, body = Buffer.alloc(0)): Buffer => {
  const head = Buffer.from(
    JSON.stringify({ method, url, headers: { "content-type": "application/json" }, bodyLen: body.length }),
  );
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length, 0);
  return Buffer.concat([len, head, body]);
};
const dial = (first: Buffer): Socket => {
  const s = connect(sock);
  open.push(s);
  s.on("error", () => {});
  s.write(first);
  return s;
};
const listen = (query: string) => {
  const l = { got: "", sock: dial(framed("GET", `/__melon/events${query}`)) };
  l.sock.on("data", (d) => (l.got += d.toString("latin1")));
  return l;
};
const rpc = async (method: string, params: unknown): Promise<any> => {
  const s = dial(framed("POST", "/__melon/rpc", Buffer.from(JSON.stringify({ method, params }))));
  let got = "";
  s.on("data", (d) => (got += d.toString("latin1")));
  await new Promise<void>((r) => s.on("close", () => r()));
  const body = got.slice(got.indexOf('{"ok"')).replace(/[^}]*$/, "");
  const r = JSON.parse(body);
  assert.equal(r.ok, true, body);
  return r.result;
};
const until = async (f: () => boolean, what: string): Promise<void> => {
  const end = Date.now() + 15_000;
  while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(f(), what);
};

test("output goes to the pages showing the terminal", async () => {
  const [mine, other, second, shell] = [
    listen("?sub=pane-mine0001"),
    listen("?sub=pane-other001"),
    listen("?sub=pane-second01"),
    listen("?streams=0"),
  ];
  await until(() => [mine, other, second, shell].every((l) => l.got.length > 0), "downlinks open");
  const t = await rpc("pty.create", { spaceId, cols: 80, rows: 24, sub: "pane-mine0001" });
  router.routeStreamData(t.id, "echo first-$((40+2))\n");
  await until(() => mine.got.includes("first-42"), "the page that opened it");
  await rpc("pty.attach", { id: t.id, sub: "pane-second01" });
  router.routeStreamData(t.id, "echo then-$((40+3)); exit\n");
  await until(() => second.got.includes("then-43"), "a page that joined");
  await until(() => shell.got.includes("pty.exited") && mine.got.includes("stream.close"), "it ended");
  assert.ok(mine.got.includes("then-43"));
  assert.ok(!other.got.includes("first-42") && !other.got.includes("then-43"), "not a page without it");
  assert.ok(!shell.got.includes("stream."), "events only");
  assert.ok(mine.got.indexOf("then-43") < mine.got.indexOf("stream.close"), "all of it before the end");
});

test("a busy terminal's output arrives whole, in order, in few frames, and an attach doesn't repeat any", async () => {
  let frames = 0;
  let out = "";
  let closed = false;
  const prev = ctx.streamOut;
  ctx.streamOut = (f) => {
    if (f.t === "stream.data") {
      frames++;
      out += f.data;
    } else if (f.t === "stream.close") closed = true;
  };
  try {
    const t = await router.dispatch("pty.create", { spaceId: spaceId as never, cols: 80, rows: 24, sid: "busy-1" });
    router.routeStreamData(t.id, "seq 1 60000; echo end-$((1+1))\n");
    await until(() => out.includes("1000\r\n"), "started");
    // A page attaching halfway: what it is handed, then what comes after, is what was printed.
    const at = await router.dispatch("pty.attach", { id: t.id });
    const joined = out.length;
    await until(() => out.includes("end-2"), "finished");
    assert.ok(out.slice(0, joined).endsWith(at.scrollback.slice(-2000)), "nothing held back at the attach");
    const all = out
      .slice(out.indexOf("\r\n1\r\n") + 2, out.indexOf("end-2"))
      .split(/\r+\n/)
      .filter(Boolean);
    assert.deepEqual(
      all,
      Array.from({ length: 60000 }, (_, i) => String(i + 1)),
    );
    assert.equal((await router.dispatch("pty.attach", { id: t.id })).scrollback.length, 256 * 1024);
    // The saved copy: no half-written file left, and it holds the end.
    await new Promise((r) => setTimeout(r, 900));
    assert.deepEqual(
      (await readdir(join(home, "terminals"))).filter((f) => f.includes("busy")),
      ["busy-1.log"],
    );
    router.routeStreamData(t.id, "exit\n");
    await until(() => closed, "closed");
    const back = await router.dispatch("pty.create", { spaceId: spaceId as never, cols: 80, rows: 24, sid: "busy-1" });
    assert.match(back.scrollback ?? "", /end-2/);
    assert.ok(frames < 2000, `${frames} frames`);
    console.log(`frames: ${frames}`);
  } finally {
    ctx.streamOut = prev;
  }
});

test("a page that stopped reading is cut off, the others go on", async () => {
  const stuck = listen("?sub=pane-stuck001");
  const fine = listen("?sub=pane-fine0001");
  await until(() => stuck.got.length > 0 && fine.got.length > 0, "open");
  stuck.sock.pause();
  let gone = false;
  stuck.sock.on("close", () => (gone = true));
  const data = "x".repeat(1024 * 1024);
  let sent = 0;
  for (; sent < 60; sent++) {
    ctx.streamOut({ t: "stream.data", streamId: "s", data });
    await until(() => fine.got.length >= (sent + 1) * data.length, "the other page keeps up");
  }
  stuck.sock.resume();
  await until(() => gone, "cut off");
});

test("a terminal that ended keeps its history on disk, and one that took its place keeps going", async () => {
  const sid = "ended-one";
  const make = () => router.dispatch("pty.create", { spaceId: spaceId as never, cols: 80, rows: 24, sid } as never) as Promise<{ id: string; scrollback?: string }>;
  const first = await make();
  router.routeStreamData(first.id, "echo first-$((40+2))\n");
  const until = async (what: () => Promise<boolean>) => {
    for (let i = 0; i < 150; i++) {
      if (await what()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("timed out");
  };
  const shown = async (id: string) => ((await router.dispatch("pty.attach", { id } as never)) as { scrollback?: string }).scrollback ?? "";
  await until(async () => (await shown(first.id)).includes("first-42"));
  const ended = new Promise<void>((r) => ctx.bus.subscribe((e, p) => void (e === "pty.exited" && (p as { id: string }).id === first.id && r())));
  router.routeStreamData(first.id, "exit\n");
  await ended;
  const second = await make();
  assert.match(second.scrollback ?? "", /first-42/);
  router.routeStreamData(second.id, "echo second-$((40+2))\n");
  await until(async () => (await shown(second.id)).includes("second-42"));
  // Killed and opened again before the old shell is gone: what the old one printed is still there.
  await router.dispatch("pty.kill", { id: second.id } as never);
  const third = await make();
  assert.match(third.scrollback ?? "", /first-42[\s\S]*second-42/);
  await router.dispatch("pty.kill", { id: third.id } as never);
});
