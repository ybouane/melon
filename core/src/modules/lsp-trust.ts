/**
 * What a language server may take from a folder that isn't trusted. tsserver loads the folder's own TypeScript, and
 * rust-analyzer builds and runs what the crate (or its Cargo settings) names, so opening a file could run its code.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { findProgram } from "../programs.js";
import { rootArg, sshExec } from "./remote-fs.js";

const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** rust-analyzer without build scripts, proc macros or `cargo check`. */
const RUST_SAFE = { cargo: { buildScripts: { enable: false } }, procMacro: { enable: false }, checkOnSave: false };
/** Cargo and toolchain files that name a program. */
const CARGO_FILES = [".cargo/config", ".cargo/config.toml", "rust-toolchain", "rust-toolchain.toml"];
const CARGO_PROGRAM = /rustc|wrapper|linker|runner|credential|^\s*path\s*=/m;

/** The TypeScript installed with the person's own tools, not the folder's. */
function ownTsserver(): string | null {
  for (const name of ["tsc", "typescript-language-server"]) {
    const found = findProgram(name);
    if (!found) continue;
    let dir = dirname(realpathSync(found));
    for (; dir !== dirname(dir); dir = dirname(dir)) {
      const file = join(dir, "node_modules", "typescript", "lib", "tsserver.js");
      if (existsSync(file)) return file;
    }
  }
  return null;
}

const REMOTE_TSSERVER = `for n in tsc typescript-language-server; do p=$(command -v "$n") || continue; d=$(dirname "$(readlink -f "$p")"); while [ "$d" != / ] && [ "$d" != . ]; do f="$d/node_modules/typescript/lib/tsserver.js"; [ -f "$f" ] && { echo "$f"; exit 0; }; d=$(dirname "$d"); done; done`;

/**
 * The initialization options to start `bin` with in `root` when the folder isn't trusted; null = don't start it.
 * A trusted folder needs none.
 */
export async function untrustedServerOptions(bin: string, root: string, ssh?: string): Promise<Record<string, unknown> | null> {
  const cd = `cd ${rootArg(root)}`;
  if (bin === "rust-analyzer") {
    const config = ssh
      ? await sshExec(ssh, `${cd} && cat ${CARGO_FILES.join(" ")} 2>/dev/null; true`)
      : CARGO_FILES.map((f) => {
          try {
            return readFileSync(join(root, f), "utf8");
          } catch {
            return "";
          }
        }).join("\n");
    return CARGO_PROGRAM.test(config) ? null : RUST_SAFE;
  }
  if (bin === "typescript-language-server") {
    const path = ssh ? (await sshExec(ssh, `bash -lc ${q(REMOTE_TSSERVER)}`).catch(() => "")).trim() : ownTsserver();
    if (path) return { tsserver: { path } };
    const local = ssh
      ? (await sshExec(ssh, `${cd} && test -e node_modules/typescript && echo yes; true`)).trim() === "yes"
      : existsSync(join(root, "node_modules", "typescript"));
    return local ? null : {};
  }
  return {};
}
