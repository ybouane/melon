/**
 * The programs the Core runs, by their full path. A bare name is looked up in the working folder too (Windows), or in
 * a relative PATH entry, and the working folder is often somebody else's repository.
 */
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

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
