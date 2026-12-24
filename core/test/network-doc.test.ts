import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ADBLOCK_FEEDS, BLOCKLIST_FEEDS, FILTER_FEEDS } from "../src/blocklist.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const doc = readFileSync(join(root, "docs/NETWORK.md"), "utf8");

/** What a request to somewhere else looks like in each language. */
const CALLS: [string, RegExp, RegExp][] = [
  [
    "core/src",
    /\.ts$/,
    /\bfetch\(|fetchImpl|\b[A-Za-z]*[rR]equest\(\s*\n?\s*\{?\s*(url|host)|new WebSocket\(|createSocket\(|\bconnect\(\{ host/,
  ],
  ["packages", /\/src\/.*\.ts$/, /\bfetch\(|new WebSocket\(/],
  ["macos/Sources", /\.swift$/, /URLSession(\.shared|\()|NWConnection\(/],
  ["ios/MelonKit/Sources", /\.swift$/, /URLSession(\.shared|\()|NWConnection\(/],
  ["ios/MelonMobile", /\.swift$/, /URLSession(\.shared|\()|NWConnection\(/],
  ["engine/overlay", /\.(cc|mm)$/, /SimpleURLLoader::Create\(/],
];
/** Only talk to Melon's own Core on this computer, or hand a request on. */
const LOCAL = new Set([
  "packages/client/src/client.ts",
  "engine/overlay/melon/desktop_shell/shell/capture.cc",
  "engine/overlay/melon/desktop_shell/shell/core_process.cc",
]);

test("docs/NETWORK.md names every file that makes requests, and only files that exist", () => {
  const missing: string[] = [];
  let found = 0;
  for (const [dir, name, call] of CALLS) {
    if (!existsSync(join(root, dir))) continue; // a partial checkout
    for (const entry of readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })) {
      const file = `${dir}/${entry}`.replaceAll("\\", "/");
      if (!name.test(file) || /node_modules|\/dist\/|\/test\/|\.test\./.test(file)) continue;
      const code = readFileSync(join(root, file), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
      if (!call.test(code)) continue;
      found++;
      if (!LOCAL.has(file) && !doc.includes(`\`${file}\``)) missing.push(file);
    }
  }
  assert.ok(found > 10, `${found} files found`);
  assert.deepEqual(missing, []);
  for (const [, file] of doc.matchAll(/`((?:core|packages|macos|ios|engine)\/[^`]+\.\w+)`/g))
    assert.ok(existsSync(join(root, file!)), file);
});

test("docs/NETWORK.md names every host the lists come from", () => {
  for (const url of [...BLOCKLIST_FEEDS, ...ADBLOCK_FEEDS, ...FILTER_FEEDS])
    assert.ok(doc.includes(`\`${new URL(url).host}\``), url);
});
