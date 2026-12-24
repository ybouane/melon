#!/usr/bin/env node
/**
 * The parts list (SBOM, CycloneDX 1.5 JSON) of what Melon ships: the npm packages of the Core and the web tools as they
 * are installed, and the programs built or bundled into it at their pinned versions. Needs `pnpm install`.
 *   node tooling/sbom.mjs [out.json]     (default: dist/melon.sbom.json)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUN_VERSION } from "./bun.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");
const pick = (p, re, what) => {
  const v = re.exec(read(p))?.[1];
  if (!v) throw new Error(`${what}: no version found in ${p}`);
  return v;
};

/** What isn't an npm package, from the files that pin it. */
const programs = [
  ["chromium", pick("engine/config.env", /^UC_CHROMIUM_VERSION="([^"]+)"/m, "Chromium"), "BSD-3-Clause", "https://www.chromium.org"],
  ["ungoogled-chromium-macos", pick("engine/config.env", /^UC_MACOS_REF="([^"]+)"/m, "ungoogled-chromium"), "BSD-3-Clause", "https://github.com/ungoogled-software/ungoogled-chromium-macos"],
  ["bun", BUN_VERSION, "MIT", "https://bun.sh"],
  ["node", pick("tooling/package-core.mjs", /DEFAULT_NODE = "([^"]+)"/, "Node.js"), "MIT", "https://nodejs.org"],
  ["cloudflared", pick("core/src/remote/tunnel.ts", /CLOUDFLARED_VERSION = "([^"]+)"/, "cloudflared"), "Apache-2.0", "https://github.com/cloudflare/cloudflared"],
];

const found = new Map();
const walk = (deps) => {
  for (const [alias, d] of Object.entries(deps ?? {})) {
    if (/^(link|file|workspace):/.test(d.version)) {
      walk(d.dependencies); // Melon's own packages: only what they bring
      continue;
    }
    const name = d.from ?? alias;
    const key = `${name}@${d.version}`;
    if (!found.has(key)) found.set(key, { name, version: d.version, path: d.path });
    walk(d.dependencies);
  }
};
const filters = ["@melon/core", "@melon/browser-chrome", "@melon/shell-ui"].flatMap((f) => ["--filter", f]);
const listed = execFileSync("pnpm", [...filters, "list", "--prod", "--json", "--depth", "Infinity"], { cwd: root, maxBuffer: 1 << 30, encoding: "utf8" });
for (const p of JSON.parse(listed)) {
  walk(p.dependencies);
  walk(p.optionalDependencies);
}
const licenseOf = (path) => {
  try {
    const l = JSON.parse(readFileSync(join(path, "package.json"), "utf8")).license;
    return typeof l === "string" ? l : l?.type;
  } catch {
    return undefined; // an optional package for another system: listed, but not installed here
  }
};
const license = (l) => (l ? { licenses: [/[ ()]/.test(l) ? { expression: l } : { license: { name: l } }] } : {});

const components = [
  ...programs.map(([name, version, l, url]) => ({ type: "application", "bom-ref": `${name}@${version}`, name, version, ...license(l), externalReferences: [{ type: "website", url }] })),
  ...[...found.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
    .map(({ name, version, path }) => {
      const purl = `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
      return { type: "library", "bom-ref": purl, name, version, purl, ...license(licenseOf(path)) };
    }),
];
if (found.size < 50) throw new Error(`only ${found.size} npm packages found: run pnpm install first`);

const out = resolve(process.argv[2] ?? join(root, "dist", "melon.sbom.json"));
const versions = JSON.parse(read("tooling/versions.json"));
const bom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  version: 1,
  metadata: { timestamp: new Date().toISOString(), component: { type: "application", "bom-ref": "melon", name: "Melon", version: versions.products.desktop.version } },
  components,
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(bom, null, 2)}\n`);
console.log(`${components.length} parts (${found.size} npm packages) -> ${out}`);
