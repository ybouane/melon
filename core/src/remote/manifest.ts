/** Integrity manifest for an installed runtime: sha256 of every file, checked by `melon-service verify`. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { entryPath } from "../host-runtime.js";

export interface Manifest {
  version: string;
  os: string;
  arch: string;
  builtAt: number;
  files: Record<string, string>;
}

const hashFile = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");

export function walk(root: string, dir = root, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const st = lstatSync(p);
    if (st.isDirectory()) walk(root, p, out);
    else out.push(relative(root, p).split(sep).join("/"));
  }
  return out;
}

export function buildManifest(root: string, meta: { version: string; os: string; arch: string }): Manifest {
  const files: Record<string, string> = {};
  for (const f of walk(root)) {
    if (f === "manifest.json") continue;
    const p = join(root, f);
    files[f] = lstatSync(p).isSymbolicLink() ? "link:" + readlinkSync(p) : hashFile(p);
  }
  return { ...meta, builtAt: Date.now(), files };
}

export function verifyManifest(root: string): {
  ok: boolean;
  checked: number;
  problems: string[];
  manifest?: Manifest;
} {
  const mp = join(root, "manifest.json");
  if (!existsSync(mp)) return { ok: true, checked: 0, problems: ["no manifest (development checkout)"] };
  const m = JSON.parse(readFileSync(mp, "utf8")) as Manifest;
  const problems: string[] = [];
  let checked = 0;
  for (const [f, want] of Object.entries(m.files)) {
    const p = join(root, f);
    if (!existsSync(p) && !(want.startsWith("link:") && lstatSync(p, { throwIfNoEntry: false }))) {
      problems.push(`missing: ${f}`);
      continue;
    }
    const got = lstatSync(p).isSymbolicLink() ? "link:" + readlinkSync(p) : hashFile(p);
    checked++;
    if (got !== want) problems.push(`modified: ${f}`);
  }
  for (const f of walk(root)) if (f !== "manifest.json" && !(f in m.files)) problems.push(`unexpected: ${f}`);
  return { ok: problems.length === 0, checked, problems, manifest: m };
}

/** The install root (dir holding manifest.json) when running from a packaged runtime, else null. The entry is the
 *  Node build's app/dist/cli.js, or the single-binary build's executable (libexec/melon-service). */
export function installRoot(entry = entryPath()): string | null {
  let d = entry;
  for (let i = 0; i < 6; i++) {
    d = join(d, "..");
    if (existsSync(join(d, "manifest.json"))) return d;
  }
  return null;
}
