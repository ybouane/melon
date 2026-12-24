#!/usr/bin/env node
// Checks the content blocker in a real browser: the extension the engine loads (read out of melon_content_rules.h) with
// the rules the Core writes (core/src/filter-rules.ts), against a local server that plays every site.
//
//   node tooling/test-content-rules.mjs [easylist.txt easyprivacy.txt]    # with real lists: also that Chromium takes them
//
// Needs Chrome (or CHROME=/path/to/a/chromium).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const need = createRequire(join(root, "apps/browser-chrome/package.json"));
const { build } = createRequire(need.resolve("vite"))("esbuild");
const chrome = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && existsSync(p));
if (!chrome) {
  console.error("No Chrome found: set CHROME to a Chromium browser.");
  process.exit(2);
}

const LIST = `
||tracker.example^
||cdn.example/pixel/$image
/collect-stats?$third-party
||widgets.example^$domain=news.example
@@||tracker.example/needed.js$domain=shop.example
`;
const work = mkdtempSync(join(tmpdir(), "melon-rules-"));
const out = join(work, "filter-rules.mjs");
await build({
  entryPoints: [join(root, "core/src/filter-rules.ts")],
  bundle: true,
  format: "esm",
  outfile: out,
  logLevel: "error",
});
const { buildRules, SITE_OFF } = await import(out);

// The extension as the engine writes it.
const header = readFileSync(join(root, "engine/overlay/melon/embedder/melon_content_rules.h"), "utf8");
const literal = (name) =>
  [
    ...header
      .split(`${name}[] =`)[1]
      .split(/\)";\n/)[0]
      .concat(')"')
      .matchAll(/R"\(([\s\S]*?)\)"/g),
  ]
    .map((m) => m[1])
    .join("");
const manifest = JSON.parse(literal("kContentBlockerManifest"));
const id = /kContentBlockerId\[\] = "(\w+)"/.exec(header)[1];
const ext = join(work, "ext");
mkdirSync(ext);
writeFileSync(join(ext, "gpc.js"), literal("kContentBlockerScript"));
// Only here: a worker, to load the rules as the engine does from C++.
writeFileSync(join(ext, "manifest.json"), JSON.stringify({ ...manifest, background: { service_worker: "sw.js" } }));
writeFileSync(join(ext, "sw.js"), "");

