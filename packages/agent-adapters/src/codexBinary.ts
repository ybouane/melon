/** The native program inside an `@openai/codex` install (npm's, or the copy next to the bundled SDK). */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const TRIPLES: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
};

/** In the package at `root`: its platform package (nested or beside it), or its own `vendor` folder. */
export function codexInPackage(root: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  const triple = TRIPLES[`${platform}-${arch}`];
  if (!triple) return null;
  const sub = `codex-${platform}-${arch}`;
  const exe = platform === "win32" ? "codex.exe" : "codex";
  for (const vendor of [join(root, "node_modules", "@openai", sub, "vendor"), join(dirname(root), sub, "vendor"), join(root, "vendor")]) {
    // `codex/` is where earlier releases had it.
    for (const folder of ["bin", "codex"]) {
      const file = join(vendor, triple, folder, exe);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // not there
      }
    }
  }
  return null;
}

/** Beside the `@openai/codex-sdk` that the module in `from` would load, in npm's flat layout or pnpm's. */
export function codexInNodeModules(from: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const sdk = join(dir, "node_modules", "@openai", "codex-sdk");
    if (existsSync(sdk)) {
      try {
        // Only this SDK's own tree: its `codex` dependency is its sibling (through pnpm's links).
        return codexInPackage(realpathSync(join(dirname(realpathSync(sdk)), "codex")), platform, arch);
      } catch {
        return null;
      }
    }
    if (dirname(dir) === dir) return null;
  }
}
