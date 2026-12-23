/**
 * Folders the person trusts on this computer. A folder's own files can name programs to run (git filters and hooks,
 * agent hooks and MCP servers, a language server's build scripts); Melon runs those only in a folder on this list.
 * Kept per computer (never synced): `<home>/trusted-folders.json`.
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";

const file = (home: string): string => join(home, "trusted-folders.json");

/** The name a folder is kept under: its real path here, or `ssh:<host>:<path>` for a folder on a server. */
export function folderKey(path: string, ssh?: string): string {
  if (ssh) return `ssh:${ssh}:${posix.normalize(path || "~").replace(/(.)\/+$/, "$1")}`;
  // The links of the nearest folder that exists are followed; what isn't there yet keeps its name.
  const full = resolve(path);
  const tail: string[] = [];
  for (let probe = full; ; probe = dirname(probe)) {
    try {
      return join(realpathSync.native(probe), ...tail);
    } catch {
      if (dirname(probe) === probe) return full;
      tail.unshift(basename(probe));
    }
  }
}

function read(home: string): string[] {
  try {
    const list = JSON.parse(readFileSync(file(home), "utf8")) as unknown;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && !!x) : [];
  } catch {
    return [];
  }
}

/** Whether `path` is a trusted folder, or inside one. */
export function isTrustedFolder(home: string, path: string, ssh?: string): boolean {
  if (!path) return false;
  const key = folderKey(path, ssh);
  const s = ssh ? "/" : sep;
  return read(home).some((t) => key === t || key.startsWith(t.endsWith(s) ? t : t + s));
}

export function setTrustedFolder(home: string, path: string, ssh: string | undefined, trusted: boolean): void {
  const key = folderKey(path, ssh);
  const list = read(home).filter((t) => t !== key);
  if (trusted) list.push(key);
  mkdirSync(home, { recursive: true });
  const tmp = `${file(home)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
  renameSync(tmp, file(home));
}
