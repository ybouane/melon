#!/usr/bin/env node
/**
 * Melon's product versions (tooling/versions.json).
 *
 * Every product has its own MAJOR.MINOR.PATCH ("the Melon version"):
 *   desktop  the Mac app. Its full version puts the Chromium version in front: 158.0.8127.36-0.9.0.
 *   server   Melon Server (melon-service), the runtime remote hosts run and the app bundles: 0.9.0.
 *   ios      Melon Mobile's CFBundleShortVersionString (CFBundleVersion stays a timestamp build number): 0.9.0.
 * Only the Melon part is ever compared; compatibility is the protocol version's job, not the product version's.
 *
 * Each product records the hash of its inputs (the files that go into it) at the version it was last built as. A build
 * only re-versions products whose inputs changed:
 *   dev   the changed products get one version: the highest released so far, or the next PATCH above their own
 *         when that is theirs (desktop 0.9.28 + an iOS build → iOS 0.9.28; then desktop + server → both 0.9.29).
 *   prod  every product gets the same version, the next one above all of them (or --minor / --major), and all rebuild.
 * A product whose `inputs` is null hasn't been built at its version yet, so its next build uses that version as is.
 *
 *   node tooling/versions.mjs show                            # versions, and which products changed since their build
 *   node tooling/versions.mjs get desktop|server|ios [--full] # one version (--full: desktop with its Chromium prefix)
 *   node tooling/versions.mjs plan --dev [--products desktop,server] [--out plan.json]
 *   node tooling/versions.mjs plan --prod [--minor|--major] [--out plan.json]
 *   node tooling/versions.mjs record plan.json [--products …]   # after a successful build: write versions.json
 *   node tooling/versions.mjs bump ios                         # dev-bump one product now (plan + record) and print it
 *   node tooling/versions.mjs xcconfig                         # (re)write ios/Version.xcconfig and print the iOS version
 *
 * Inputs are hashed from the working tree (tracked and untracked files, .gitignore respected), not just HEAD.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const VERSIONS_FILE = join(root, "tooling", "versions.json");
export const PRODUCTS = ["desktop", "server", "ios"];

const SHARED = ["packages", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", ".npmrc"];
const SERVER = ["core", ...SHARED, "tooling/package-core.mjs", "tooling/bun.mjs"];
/** What goes into each product (pathspecs, relative to the repository root). */
export const INPUTS = {
  server: SERVER,
  desktop: [
    ...SERVER,
    "macos",
    "apps",
    "assets",
    "engine/config.env",
    "engine/overlay",
    "engine/patches",
    "engine/branding",
    "engine/build",
    "tooling/build-app.sh",
    "tooling/melon-version.sh",
    "tooling/melon.entitlements",
    "tooling/melon.helper.entitlements",
    "tooling/melon.helper.renderer.entitlements",
    "tooling/melon.node.entitlements",
    "tooling/melon.passkeys.entitlements",
  ],
  // Version.xcconfig is written from versions.json, so it isn't an input.
  ios: ["ios", ":(exclude)ios/Version.xcconfig", "packages/swift"],
};

// ── versions ─────────────────────────────────────────────────────────────────────────────────────────────────────

