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

test("native shell (no origin) and first-party melon:// pages are served", async () => {
  assert.equal(JSON.parse((await call(undefined, "spaces.list")).body).ok, true);
  assert.equal(JSON.parse((await call("melon://app", "spaces.list")).body).ok, true);
});

test("a non-melon initiator is refused instead of being treated as the trusted shell", async () => {
  for (const origin of ["https://evil.example", "null", "http://localhost:5173"]) {
    const r = await call(origin, "pty.create");
    assert.equal(r.status, 403, origin);
    assert.match(r.body, /permission_denied/);
  }
});

test("a tool origin stays confined to its capabilities and cannot be upgraded by page-set headers", async () => {
  const r = JSON.parse(
    (await call("melon://editor", "secrets.get", { "x-melon-origin": "melon://app", referer: "melon://agents/" })).body,
  );
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "permission_denied");
});
