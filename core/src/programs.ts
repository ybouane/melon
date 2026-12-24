/**
 * The programs the Core runs, by their full path. A bare name is looked up in the working folder too (Windows), or in
 * a relative PATH entry, and the working folder is often somebody else's repository.
 */
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { findNpmShim } from "@melon/agent-adapters";
import { isCompiled } from "./host-runtime.js";

/** `name` as found in an absolute PATH folder; null when there is none. */
export function findProgram(name: string): string | null {
  const names = process.platform === "win32" && !/\.(exe|com)$/i.test(name) ? [`${name}.exe`, `${name}.com`] : [name];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const n of names) {
      const file = join(dir, n);
      try {
        if (!statSync(file).isFile()) continue;
        if (process.platform !== "win32") accessSync(file, constants.X_OK);
        return file;
      } catch {
        // Not there, or not a program.
      }
    }
  }
  return null;
}

/** `findProgram`, or a path that fails with ENOENT (never a bare name). */
export const programPath = (name: string): string => findProgram(name) ?? resolve("/melon-missing", name);

/**
 * A language server, as what to run and the arguments that go before the server's own: `findProgram`, else on Windows
 * the package an npm shim on PATH starts, its JavaScript run with this Core's Node (the single-binary server has none of
 * its own, so the one on PATH). Nothing from inside `project` is run through a shim.
 */
export function findServerProgram(name: string, project: string): { command: string; args: string[]; tsserver?: string } | null {
  const program = findProgram(name);
  if (program) return { command: program, args: [] };
  if (process.platform !== "win32") return null;
  const target = findNpmShim(name, process.env.PATH ?? "", { project });
  if (!target) return null;
  if (!target.script) return { command: target.path, args: [] };
  const node = isCompiled ? findProgram("node") : process.execPath;
  if (!node) return null;
  if (name !== "typescript-language-server") return { command: node, args: [target.path] };
  // Left to itself this server runs the project's own node_modules/typescript: code from whoever wrote the project.
  // It is given the TypeScript installed beside it, and isn't started without one.
  const tsserver = installedTsserver(target.path);
  return tsserver ? { command: node, args: [target.path], tsserver } : null;
}

/** The `tsserver.js` npm installed for the server at `script` (…/node_modules/typescript-language-server/lib/cli.mjs). */
export function installedTsserver(script: string): string | null {
  const parts = script.split(/[\\/]/);
  const at = parts.lastIndexOf("typescript-language-server");
  if (at < 1) return null;
  const modules = parts.slice(0, at).join("/");
  for (const root of [`${modules}/typescript-language-server/node_modules`, modules]) {
    const file = join(root, "typescript", "lib", "tsserver.js");
    if (existsSync(file)) return file;
  }
  return null;
}
