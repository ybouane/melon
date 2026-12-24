#!/usr/bin/env node
// Fails when Melon got slower or heavier than tooling/speed-budgets.json allows: how long the Core takes to start, its
// memory, and how much code each tool loads to show itself. Build first (`pnpm build:packages`, the Core, the web tools).
//
//   node tooling/check-speed.mjs            # check
//   node tooling/check-speed.mjs --update   # accept today's numbers as the new budgets (say why in the commit)
//
// Sizes are the same everywhere, so their budgets are tight (10%). Times and memory differ between computers, so
// theirs only catch a big step (three times the time, one and a half times the memory).
// Needs Chrome (or CHROME=/path/to/a/chromium). MELON_WEBAPP_DIR and MELON_CORE_ENTRY check a build elsewhere.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const budgetsFile = join(root, "tooling/speed-budgets.json");
const entry = process.env.MELON_CORE_ENTRY ?? join(root, "core/dist/index.js");
const webapp = process.env.MELON_WEBAPP_DIR ?? join(root, "apps/browser-chrome/dist");
const chrome = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));
for (const [what, path] of [
  ["Chrome (set CHROME)", chrome],
  ["the Core's build", entry],
  ["the web tools' build", join(webapp, "index.html")],
]) {
  if (path && existsSync(path)) continue;
  console.error(`Missing: ${what}`);
  process.exit(2);
}
const TOOLS = [
  "terminal",
  "agents",
  "editor",
  "files",
  "git",
  "notes",
  "tasks",
  "search",
  "activity",
  "screenshot",
  "videostudio",
  "preview",
];
const SLACK = { ms: 3, MB: 1.5, "MB of code": 1.1 };

const work = mkdtempSync(join(tmpdir(), "melon-speed-"));
const running = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stop = (child) =>
  new Promise((done) => {
    running.delete(child);
    if (child.exitCode !== null || child.signalCode) return done();
    child.once("exit", done);
    child.kill();
    setTimeout(() => child.kill("SIGKILL"), 3000).unref();
  });
const freePort = () =>
  new Promise((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });

