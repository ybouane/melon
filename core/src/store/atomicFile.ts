/**
 * Writing a file so a crash, a full disk or a dropped process never leaves half of it: the new content goes to a
 * temporary file beside it, which is then renamed over it. And keeping a copy of a stored file that no longer parses,
 * before anything writes over it.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { logUnlessMissing, logWarn } from "../log.js";

/** In the name of every temporary file, so watchers and listings can leave them out. */
export const TEMP_MARK = ".melon-tmp-";

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

/**
 * `data` as the whole content of `path`. A symlink stays a symlink (its target is written) and the file keeps its mode.
 * Where replacing the file would change what it is (read-only, hard-linked, owned by someone else, a folder that takes
 * no new files) it is written in place, as before.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
  let target = path;
  let existing: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    target = await realpath(path);
    existing = await lstat(target);
  } catch (e) {
    if (code(e) !== "ENOENT") throw e;
    // A link to a file that isn't there yet: write through it.
    if (await lstat(path).then((s) => s.isSymbolicLink(), () => false)) return writeFile(path, data);
  }
  if (existing) {
    const writable = await access(target, constants.W_OK).then(() => true, () => false);
    const mine = process.getuid === undefined || Number(existing.uid) === process.getuid();
    if (!existing.isFile() || !writable || !mine || Number(existing.nlink) > 1) return writeFile(target, data);
  }
  const tmp = join(dirname(target), `.${basename(target).slice(0, 100)}${TEMP_MARK}${randomUUID()}`);
  let handle;
  try {
    handle = await open(tmp, "wx");
  } catch (e) {
    if (["EACCES", "EPERM", "EROFS", "ENAMETOOLONG"].includes(code(e) ?? "")) return writeFile(target, data);
    throw e;
  }
  try {
    try {
      await handle.writeFile(data);
      await handle.sync().catch(() => {}); // some network and virtual drives can't
    } finally {
      await handle.close();
    }
    if (existing) await chmod(tmp, Number(existing.mode) & 0o7777);
    try {
      await rename(tmp, target);
    } catch (e) {
      // Windows refuses to replace a file another program holds open: write it where it is.
      if (!["EPERM", "EACCES", "EBUSY"].includes(code(e) ?? "")) throw e;
      await writeFile(target, data);
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

/** A stored JSON file, or null when there is none or it can't be read. One that doesn't parse is set aside first. */
export async function readJsonFile<T>(path: string, tag: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    logUnlessMissing(tag, `${basename(path)} unreadable`, e);
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    const kept = `${path}.corrupt-${Date.now()}`;
    await rename(path, kept).then(
      () => logWarn(tag, `${basename(path)} is damaged; kept as ${basename(kept)}`, e),
      (err) => logWarn(tag, `${basename(path)} is damaged and could not be set aside`, err),
    );
    return null;
  }
}
