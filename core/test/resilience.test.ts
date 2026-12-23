/** SSH retry/timeout, RPC body limits + typed errors, encrypted scrollback. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RpcError } from "@melon/rpc-protocol";
import { backoffDelay, withRetry } from "../src/retry.js";
import { isTransientSshError, remoteRead, sshExec } from "../src/modules/remote-fs.js";
import { BodyError, readBody, toErrorBody } from "../src/sync/server.js";
import { ENC_PREFIX, openText, sealText } from "../src/secrets-store.js";

const noSleep = async (): Promise<void> => {};

test("backoffDelay grows exponentially, is capped and jittered", () => {
  assert.equal(
    backoffDelay(1, 100, 1000, () => 1),
    100,
  );
  assert.equal(
    backoffDelay(3, 100, 1000, () => 1),
    400,
  );
  assert.equal(
    backoffDelay(9, 100, 1000, () => 1),
    1000,
  );
  assert.equal(
    backoffDelay(3, 100, 1000, () => 0),
    0,
  );
});

test("withRetry retries transient errors only, bounded", async () => {
  let n = 0;
  const ok = await withRetry(
    async () => {
      if (++n < 3) throw new Error("flaky");
      return "ok";
    },
    { isRetryable: () => true, sleep: noSleep },
  );
  assert.equal(ok, "ok");
  assert.equal(n, 3);
  n = 0;
  await assert.rejects(
    withRetry(
      async () => {
        n++;
        throw new Error("x");
      },
      { attempts: 4, isRetryable: () => true, sleep: noSleep },
    ),
  );
  assert.equal(n, 4);
  n = 0;
  await assert.rejects(
    withRetry(
      async () => {
        n++;
        throw new Error("fatal");
      },
      { isRetryable: () => false, sleep: noSleep },
    ),
  );
  assert.equal(n, 1);
});

/** A fake `ssh`: the first $FAILS invocations exit 255 (network), then behave per $MODE. Counts calls. */
function fakeSsh(): { dir: string; calls: () => number; env: (o: Record<string, string>) => void } {
  const dir = mkdtempSync(join(tmpdir(), "melon-fakessh-"));
  const bin = join(dir, "ssh");
  writeFileSync(
    bin,
    `#!/bin/sh
n=$(cat "${dir}/count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/count"
if [ "$n" -le "\${FAKE_FAILS:-0}" ]; then echo "ssh: connect to host h port 22: Connection refused" >&2; exit 255; fi
case "\${FAKE_MODE:-ok}" in
  hang) sleep 30 ;;
  cmdfail) echo "cat: nope: No such file" >&2; exit 1 ;;
  *) cat >/dev/null 2>&1 </dev/null; echo "hello" ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  process.env.MELON_SSH_BIN = bin;
  return {
    dir,
    calls: () => (existsSync(join(dir, "count")) ? Number(readFileSync(join(dir, "count"), "utf8")) : 0),
    env: (o) => {
      for (const [k, v] of Object.entries(o)) process.env[k] = v;
    },
  };
}

test("ssh: idempotent op retries transient network failure and succeeds", async () => {
  const f = fakeSsh();
  f.env({ FAKE_FAILS: "2", FAKE_MODE: "ok" });
  const out = await sshExec("h", "true", undefined, { idempotent: true, sleep: noSleep });
  assert.equal(out.trim(), "hello");
  assert.equal(f.calls(), 3);
});

test("ssh: non-idempotent op is NOT retried and surfaces a typed error", async () => {
  const f = fakeSsh();
  f.env({ FAKE_FAILS: "5", FAKE_MODE: "ok" });
  await assert.rejects(
    sshExec("h", "mv a b"),
    (e: unknown) => e instanceof RpcError && e.code === "unavailable" && e.retryable && isTransientSshError(e),
  );
  assert.equal(f.calls(), 1);
});

test("ssh: retry is bounded", async () => {
  const f = fakeSsh();
  f.env({ FAKE_FAILS: "99", FAKE_MODE: "ok" });
  await assert.rejects(sshExec("h", "true", undefined, { idempotent: true, attempts: 3, sleep: noSleep }));
  assert.equal(f.calls(), 3);
});

test("ssh: remote command failure is not retried and keeps stderr", async () => {
  const f = fakeSsh();
  f.env({ FAKE_FAILS: "0", FAKE_MODE: "cmdfail" });
  await assert.rejects(
    remoteRead("h", "~", "nope"),
    (e: unknown) => e instanceof RpcError && e.code === "internal" && /No such file/.test(e.message),
  );
  assert.equal(f.calls(), 1);
});

test("ssh: per-op timeout yields deadline_exceeded", async () => {
  const f = fakeSsh();
  f.env({ FAKE_FAILS: "0", FAKE_MODE: "hang" });
  await assert.rejects(
    sshExec("h", "true", undefined, { timeoutMs: 1500 }) /* time for the fake ssh to start and count itself */,
    (e: unknown) => e instanceof RpcError && e.code === "deadline_exceeded",
  );
  assert.equal(f.calls(), 1);
  // idempotent + timeout retries (bounded)
  await assert.rejects(
    sshExec("h", "true", undefined, { idempotent: true, timeoutMs: 1500, attempts: 2, sleep: noSleep }),
    (e: unknown) => e instanceof RpcError && e.code === "deadline_exceeded",
  );
  assert.equal(f.calls(), 3);
});

function withServer(
  cap: number,
  idleMs: number,
  totalMs: number,
  fn: (port: number, results: Promise<unknown>[]) => Promise<void>,
): Promise<void> {
  const results: Promise<unknown>[] = [];
  const srv = createServer((req, res) => {
    const p = readBody(req, cap, idleMs, totalMs).then(
      (b) => {
        res.end(String(b.length));
        return b;
      },
      (e) => {
        res.statusCode = e instanceof BodyError ? e.status : 400;
        res.setHeader("connection", "close");
        res.end();
        req.socket.end();
        throw e;
      },
    );
    p.catch(() => {});
    results.push(p);
  });
  return new Promise((resolve, reject) =>
    srv.listen(0, "127.0.0.1", () =>
      fn((srv.address() as AddressInfo).port, results)
        .then(resolve, reject)
        .finally(() => srv.close()),
    ),
  );
}

test("readBody: rejects oversize bodies (413) and stalled bodies (408)", async () => {
  await withServer(10, 60_000, 60_000, async (port, results) => {
    const status = await new Promise<number>((res) => {
      const r = request({ port, method: "POST", host: "127.0.0.1" }, (resp) => res(resp.statusCode ?? 0));
      r.on("error", () => res(0));
      r.write(Buffer.alloc(100));
      r.end();
    });
    assert.equal(status, 413);
    await assert.rejects(
      results[0]!,
      (e: unknown) => e instanceof BodyError && e.status === 413 && e.code === "invalid_params",
    );
  });
  await withServer(1000, 100, 60_000, async (port, results) => {
    const status = await new Promise<number>((res) => {
      const r = request(
        { port, method: "POST", host: "127.0.0.1", headers: { "transfer-encoding": "chunked" } },
        (resp) => res(resp.statusCode ?? 0),
      );
      r.on("error", () => res(0));
      r.write("abc"); // then stall
    });
    assert.equal(status, 408);
    await assert.rejects(
      results[0]!,
      (e: unknown) => e instanceof BodyError && e.status === 408 && e.code === "deadline_exceeded",
    );
  });
  await withServer(1000, 1000, 1000, async (port, results) => {
    await new Promise<void>((res) => {
      const r = request({ port, method: "POST", host: "127.0.0.1" }, (resp) => {
        resp.resume();
        resp.on("end", res);
      });
      r.end("hello");
    });
    assert.equal(((await results[0]) as Buffer).toString(), "hello");
  });
});

test("toErrorBody keeps RpcError codes and defaults others to internal", () => {
  const b = toErrorBody(new RpcError("not_found", "nope"));
  assert.equal(b.code, "not_found");
  assert.equal(b.retryable, false);
  assert.equal(toErrorBody(new RpcError("unavailable", "x")).retryable, true);
  const g = toErrorBody(new Error("boom"));
  assert.equal(g.code, "internal");
  assert.equal(g.message, "boom");
});

test("scrollback sealing: roundtrip, legacy plaintext passthrough, tamper and wrong key", () => {
  const home = mkdtempSync(join(tmpdir(), "melon-seal-"));
  process.env.MELON_SECRET_KEY = randomBytes(32).toString("base64");
  const text = "$ export TOKEN=hunter2\r\n";
  const sealed = sealText(home, text);
  assert.ok(sealed.startsWith(ENC_PREFIX));
  assert.ok(!sealed.includes("hunter2"));
  assert.equal(openText(home, sealed), text);
  assert.equal(openText(home, "legacy plaintext\n"), "legacy plaintext\n");
  assert.equal(openText(home, sealed.slice(0, -4) + "AAAA"), ""); // tampered
  process.env.MELON_SECRET_KEY = randomBytes(32).toString("base64");
  assert.equal(openText(home, sealed), ""); // different key → unreadable, not a crash
});