const MELON_RE = /^(\d+)\.(\d+)\.(\d+)$/;
export const parseMelon = (v) => {
  const m = MELON_RE.exec(v ?? "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
export const formatMelon = (p) => p.join(".");
export const cmpMelon = (a, b) => {
  const x = parseMelon(a), y = parseMelon(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
export const nextVersion = (v, level = "patch") => {
  const [M, m, p] = parseMelon(v);
  return level === "major" ? `${M + 1}.0.0` : level === "minor" ? `${M}.${m + 1}.0` : `${M}.${m}.${p + 1}`;
};

export const readVersions = (file = VERSIONS_FILE) => {
  const j = JSON.parse(readFileSync(file, "utf8"));
  for (const p of PRODUCTS) {
    if (!parseMelon(j.products?.[p]?.version)) throw new Error(`${file}: products.${p}.version must be MAJOR.MINOR.PATCH`);
  }
  return j;
};

/** The Chromium version the engine is built from (tooling/melon-version.sh --chromium). */
export const chromiumVersion = () =>
  execFileSync(join(root, "tooling", "melon-version.sh"), ["--chromium"], { encoding: "utf8" }).trim();

// ── input hashes ─────────────────────────────────────────────────────────────────────────────────────────────────

/** sha256 over the git blob ids of every file a product is made of, as they are in the working tree right now. */
export function inputsHash(product, cwd = root) {
  const git = (args, env = {}) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024 });
  const dir = mkdtempSync(join(tmpdir(), "melon-versions-"));
  try {
    const index = join(dir, "index");
    const real = resolve(cwd, git(["rev-parse", "--git-path", "index"]).trim());
    if (existsSync(real)) copyFileSync(real, index);
    const env = { GIT_INDEX_FILE: index };
    const spec = INPUTS[product].map((p) => (p.startsWith(":") ? p : `:(top)${p}`));
    git(["add", "-A", "--ignore-errors", "--", ...spec], env);
    const listing = git(["ls-files", "-s", "--", ...spec], env);
    return createHash("sha256").update(listing).digest("hex").slice(0, 24);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── plans ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What a build makes: for each product, whether it rebuilds and as which version.
 *   mode "dev":  products (default: all) whose inputs changed (or were never built) get one version: the highest
 *                released so far, or the next PATCH above their own.
 *   mode "prod": every product, one shared version above all of them; `level` patch | minor | major.
 * `hashes` maps product → current inputs hash (computed when missing).
 */
export function plan(state, { mode, level = "patch", products = PRODUCTS, hashes = {} }) {
  if (mode !== "dev" && mode !== "prod") throw new Error("mode must be dev or prod");
  const hash = (p) => (hashes[p] ??= inputsHash(p));
  const out = { mode, channel: mode === "prod" ? "stable" : "dev", products: {} };
  if (mode === "dev") {
    // What gets built goes to one version: the highest any product has been released as, or (when that is the
    // product's own) the next one. So the products stay together: with the desktop at 0.9.28 and iOS at 0.9.8, iOS's
    // next dev build is 0.9.28, and a desktop + server build after it is 0.9.29 for both.
    const built = PRODUCTS.map((p) => state.products[p]).filter((x) => x.inputs != null).map((x) => x.version);
    const top = built.sort(cmpMelon).pop();
    const rows = products.map((p) => {
      const cur = state.products[p];
      const h = hash(p);
      const unbuilt = cur.inputs == null;
      return { p, cur, h, unbuilt, build: unbuilt || cur.inputs !== h };
    });
    const wants = rows.filter((r) => r.build).map((r) => (r.unbuilt ? r.cur.version : nextVersion(r.cur.version)));
    const version = [...wants, ...(top && wants.length ? [top] : [])].sort(cmpMelon).pop();
    for (const r of rows) out.products[r.p] = { build: r.build, from: r.cur.version, version: r.build ? version : r.cur.version, inputs: r.h };
    return out;
  }
  // prod: the next version above every product's current one. A version nobody was built as yet (inputs null) is
  // still free, so the very first release is 0.9.0 itself.
  const all = PRODUCTS.map((p) => state.products[p]);
  const top = all.map((x) => x.version).sort(cmpMelon).pop();
  const taken = all.some((x) => x.version === top && x.inputs != null);
  const version = level !== "patch" ? nextVersion(top, level) : taken ? nextVersion(top) : top;
  for (const p of PRODUCTS) {
    out.products[p] = { build: products.includes(p), from: state.products[p].version, version, inputs: products.includes(p) ? hash(p) : null };
  }
  return out;
}

/**
 * Write a plan's outcome. Products the plan built get their version + inputs; with a prod plan, products it didn't
 * build (iOS from the Mac release) still move to the shared version, unbuilt (inputs null), so their next build is it.
 */
export function record(state, pl, only = null) {
  const next = structuredClone(state);
  for (const [p, r] of Object.entries(pl.products)) {
    if (only && !only.includes(p)) continue;
    if (r.build) next.products[p] = { version: r.version, inputs: r.inputs, channel: pl.channel };
    else if (pl.mode === "prod") next.products[p] = { version: r.version, inputs: null, channel: pl.channel };
  }
  return next;
}

export function writeVersions(state, file = VERSIONS_FILE) {
  // One line per product, so a release's commit shows exactly which products moved.
  const rows = PRODUCTS.map((p) => `    ${JSON.stringify(p)}: ${JSON.stringify(state.products[p]).replace(/,"/g, ', "').replace(/^\{/, "{ ").replace(/\}$/, " }").replace(/":/g, '": ')}`);
  writeFileSync(file, `{\n  "products": {\n${rows.join(",\n")}\n  }\n}\n`);
  if (file === VERSIONS_FILE) writeIosXcconfig(state.products.ios.version);
}

/** ios/Version.xcconfig: MARKETING_VERSION for Xcode (included from Cloud.xcconfig). */
export function writeIosXcconfig(version) {
  const f = join(root, "ios", "Version.xcconfig");
  const body = `// Written by tooling/versions.mjs from tooling/versions.json; don't edit by hand.\nMARKETING_VERSION = ${version}\n`;
  if (!existsSync(f) || readFileSync(f, "utf8") !== body) writeFileSync(f, body);
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────────────────────

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const flag = (k) => argv.includes(`--${k}`);
  const opt = (k) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const list = (s) => {
    if (!s) return undefined;
    const l = s.split(",").map((x) => x.trim()).filter(Boolean);
    for (const p of l) if (!PRODUCTS.includes(p)) throw new Error(`unknown product ${p} (${PRODUCTS.join(", ")})`);
    return l;
  };
  const cmd = argv[0];
  const state = readVersions();
  try {
    if (cmd === "get") {
      const p = argv[1];
      if (!PRODUCTS.includes(p)) throw new Error(`usage: versions.mjs get ${PRODUCTS.join("|")} [--full]`);
      const v = state.products[p].version;
      console.log(p === "desktop" && flag("full") ? `${chromiumVersion()}-${v}` : v);
    } else if (cmd === "show" || cmd === undefined) {
      for (const p of PRODUCTS) {
        const r = state.products[p];
        const changed = r.inputs == null ? "not built yet" : r.inputs !== inputsHash(p) ? "changed since its build" : "unchanged";
        console.log(`${p.padEnd(8)} ${r.version.padEnd(10)} ${changed}`);
      }
    } else if (cmd === "plan") {
      const mode = flag("prod") ? "prod" : flag("dev") ? "dev" : null;
      if (!mode) throw new Error("usage: versions.mjs plan --dev|--prod [--minor|--major] [--products …] [--out file]");
      const level = flag("major") ? "major" : flag("minor") ? "minor" : "patch";
      if (mode === "dev" && level !== "patch") throw new Error("--minor/--major are for --prod releases");
      const pl = plan(state, { mode, level, products: list(opt("products")) ?? PRODUCTS });
      pl.chromium = chromiumVersion();
      if (pl.products.desktop) pl.products.desktop.fullVersion = `${pl.chromium}-${pl.products.desktop.version}`;
      const text = JSON.stringify(pl, null, 2) + "\n";
      if (opt("out")) writeFileSync(opt("out"), text);
      process.stdout.write(text);
    } else if (cmd === "record") {
      const file = argv[1];
      if (!file || !existsSync(file)) throw new Error("usage: versions.mjs record <plan.json> [--products …]");
      writeVersions(record(state, JSON.parse(readFileSync(file, "utf8")), list(opt("products")) ?? null));
      console.log(readFileSync(VERSIONS_FILE, "utf8").trim());
    } else if (cmd === "xcconfig") {
      writeIosXcconfig(state.products.ios.version);
      console.log(state.products.ios.version);
    } else if (cmd === "bump") {
      const p = list(argv[1])?.[0];
      if (!p) throw new Error(`usage: versions.mjs bump ${PRODUCTS.join("|")}`);
      const pl = plan(state, { mode: "dev", products: [p] });
      writeVersions(record(state, pl));
      console.log(pl.products[p].version);
    } else throw new Error(`unknown command ${cmd}`);
  } catch (e) {
    console.error(`versions: ${e.message}`);
    process.exit(1);
  }
}
