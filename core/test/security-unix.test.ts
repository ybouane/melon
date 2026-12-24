/** Unix-socket transport: owner-only socket, non-melon:// initiators refused, engine origin overrides page headers. */
import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { boot } from "../src/index.js";

let stop: () => Promise<void>;
let sock: string;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-usock-"));
  sock = join(dir, "core.sock");
  process.env.MELON_HOME = join(dir, "home");
  process.env.MELON_SOCK = sock;
  ({ stop } = await boot());
  await new Promise((r) => setTimeout(r, 100));
});
after(async () => {
  await stop?.();
  delete process.env.MELON_SOCK;
});

/** One framed request; returns {status, body}. */
function framed(head: Record<string, unknown>, body = ""): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(sock);
    const b = Buffer.from(body);
    const h = Buffer.from(JSON.stringify({ ...head, bodyLen: b.length }));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(h.length, 0);
    s.write(Buffer.concat([len, h, b]));
    let acc = Buffer.alloc(0);
    s.on("data", (d) => (acc = Buffer.concat([acc, d])));
    s.on("error", reject);
    s.on("close", () => {
      const hl = acc.readUInt32BE(0);
      const status = JSON.parse(acc.subarray(4, 4 + hl).toString()).status as number;
      let off = 4 + hl;
      const parts: Buffer[] = [];
      while (off + 4 <= acc.length) {
        const n = acc.readUInt32BE(off);
        off += 4;
        if (n === 0) break;
        parts.push(acc.subarray(off, off + n));
        off += n;
      }
      resolve({ status, body: Buffer.concat(parts).toString() });
    });
  });
}
const call = (origin: string | undefined, method: string, headers: Record<string, string> = {}) =>
  framed(
    { method: "POST", url: "/__melon/rpc", origin, headers: { "content-type": "application/json", ...headers } },
    JSON.stringify({ method, params: {} }),
  );

test("socket is owner-only", () => {
  assert.equal(statSync(sock).mode & 0o077, 0);
});

test("the native shell (no origin) is served; melon://app is a page like any other", async () => {
  assert.equal(JSON.parse((await call(undefined, "spaces.list")).body).ok, true);
  assert.equal(JSON.parse((await call("melon://app", "spaces.list")).body).ok, true);
  for (const method of ["secrets.get", "pty.create", "cloud.status", "fs.read", "agents.start"])
    assert.equal(JSON.parse((await call("melon://app", method)).body).error?.code, "permission_denied", method);
});

test("a non-melon initiator is refused instead of being treated as the trusted shell", async () => {
  for (const origin of ["https://evil.example", "null", "http://localhost:5173"]) {
    const r = await call(origin, "pty.create");
    assert.equal(r.status, 403, origin);
    assert.match(r.body, /permission_denied/);
  }
});

test("a call or terminal input that isn't declared JSON is refused, so a form can't make one", async () => {
  const body = JSON.stringify({ method: "spaces.list", params: {} });
  for (const url of ["/__melon/rpc", "/__melon/stream"]) {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=application/json", undefined]) {
      const r = await framed({ method: "POST", url, origin: "melon://app", headers: type ? { "content-type": type } : {} }, body);
      assert.equal(r.status, 415, `${url} ${type}`);
    }
  }
  const ok = await framed({ method: "POST", url: "/__melon/rpc", origin: "melon://app", headers: { "content-type": "application/json; charset=utf-8" } }, body);
  assert.equal(JSON.parse(ok.body).ok, true);
});

test("a tool origin stays confined to its capabilities and cannot be upgraded by page-set headers", async () => {
  const r = JSON.parse(
    (await call("melon://editor", "secrets.get", { "x-melon-origin": "melon://app", referer: "melon://agents/" })).body,
  );
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "permission_denied");
});

/** An open downlink (`GET /__melon/events`) as `origin` sees it; `close()` returns every frame it got. */
function downlink(origin: string | undefined): { close: () => Array<{ t: string; event?: string }> } {
  const s = connect(sock);
  const h = Buffer.from(JSON.stringify({ method: "GET", url: "/__melon/events", origin, headers: {}, bodyLen: 0 }));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length, 0);
  s.write(Buffer.concat([len, h]));
  let acc = Buffer.alloc(0);
  s.on("data", (d) => (acc = Buffer.concat([acc, d])));
  s.on("error", () => {});
  return {
    close: () => {
      s.destroy();
      return acc
        .toString("latin1")
        .split("\n")
        .map((l) => l.slice(l.indexOf("{")))
        .filter((l) => l.startsWith("{\"t\""))
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    },
  };
}
const rpc = async (origin: string | undefined, method: string, params: unknown) =>
  JSON.parse(
    (await framed({ method: "POST", url: "/__melon/rpc", origin, headers: { "content-type": "application/json" } }, JSON.stringify({ method, params })))
      .body,
  );

test("a tool only sees the events and terminal streams its capabilities cover, and only a terminal tool types into one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-usock-space-"));
  const space = (await rpc(undefined, "spaces.create", { name: "Caps", folder: { path: dir } })).result;
  const notes = downlink("melon://notes");
  const term = downlink("melon://terminal");
  const shell = downlink(undefined);
  await new Promise((r) => setTimeout(r, 150));
  const pty = (await rpc(undefined, "pty.create", { spaceId: space.id, cols: 80, rows: 24 })).result;
  await rpc(undefined, "spaces.update", { id: space.id, patch: { name: "Caps 2" } });
  await new Promise((r) => setTimeout(r, 1200));
  // Typing: refused from a notes page, taken from the terminal page.
  const typed = (origin: string) =>
    framed({ method: "POST", url: "/__melon/stream", origin, headers: { "content-type": "application/json" } }, JSON.stringify({ streamId: pty.id, data: "true\n" }));
  assert.equal((await typed("melon://notes")).status, 403);
  assert.equal((await typed("melon://terminal")).status, 204);
  await rpc(undefined, "pty.kill", { id: pty.id });
  const [n, t, s] = [notes.close(), term.close(), shell.close()];
  const streams = (f: Array<{ t: string; event?: string }>) => f.filter((x) => x.t.startsWith("stream.")).length;
  const ev = (f: Array<{ t: string; event?: string }>, name: string) => f.some((x) => x.event === name);
  assert.ok(streams(t) > 0 && streams(s) > 0, "the terminal and the shell get the terminal's stream");
  assert.equal(streams(n), 0, "a notes page never sees terminal output");
  assert.ok(!n.some((x) => x.event?.startsWith("pty.")), "nor terminal events");
  assert.ok(ev(n, "space.updated") && ev(t, "space.updated"), "Space context goes to every tool");
});

test("a second Core never takes over a socket another live Core serves, and a removed socket file is served again", async () => {
  const { unlinkSync, existsSync } = await import("node:fs");
  // A copy started with the same MELON_SOCK (inherited from a terminal): refused, and the first keeps its socket.
  process.env.MELON_SOCK = sock;
  const home = process.env.MELON_HOME;
  process.env.MELON_HOME = mkdtempSync(join(tmpdir(), "melon-usock-2nd-"));
  await assert.rejects(boot(), /another Melon is serving/);
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  assert.equal(JSON.parse((await call(undefined, "spaces.list")).body).ok, true, "the first Core still answers");
  // Its socket file removed by something else: the Core listens again on its own.
  unlinkSync(sock);
  const t0 = Date.now();
  while (!existsSync(sock) && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 200));
  assert.ok(existsSync(sock), "listening again");
  assert.equal(JSON.parse((await call(undefined, "spaces.list")).body).ok, true);
});