/** Starts a Core on its own data; resolves once it answers, with how long that took. */
async function startCore(home) {
  const port = await freePort();
  mkdirSync(join(work, home), { recursive: true });
  const env = {
    ...process.env,
    HOME: work,
    MELON_HOME: join(work, home),
    MELON_PORT: String(port),
    MELON_WEBAPP_DIR: webapp,
    MELON_BLOCKLIST: "0",
    MELON_ADBLOCK_UPDATE: "0",
  };
  const t = performance.now();
  const child = spawn(process.execPath, [entry], { env, stdio: ["ignore", "pipe", "pipe"] });
  running.add(child);
  let log = "";
  child.stderr.on("data", (d) => (log += d));
  await new Promise((ready, fail) => {
    child.stdout.on("data", (d) => /listening on/.test((log += d)) && ready());
    child.once("exit", () => fail(new Error(`the Core stopped:\n${log}`)));
    setTimeout(() => fail(new Error(`the Core took over 20 s:\n${log}`)), 20_000).unref();
  });
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, params = {}) => {
    const res = await fetch(`${base}/__melon/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    const answer = await res.json();
    if (!answer.result) throw new Error(`${method}: ${JSON.stringify(answer)}`);
    return answer.result;
  };
  await call("spaces.list");
  return { child, base, call, ms: performance.now() - t };
}

/** The code each tool loads before it goes quiet. */
async function codePerTool(core) {
  const folder = join(work, "project");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "a.ts"), "export const answer: number = 42;\n");
  const space = await core.call("spaces.create", { name: "speed", folder: { path: folder } });
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${join(work, "profile")}`,
      "--no-first-run",
      "--disable-background-networking",
      "--use-mock-keychain",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  running.add(browser);
  const waiting = new Map();
  const listeners = [];
  let n = 0;
  let buffer = "";
  browser.stdio[4].on("data", (d) => {
    const parts = (buffer += d).split("\0");
    buffer = parts.pop();
    for (const part of parts) {
      const m = JSON.parse(part);
      if (!m.id) for (const listen of listeners) listen(m);
      else {
        const [ok, fail] = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) fail(new Error(m.error.message));
        else ok(m.result);
      }
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      waiting.set(++n, [ok, fail]);
      browser.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + "\0");
    });
  const measure = async (tool) => {
    // Its own context: nothing another tool loaded is in the cache.
    const { browserContextId } = await send("Target.createBrowserContext");
    const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const code = new Set();
    let bytes = 0;
    let last = performance.now();
    listeners.push((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === "Network.responseReceived" && /\.js(\?|$)/.test(m.params.response.url))
        code.add(m.params.requestId);
      if (m.method === "Network.dataReceived" && code.has(m.params.requestId)) {
        bytes += m.params.dataLength;
        last = performance.now();
      }
    });
    await send("Network.enable", {}, sessionId);
    await send(
      "Page.navigate",
      { url: `${core.base}/?tool=${tool}&spaceId=${space.id}${tool === "editor" ? "&path=a.ts" : ""}` },
      sessionId,
    );
    const start = performance.now();
    while (performance.now() - start < 20_000 && (!bytes || performance.now() - last < 2500)) await sleep(100);
    const { result } = await send(
      "Runtime.evaluate",
      { expression: "document.body.innerText.trim().length", returnByValue: true },
      sessionId,
    );
    if (!result.value) throw new Error(`${tool} shows nothing`);
    await send("Target.disposeBrowserContext", { browserContextId });
    return [`${tool}: code loaded`, { value: bytes / 1e6, unit: "MB of code" }];
  };
  const out = [];
  for (let i = 0; i < TOOLS.length; i += 4) out.push(...(await Promise.all(TOOLS.slice(i, i + 4).map(measure))));
  await stop(browser);
  return out;
}

let status = 0;
try {
  const starts = [];
  let core;
  for (let i = 0; i < 4; i++) {
    if (core) await stop(core.child);
    core = await startCore("home"); // the first run sets its folder up; the others are an ordinary launch
    if (i) starts.push(core.ms);
  }
  await sleep(1000);
  const memory = Number(execFileSync("ps", ["-o", "rss=", "-p", String(core.child.pid)], { encoding: "utf8" })) / 1024;
  const now = Object.fromEntries([
    ["Core: start to first answer", { value: Math.min(...starts), unit: "ms" }],
    ["Core: memory when idle", { value: memory, unit: "MB" }],
    ...(await codePerTool(core)),
  ]);
  await stop(core.child);

  if (process.argv.includes("--update")) {
    const round = ({ value, unit }) => ({
      value: unit === "MB of code" ? Math.round(value * 1000) / 1000 : Math.round(value),
      unit,
    });
    writeFileSync(
      budgetsFile,
      JSON.stringify(Object.fromEntries(Object.entries(now).map(([k, v]) => [k, round(v)])), null, 2) + "\n",
    );
  }
  const budgets = JSON.parse(readFileSync(budgetsFile, "utf8"));
  for (const [name, { value, unit }] of Object.entries(now)) {
    const usual = budgets[name]?.value;
    const over = usual === undefined || value > usual * SLACK[unit];
    if (over) status = 1;
    const digits = unit === "MB of code" ? 2 : 0;
    console.log(
      `${over ? "SLOWER" : "ok    "} ${name.padEnd(28)} ${value.toFixed(digits).padStart(6)} ${unit.split(" ")[0]}  (usual ${usual?.toFixed(digits) ?? "not set"}, limit ${usual ? (usual * SLACK[unit]).toFixed(digits) : "not set"})`,
    );
  }
  if (status) console.log("\nMake it lighter, or accept it with `node tooling/check-speed.mjs --update` and say why.");
} catch (e) {
  console.error(e.stack);
  status = 1;
} finally {
  for (const child of running) await stop(child);
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(status);
