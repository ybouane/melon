/**
 * Programs installed with `npm i -g` on Windows are `name.cmd` shims. A shim is never run (it would go through cmd.exe,
 * which reads its arguments again): it is only read, for the package file it starts, which is then run directly, a
 * native program as it is and a JavaScript one with Node.
 */
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface ShimTarget {
  /** The package's own file, inside the shim's `node_modules`. */
  path: string;
  /** JavaScript, to be run with Node; otherwise a native program. */
  script: boolean;
}

export interface ShimOptions {
  platform?: NodeJS.Platform;
  /** The folder of the project being worked on: nothing inside it is ever run. */
  project?: string;
  cwd?: string;
  home?: string;
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** `file` is `root` or inside it. Windows compares without case (`relative` does there). */
function within(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function runsWithNode(file: string): boolean | null {
  const ext = extname(file).toLowerCase();
  if (ext === ".exe") return false;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return true;
  if (ext) return null;
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(128);
    const n = readSync(fd, head, 0, head.length, 0);
    return /^#!.*\bnode\b/.test(head.toString("utf8", 0, n).split("\n")[0]!) ? true : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** What the npm shim `shim` starts, when that is a file of a package in the shim's own `node_modules`. */
export function npmShimTarget(shim: string, prefix: string): ShimTarget | null {
  let text: string;
  try {
    if (statSync(shim).size > 16 * 1024) return null;
    text = readFileSync(shim, "utf8");
  } catch {
    return null;
  }
  // The line npm (cmd-shim) ends with: "%dp0%\node_modules\<package>\<file>" %*   (older npm: "%~dp0\…")
  const rel = /"%(?:dp0%|~dp0)\\?([^"%\r\n]+)"[ \t]+%\*/.exec(text)?.[1];
  if (!rel) return null;
  const parts = rel.split(/[\\/]/);
  if (parts[0]?.toLowerCase() !== "node_modules" || parts.some((p) => p === "" || p === "." || p === ".." || p.includes(":"))) return null;
  const path = join(prefix, ...parts);
  if (!isFile(path)) return null;
  const script = runsWithNode(path);
  return script === null ? null : { path, script };
}

/**
 * The npm-installed program `name`, looked for in the absolute folders of `searchPath` only. A folder that is the
 * working folder, or anything that is inside the project (also through a link), is passed over.
 */
export function findNpmShim(name: string, searchPath: string, o: ShimOptions = {}): ShimTarget | null {
  if (!/^[\w.-]+$/.test(name)) return null;
  const delimiter = (o.platform ?? process.platform) === "win32" ? ";" : ":";
  const cwd = real(o.cwd ?? process.cwd());
  // The home folder (or a drive) opened as a Space is not a project: it holds the person's own programs.
  const project = o.project && !within(real(o.project), real(o.home ?? homedir())) ? real(o.project) : undefined;
  for (const dir of searchPath.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const shim = join(dir, `${name}.cmd`);
    if (!isFile(shim) || relative(cwd, real(dir)) === "") continue;
    const target = npmShimTarget(shim, dir);
    if (!target) continue;
    if (project && [dir, shim, target.path].some((p) => within(project, real(p)))) continue;
    return target;
  }
  return null;
}
