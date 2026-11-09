#!/usr/bin/env node
/**
 * Symbolicate a Melon crash report: the macOS .ips Melon attaches to an automatic report, the "Copy report JSON" from
 * melon.surf/admin ▸ Issues, or a report's `errors[].frames`.
 *
 *   node tooling/symbolicate-crash.mjs <report.json | Melon-….ips>
 *
 * The engine framework ships stripped, so its frames carry only an image UUID and an offset. Each release keeps its
 * Melon.dSYM in ~/.melon-release/symbols/<version>/ (tooling/release.mjs); the local engine build's dSYM is tried too.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv[2];
if (!file) {
  console.error("usage: node tooling/symbolicate-crash.mjs <report.json | .ips>");
  process.exit(2);
}

// ── read frames ─────────────────────────────────────────────────────────────────────────────────────────────────
const text = readFileSync(file, "utf8");
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
let doc = parse(text);
if (!doc) {
  const nl = text.indexOf("\n");   // a raw .ips: header line + report
  doc = parse(text.slice(nl + 1));
}
if (!doc) throw new Error("not a JSON report or .ips file");

/** [{image, uuid, offset(number), symbol}] for every thread we can find, faulting thread first. */
function threadsOf(d) {
  const out = [];
  const images = d.usedImages ?? [];
  if (Array.isArray(d.threads)) {
    const order = [d.faultingThread ?? 0, ...d.threads.map((_, i) => i).filter((i) => i !== (d.faultingThread ?? 0))];
    for (const i of order) {
      const t = d.threads[i];
      if (!t) continue;
      out.push({
        name: `Thread ${i}${t.name ? ` ${t.name}` : ""}${t.queue ? ` (${t.queue})` : ""}${i === (d.faultingThread ?? 0) ? "  ← crashed" : ""}`,
        frames: (t.frames ?? []).map((f) => {
          const img = images[f.imageIndex] ?? {};
          return { image: img.name ?? "???", path: img.path ?? "", uuid: (img.uuid ?? "").toUpperCase(), offset: f.imageOffset, symbol: f.symbol };
        }),
      });
    }
  }
  for (const e of d.errors ?? (d.error ? [d.error] : [])) {
    if (e.frames?.length) {
      out.push({
        name: `${e.process ?? "?"}: ${e.message ?? ""}`,
        frames: e.frames.map((f) => ({ image: f.image, uuid: (f.uuid ?? "").toUpperCase(), symbol: f.symbol,
          offset: typeof f.offset === "string" ? Number.parseInt(f.offset, 16) : f.offset })),
      });
    }
  }
  return out;
}

const threads = threadsOf(doc);
if (!threads.length) throw new Error("no frames in this report");
const isEngine = (f) => f.image === "Melon.framework" || (f.image === "Melon" && f.path?.includes(".framework/"));

// ── find a dSYM per UUID ────────────────────────────────────────────────────────────────────────────────────────
const uuidOf = (p) => /UUID: ([0-9A-F-]+) \(arm64\)/.exec(execFileSync("dwarfdump", ["--uuid", p], { encoding: "utf8" }))?.[1];
const cache = join(homedir(), ".melon-release", "symbols", ".unpacked");
function dsymFor(uuid) {
  const local = join(root, "engine", "ungoogled-chromium-macos", "build", "src", "out", "Default", "Melon.dSYM");
  if (existsSync(local) && uuidOf(local) === uuid) return local;
  const unpacked = join(cache, uuid, "Melon.dSYM");
  if (existsSync(unpacked)) return unpacked;
  const base = join(homedir(), ".melon-release", "symbols");
  for (const v of existsSync(base) ? readdirSync(base) : []) {
    const zip = join(base, v, `Melon-${uuid}.dSYM.zip`);
    if (existsSync(zip)) {
      mkdirSync(join(cache, uuid), { recursive: true });
      execFileSync("ditto", ["-x", "-k", zip, join(cache, uuid)]);
      return unpacked;
    }
  }
  return null;
}

// ── symbolicate ─────────────────────────────────────────────────────────────────────────────────────────────────
const wanted = new Map();   // uuid -> Set(offset)
for (const t of threads) for (const f of t.frames) if (isEngine(f) && f.uuid) {
  if (!wanted.has(f.uuid)) wanted.set(f.uuid, new Set());
  wanted.get(f.uuid).add(f.offset);
}
const names = new Map();    // `${uuid}:${offset}` -> symbol
for (const [uuid, offsets] of wanted) {
  const dsym = dsymFor(uuid);
  if (!dsym) { console.error(`!! no dSYM for engine ${uuid}; its frames stay as offsets`); continue; }
  const list = [...offsets];
  const out = execFileSync("atos", ["-o", dsym, "-arch", "arm64", "-l", "0x0", ...list.map((o) => `0x${o.toString(16)}`)],
    { encoding: "utf8", maxBuffer: 64 << 20 }).trim().split("\n");
  list.forEach((o, i) => names.set(`${uuid}:${o}`, out[i]));
}

for (const t of threads.slice(0, process.argv.includes("--all") ? undefined : 1)) {
  console.log(`\n${t.name}`);
  t.frames.forEach((f, i) => {
    const sym = isEngine(f) ? names.get(`${f.uuid}:${f.offset}`) ?? `0x${f.offset?.toString(16)}` : f.symbol ?? `0x${f.offset?.toString(16)}`;
    console.log(`${String(i).padStart(3)}  ${(isEngine(f) ? "Melon.framework" : f.image).padEnd(28)} ${sym}`);
  });
}
if (!process.argv.includes("--all") && threads.length > 1) console.log(`\n(${threads.length - 1} more threads: --all)`);
