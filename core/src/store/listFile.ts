/**
 * A small list kept as a JSON file (profiles, a Space's tasks): changes run one after another, so two at once both
 * count; the file is replaced whole; and one that got damaged is read from its copy and set aside, never saved over.
 */
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { logWarn } from "../log.js";

export class ListFile<T extends { id: string }> {
  private changes: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  /** What's in `file`: null when there is no such file, "damaged" when it's there and isn't a list. */
  private async read(file: string): Promise<T[] | null | "damaged"> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e; // not ours to read just now: neither empty nor damaged
    }
    try {
      const all = JSON.parse(raw) as T[];
      if (Array.isArray(all) && all.every((x) => x && typeof x.id === "string")) return all;
    } catch {
      /* not JSON */
    }
    return "damaged";
  }

  /** The list, from its copy when the file is damaged or gone. */
  async list(): Promise<T[]> {
    const main = await this.read(this.file);
    if (main !== "damaged" && main !== null) return main;
    const copy = await this.read(`${this.file}.bak`);
    if (main === "damaged")
      logWarn("store", `${basename(this.file)} is damaged${Array.isArray(copy) ? ": using its copy" : ""}`, "");
    return Array.isArray(copy) ? copy : [];
  }

  /** Runs `change` on the list as it is after every earlier change. `list: null` leaves the file alone. */
  change<R>(change: (all: T[]) => Promise<{ list: T[] | null; result: R }>): Promise<R> {
    const run = this.changes.then(async () => {
      const was = await this.read(this.file);
      const { list, result } = await change(await this.list());
      if (!list) return result;
      // What's in a damaged file may still be worth something: kept beside the new one.
      if (was === "damaged") await rename(this.file, `${this.file}.damaged-${Date.now()}`);
      const body = JSON.stringify(list, null, 2);
      for (const to of [this.file, `${this.file}.bak`]) {
        const tmp = `${to}.${randomUUID()}.tmp`;
        await writeFile(tmp, body);
        await rename(tmp, to);
      }
      return result;
    });
    this.changes = run.catch(() => undefined);
    return run;
  }
}
