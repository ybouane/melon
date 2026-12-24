/**
 * The ripgrep binary search runs. MELON_RG_PATH wins. The single-binary Melon Server (bun --compile) carries its
 * target's rg as an embedded file (`melon-rg`, see tooling/package-core.mjs) and extracts it once, content-addressed,
 * into <home>/bin: a child process can't run a file inside the executable. Otherwise @vscode/ripgrep's platform
 * package, resolved lazily (it throws at import when the package is missing); last, the host's own `rg`.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Name of the embedded ripgrep in a compiled build. */
export const EMBEDDED_RG = "melon-rg";

/** The embedded ripgrep's path inside the executable, or null when this isn't a compiled build that carries one. */
function embeddedRg(): string | null {
  const B = (globalThis as { Bun?: { main?: string; embeddedFiles?: { name: string }[] } }).Bun;
  if (!B?.main || !B.embeddedFiles?.some((f) => f.name === EMBEDDED_RG)) return null;
  const p = join(dirname(B.main), EMBEDDED_RG);
  return existsSync(p) ? p : null;
}

let cached: string | null = null;

/** Where rg is for a Core whose data directory is `home` (the embedded copy is unpacked under it). */
export function rgPath(home: string): string {
  if (cached) return cached;
  if (process.env.MELON_RG_PATH) return (cached = process.env.MELON_RG_PATH);
  const embedded = embeddedRg();
  if (embedded) {
    const bytes = readFileSync(embedded);
    const dir = join(home, "bin");
    const out = join(dir, `rg-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`);
    if (!existsSync(out) || !readFileSync(out).equals(bytes)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${out}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, bytes, { mode: 0o755 });
        chmodSync(tmp, 0o755);
        renameSync(tmp, out); // atomic: a concurrent Core sees the whole file or none
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    return (cached = out);
  }
  try {
    const p = (createRequire(import.meta.url)("@vscode/ripgrep") as { rgPath: string }).rgPath;
    if (p && existsSync(p)) return (cached = p);
  } catch {
    /* no platform package (or a compiled build without an embedded rg) */
  }
  return (cached = "rg");
}