const seen = [];
const PAGE = `<script>gpc = navigator.globalPrivacyControl</script><script>
const load = (tag, src) => new Promise((done) => { const e = document.createElement(tag); e.onload = () => done("loaded"); e.onerror = () => done("stopped"); e.src = src; document.documentElement.append(e); });
const get = (u) => fetch(u, { mode: "no-cors" }).then(() => "loaded", () => "stopped");
</script>`;
const server = createServer((req, res) => {
  seen.push({ url: `http://${req.headers.host}${req.url}`, gpc: req.headers["sec-gpc"] });
  const js = /\.js/.test(req.url);
  if (/\.png|pixel/.test(req.url)) {
    res.writeHead(200, { "content-type": "image/gif" });
    return res.end(Buffer.from("R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64"));
  }
  res.writeHead(200, { "content-type": js ? "text/javascript" : "text/html" });
  res.end(js ? "1" : PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

const browser = spawn(
  chrome,
  [
    "--headless=new",
    "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging",
    `--user-data-dir=${join(work, "profile")}`,
    "--no-first-run",
    "--disable-background-networking",
    "--disable-component-update",
    "--use-mock-keychain",
    "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
    `--host-resolver-rules=MAP * 127.0.0.1:${server.address().port}`,
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
);
const waiting = new Map();
let n = 0;
let buffer = "";
browser.stdio[4].on("data", (d) => {
  buffer += d;
  const parts = buffer.split("\0");
  buffer = parts.pop();
  for (const part of parts) {
    const m = JSON.parse(part);
    if (!waiting.has(m.id)) continue;
    const [ok, fail] = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) fail(new Error(m.error.message));
    else ok(m.result);
  }
});
const send = (method, params = {}, sessionId) =>
  new Promise((ok, fail) => {
    waiting.set(++n, [ok, fail]);
    browser.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + "\0");
  });
const run = async (session, expression) => {
  const r = await send(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    session,
  );
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const attach = async (targetId) => (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
const until = async (f, what) => {
  for (let i = 0; i < 100; i++) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout: ${what}`);
};

let failed = 0;
let checks = 0;
const check = (name, got, want) => {
  checks++;
  if (JSON.stringify(got) === JSON.stringify(want)) return;
  failed++;
  console.log(`FAIL ${name}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const stop = setTimeout(() => {
  console.error("took over a minute");
  browser.kill();
  process.exit(1);
}, 60_000);

try {
  const loaded = await send("Extensions.loadUnpacked", { path: ext });
  check("the extension keeps its id", loaded.id, id);
  const workerTarget = await until(
    async () =>
      (await send("Target.getTargets")).targetInfos.find((t) => t.type === "service_worker" && t.url.includes(id)),
    "the worker",
  );
  const worker = await attach(workerTarget.targetId);
  const setRules = (rules) =>
    run(
      worker,
      `(async (rules) => {
      const t = performance.now();
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: Array.from({ length: 30000 }, (_, i) => i + 1), addRules: rules });
      return { count: (await chrome.declarativeNetRequest.getDynamicRules()).length, ms: Math.round(performance.now() - t) };
    })(${JSON.stringify(rules)})`,
    );
  // As the engine adds it (rule 2), for a site someone switched blocking off on.
  const siteOff = {
    id: 2,
    priority: SITE_OFF,
    action: { type: "allowAllRequests" },
    condition: { requestDomains: ["off.example"], resourceTypes: ["main_frame", "sub_frame"] },
  };
  const rules = [siteOff, ...buildRules([LIST])];
  check("Chromium takes every rule", (await setRules(rules)).count, rules.length);

  const page = await attach((await send("Target.createTarget", { url: "about:blank" })).targetId);
  const open = async (url) => {
    await send("Page.navigate", { url }, page);
    await until(
      () =>
        run(
          page,
          `location.host === ${JSON.stringify(new URL(url).host)} && document.readyState === "complete" && typeof load === "function"`,
        ),
      url,
    );
  };
  /** Follows a link on `from`, as a click does. Where it ended up, and what the server was asked for. */
  const click = async (from, to) => {
    await open(from);
    await run(
      page,
      `(() => { window.old = 1; const a = document.createElement("a"); a.href = ${JSON.stringify(to)}; document.documentElement.append(a); a.click(); })()`,
    );
    return until(() => run(page, `!window.old && document.readyState === "complete" && location.href`), to);
  };

  await open("http://news.example/");
  check("a tracker is stopped", await run(page, `load("script", "http://a.tracker.example/t.js")`), "stopped");
  check("a tracking image is stopped", await run(page, `load("img", "http://cdn.example/pixel/1.png")`), "stopped");
  check("the same site's other images load", await run(page, `load("img", "http://cdn.example/photo.png")`), "loaded");
  check(
    "an address that tracks, on any site",
    await run(page, `get("http://api.example/collect-stats?x=1")`),
    "stopped",
  );
  check("a site's own address stays", await run(page, `get("/collect-stats?x=1")`), "loaded");
  check("a rule for one site holds there", await run(page, `get("http://widgets.example/w")`), "stopped");
  check("pages are told about Global Privacy Control", await run(page, "gpc"), true);
  await open("http://shop.example/");
  check("a rule for one site holds only there", await run(page, `get("http://widgets.example/w")`), "loaded");
  check(
    "a list's exception keeps a site working",
    await run(page, `load("script", "http://tracker.example/needed.js")`),
    "loaded",
  );
  await open("http://off.example/");
  check(
    "nothing is blocked on a site switched off",
    await run(page, `load("script", "http://tracker.example/t.js")`),
    "loaded",
  );

  const news = "http://news.example/";
  check(
    "ids are taken off a link to another site",
    await click(news, "http://shop.example/p%20q?fbclid=1&a=b%2Fc&gclid=2&utm_source=n#top"),
    "http://shop.example/p%20q?a=b%2Fc&utm_source=n#top",
  );
  check(
    "a link without them is left alone",
    await click(news, "http://shop.example/x?ref=1&s=2&t="),
    "http://shop.example/x?ref=1&s=2&t=",
  );
  check(
    "only ids: no question mark is left behind",
    (await click(news, "http://shop.example/y?msclkid=1")).replace(/\?$/, ""),
    "http://shop.example/y",
  );
  check(
    "a site's own links are left alone",
    await click("http://shop.example/", "http://shop.example/z?gclid=3"),
    "http://shop.example/z?gclid=3",
  );
  check(
    "a site switched off gets its links whole",
    await click(news, "http://off.example/?fbclid=5"),
    "http://off.example/?fbclid=5",
  );

  check(
    "no id reached the other site",
    seen.filter((r) => /\/\/shop\.example\/[^z].*(clid)/.test(r.url)).map((r) => r.url),
    [],
  );
  // Chrome's own background requests aren't a page's.
  const asked = seen.filter((r) => /\.example\//.test(r.url) && !/favicon/.test(r.url));
  check(
    "every request says Global Privacy Control",
    asked.filter((r) => r.gpc !== "1").map((r) => r.url),
    [],
  );

  if (process.argv.length > 2) {
    const real = buildRules(process.argv.slice(2).map((f) => readFileSync(f, "utf8")));
    const { count, ms } = await setRules([siteOff, ...real]);
    check("Chromium takes the real lists", count, real.length + 1);
    await open("http://news.example/");
    for (const url of [
      "https://www.googletagmanager.com/gtm.js?id=GTM-1",
      "https://securepubads.g.doubleclick.net/tag/js/gpt.js",
      "https://static.criteo.net/js/ld/ld.js",
    ])
      check(url, await run(page, `load("script", ${JSON.stringify(url)})`), "stopped");
    console.log(`real lists: ${count} rules loaded in ${ms} ms`);
  }
} catch (e) {
  failed++;
  console.log(`FAIL ${e.stack}`);
} finally {
  clearTimeout(stop);
  browser.kill();
  server.close();
  await new Promise((r) => browser.once("exit", r));
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? `content rules: ${failed} of ${checks} checks failed` : `content rules: ${checks} checks ok`);
process.exit(failed ? 1 : 0);
