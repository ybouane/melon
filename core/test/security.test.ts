/**
 * Security regressions (docs/SECURITY-REVIEW.md): loopback TCP transport guards (cross-site fetch / WebSocket /
 * DNS rebinding), ssh option injection, remote-root command injection, secret-name hijacking, master-key env
 * scrubbing, git option injection, range parsing, stash limits, and the remote TCP bridge self-loop.
 */
import { checkParams } from "../src/rpc-params.js";
import { safeAgentEnv } from "../src/secrets-store.js";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { boot } from "../src/index.js";
import {
  isLoopbackHostHeader,
  isTrustedDevOrigin,
  parseByteRange,
  tcpDenial,
  unixOriginDenial,
} from "../src/sync/guard.js";
import { isSafeSshHost } from "../src/remote/ssh.js";
import { rootArg } from "../src/modules/remote-fs.js";
import { assertGitRef } from "../src/modules/git.js";
import { assertSecretName, getSecret, pinSecretKeyFromEnv, setSecret } from "../src/secrets-store.js";

const PORT = 8833;
let stop: () => Promise<void>;
let home: string;

before(async () => {
  home = mkdtempSync(join(tmpdir(), "melon-sec-"));
  process.env.MELON_HOME = home;
  process.env.MELON_PORT = String(PORT);
  delete process.env.MELON_SOCK;
  ({ stop } = await boot());
});
after(async () => {
  await stop?.();
});

