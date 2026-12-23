#!/usr/bin/env node
// Puts the pinned cloudflared for a target beside a packaged Core (<core>/bin), so a desktop app can publish its tunnel
// on a computer that can't reach github.com. Version, digests and verification are the Core's own (remote/tunnel.ts).
//   node tooling/fetch-cloudflared.mjs <darwin|linux|win32>-<x64|arm64> <core dir>
import { copyFileSync, chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [target, core] = process.argv.slice(2);
if (!target || !core) throw new Error("usage: fetch-cloudflared.mjs <platform>-<arch> <core dir>");
const root = fileURLToPath(new URL("..", import.meta.url));
const { downloadCloudflared, CLOUDFLARED_VERSION } = await import(pathToFileURL(join(root, "core", "dist", "remote", "tunnel.js")).href);
const name = target.startsWith("win32") ? "cloudflared.exe" : "cloudflared";
const cache = join(root, "dist", ".cloudflared", CLOUDFLARED_VERSION, target);
const cached = join(cache, name);
// The release file is kept (release.bin) and re-checked against its digest; the program is taken out of it every time.
await downloadCloudflared(target, cache, join(cache, "release.bin"));
const bin = join(resolve(core), "bin");
mkdirSync(bin, { recursive: true });
copyFileSync(cached, join(bin, name));
chmodSync(join(bin, name), 0o755);
console.log(`cloudflared ${CLOUDFLARED_VERSION} (${target}) -> ${join(bin, name)}`);