function http(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: PORT, method, path, headers }, (res) => {
      let b = "";
      res.on("data", (d) => (b += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
const rpc = (headers: Record<string, string>, method: string, params: unknown = {}) =>
  http(
    "POST",
    "/__melon/rpc",
    { "content-type": "application/json", host: `127.0.0.1:${PORT}`, ...headers },
    JSON.stringify({ method, params }),
  );

test("guard: host/origin classification", () => {
  assert.ok(isLoopbackHostHeader("127.0.0.1:8787"));
  assert.ok(isLoopbackHostHeader("localhost"));
  assert.ok(isLoopbackHostHeader("[::1]:80"));
  assert.ok(!isLoopbackHostHeader("evil.example:8787"));
  assert.ok(!isLoopbackHostHeader("127.0.0.1.evil.example"));
  assert.ok(!isLoopbackHostHeader(undefined));
  assert.ok(isTrustedDevOrigin("http://localhost:5173"));
  assert.ok(isTrustedDevOrigin("melon://terminal"));
  assert.ok(!isTrustedDevOrigin("https://evil.example"));
  assert.ok(!isTrustedDevOrigin("http://localhost.evil.example"));
  assert.ok(!isTrustedDevOrigin("null"));
  // Another project's dev server on this computer isn't Melon.
  for (const o of ["http://localhost:3000", "http://127.0.0.1:8080", "http://localhost"]) assert.ok(!isTrustedDevOrigin(o), o);
  assert.ok(tcpDenial({ host: "localhost:1", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }));
  assert.equal(tcpDenial({ host: "localhost:1", "sec-fetch-site": "same-origin" }), null);
  assert.equal(tcpDenial({ host: "localhost:1" }), null);
  assert.ok(tcpDenial({ host: "localhost:1", origin: "https://evil.example" }));
  assert.ok(tcpDenial({ host: "evil.example" }));
  assert.equal(unixOriginDenial(undefined), null);
  assert.equal(unixOriginDenial("melon://editor"), null);
  assert.ok(unixOriginDenial("https://evil.example"));
  assert.ok(unixOriginDenial("null"));
});

test("TCP transport: a foreign web page cannot call the RPC (CORS preflight, POST, rebinding)", async () => {
  const evil = { origin: "https://evil.example" };
  const pre = await http("OPTIONS", "/__melon/rpc", { host: `127.0.0.1:${PORT}`, ...evil });
  assert.equal(pre.status, 403);
  assert.equal(pre.headers["access-control-allow-origin"], undefined);
  const post = await rpc(evil, "spaces.list");
  assert.equal(post.status, 403);
  assert.doesNotMatch(post.body, /"result"/);
  const rebind = await rpc({ host: "evil.example:8833" }, "spaces.list");
  assert.equal(rebind.status, 403);
  // Legit callers: no Origin (native client / curl) and the Vite dev host.
  assert.equal(JSON.parse((await rpc({}, "spaces.list")).body).ok, true);
  const dev = await rpc({ origin: "http://localhost:5173" }, "spaces.list");
  assert.equal(JSON.parse(dev.body).ok, true);
  // A client cannot pose as another tool/origin: x-melon-origin is ignored on TCP.
  const forged = await rpc({ "x-melon-origin": "melon://notes" }, "secrets.list");
  assert.equal(JSON.parse(forged.body).ok, true); // treated as no identity (trusted dev), header stripped, not honoured
});

test("TCP transport: a foreign web page cannot open the WebSocket", async () => {
  const status = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { origin: "https://evil.example" } });
    ws.on("unexpected-response", (_r, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => resolve(101));
    ws.on("error", () => resolve(-1));
  });
  assert.equal(status, 403);
  const ok = await new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`); // native clients send no Origin
    ws.on("open", () => (ws.close(), resolve(true)));
    ws.on("error", () => resolve(false));
  });
  assert.ok(ok);
});

test("stash: invalid / suffix ranges answer correctly and never crash", async () => {
  const h = { host: `127.0.0.1:${PORT}` };
  const id = JSON.parse((await http("POST", "/shot", h, "0123456789")).body).id as string;
  assert.equal((await http("GET", `/shot/${id}`, { ...h, range: "bytes=20-30" })).status, 416);
  assert.equal((await http("GET", `/shot/${id}`, { ...h, range: "bytes=5-2" })).status, 416);
  const tail = await http("GET", `/shot/${id}`, { ...h, range: "bytes=-3" });
  assert.equal(tail.status, 206);
  assert.equal(tail.body, "789");
  const clamp = await http("GET", `/shot/${id}`, { ...h, range: "bytes=8-999" });
  assert.equal(clamp.body, "89");
  assert.equal(
    (await http("POST", "/shot", { host: `127.0.0.1:${PORT}`, origin: "https://evil.example" }, "x")).status,
    403,
  );
});

test("parseByteRange", () => {
  assert.deepEqual(parseByteRange("bytes=0-", 10), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=2-4", 10), { start: 2, end: 4 });
  assert.equal(parseByteRange("bytes=-", 10), null);
  assert.equal(parseByteRange("bytes=10-", 10), null);
  assert.equal(parseByteRange("garbage", 10), null);
});

test("ssh host validation rejects option injection and metacharacters", async () => {
  for (const good of ["devbox", "user@host.example.com", "my-host_1", "10.0.0.5", "[fe80::1]", "host:22"])
    assert.ok(isSafeSshHost(good), good);
  for (const bad of [
    "-oProxyCommand=touch /tmp/pwn",
    "-J evil",
    "",
    "a b",
    "host;rm -rf /",
    "$(id)",
    "a`id`",
    "host\nx",
    5,
    null,
  ])
    assert.ok(!isSafeSshHost(bad), String(bad));
  const marker = join(home, "pwned");
  const r = JSON.parse((await rpc({}, "ssh.check", { host: `-oProxyCommand=touch ${marker}` })).body);
  assert.equal(r.ok, true);
  assert.equal(r.result.ok, false);
  assert.match(r.result.error, /isn.t a valid SSH host/);
  assert.ok(!existsSync(marker));
});

test("remote root is shell-quoted but keeps ~ expansion", () => {
  assert.equal(rootArg("~"), "~");
  assert.equal(rootArg("~/proj"), "~/'proj'");
  assert.equal(rootArg("/srv/app"), "'/srv/app'");
  assert.equal(rootArg("/x; touch /tmp/pwn #"), "'/x; touch /tmp/pwn #'");
  assert.equal(rootArg("$(id)"), "'$(id)'");
  assert.equal(rootArg("~/it's"), "~/'it'\\''s'");
});

test("git refs/paths cannot be parsed as options", () => {
  for (const bad of ["--upload-pack=x", "-f", "", "a\nb", "a\0b"]) assert.throws(() => assertGitRef(bad), /invalid/);
  assert.doesNotThrow(() => assertGitRef("feature/x-1"));
  assert.doesNotThrow(() => assertGitRef("HEAD~2"));
});

test("secret names: valid env names only, no execution-hijacking names", () => {
  for (const ok of ["ANTHROPIC_API_KEY", "token_1", "_x"]) assert.doesNotThrow(() => assertSecretName(ok));
  for (const bad of [
    "",
    "1ABC",
    "a-b",
    "a b",
    "__proto__x y",
    "PATH",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "NODE_OPTIONS",
    "MELON_SECRET_KEY",
    "HOME",
  ])
    assert.throws(() => assertSecretName(bad), /secret name/);
  assert.throws(() => assertSecretName(42));
});

test("secrets.set RPC enforces name rules", async () => {
  const bad = JSON.parse((await rpc({}, "secrets.set", { name: "LD_PRELOAD", value: "/tmp/evil.so" })).body);
  assert.equal(bad.ok, false);
  const good = JSON.parse((await rpc({}, "secrets.set", { name: "SEC_TEST_KEY", value: "v" })).body);
  assert.equal(good.ok, true);
});

test("master key is scrubbed from process.env but still works; files are owner-only", () => {
  const h = mkdtempSync(join(tmpdir(), "melon-sk-"));
  const prev = process.env.MELON_SECRET_KEY;
  process.env.MELON_SECRET_KEY = Buffer.alloc(32, 7).toString("base64");
  try {
    setSecret(h, "A_KEY", "s3cret");
    pinSecretKeyFromEnv();
    assert.equal(process.env.MELON_SECRET_KEY, undefined, "children must not inherit the master key");
    assert.equal(getSecret(h, "A_KEY"), "s3cret");
    assert.equal(statSync(join(h, "secrets.json")).mode & 0o077, 0);
    assert.ok(!readFileSync(join(h, "secrets.json"), "utf8").includes("s3cret"));
  } finally {
    if (prev === undefined) delete process.env.MELON_SECRET_KEY;
    else process.env.MELON_SECRET_KEY = prev;
  }
});

test("git.checkout rejects option-like branch names over RPC", async () => {
  const sp = JSON.parse((await rpc({}, "spaces.create", { name: "G", folder: { path: home } })).body).result;
  const r = JSON.parse((await rpc({}, "git.checkout", { spaceId: sp.id, branch: "--orphan=x" })).body);
  assert.equal(r.ok, false);
  assert.match(r.error.message, /invalid branch/);
});

test("capabilities: an unknown tool origin gets only the common Space context", async () => {
  const { isAllowed } = await import("../src/capabilities.js");
  assert.equal(isAllowed("not-a-tool", "spaces.list"), true);
  assert.equal(isAllowed("not-a-tool", "fs.read"), false);
  assert.equal(isAllowed("not-a-tool", "secrets.get"), false);
  assert.equal(isAllowed("not-a-tool", "pty.create"), false);
  assert.equal(isAllowed("editor", "fs.read"), true);
  assert.equal(isAllowed(null, "secrets.get"), true);
});

test("capabilities: a tool's downlink carries only the events its capabilities cover", async () => {
  const { eventAllowed, streamAllowed } = await import("../src/capabilities.js");
  assert.equal(eventAllowed(null, "pairing.request"), true, "the trusted shell sees everything");
  assert.equal(eventAllowed("notes", "pty.status"), false);
  assert.equal(eventAllowed("notes", "agent.thread"), false);
  assert.equal(eventAllowed("terminal", "remote.status"), true, "a terminal restarts when its Space reconnects");
  assert.equal(eventAllowed("notes", "remote.status"), false);
  assert.equal(eventAllowed("notes", "notes.update"), true);
  assert.equal(eventAllowed("notes", "space.updated"), true);
  assert.equal(eventAllowed("terminal", "pty.exited"), true);
  assert.equal(eventAllowed("agents", "agent.live"), true);
  assert.equal(eventAllowed("agents", "remote.status"), true);
  assert.equal(eventAllowed("editor", "lsp.diagnostics"), true);
  assert.equal(eventAllowed("editor", "pairing.request"), false, "unlisted events stay with the shell");
  assert.equal(eventAllowed("someNewTool", "fs.changed"), false);
  assert.equal(streamAllowed("terminal"), true);
  assert.equal(streamAllowed("notes"), false);
  assert.equal(streamAllowed(null), true);
});

test("a session's own environment is held to the rule for secrets", () => {
  assert.deepEqual(
    safeAgentEnv({ API_KEY: "k", GIT_AUTHOR_NAME: "n", PATH: "/evil", NODE_OPTIONS: "-r /evil", GIT_SSH_COMMAND: "evil", DYLD_INSERT_LIBRARIES: "x", BASH_ENV: "x", "A=B": "x", N: 5 }),
    { API_KEY: "k", GIT_AUTHOR_NAME: "n" },
  );
  assert.deepEqual(safeAgentEnv(undefined), {});
});

test("Melon's own keys can't be deleted by a tool", async () => {
  const r = JSON.parse((await rpc({}, "secrets.delete", { name: "melon.device-key" })).body);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "permission_denied");
});

test("every call: ids and paths are text of a sane size", () => {
  for (const p of [undefined, null, {}, { path: "a/b", paths: ["x"], from: "a", id: "1" }]) assert.doesNotThrow(() => checkParams("m", p));
  for (const p of [[], "x", 5, { spaceId: {} }, { path: ["a"] }, { path: "a\0b" }, { id: 7 }, { paths: "x" }, { paths: [1] }, { paths: ["a\0"] }, { path: "x".repeat(40_000) }, { spaceId: "x".repeat(2000) }])
    assert.throws(() => checkParams("m", p), (e) => (e as { code?: string }).code === "invalid_params");
});
