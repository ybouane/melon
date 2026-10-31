import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The Core's version: injected at packaging time (MELON_CORE_VERSION / bundled define), else package.json. */
function read(): string {
  if (process.env.MELON_CORE_VERSION) return process.env.MELON_CORE_VERSION;
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++, dir = dirname(dir)) {
      const p = join(dir, "package.json");
      if (existsSync(p)) return (JSON.parse(readFileSync(p, "utf8")) as { version?: string }).version ?? "0.0.0";
    }
  } catch {
    /* bundled */
  }
  return "0.0.0";
}
export const CORE_VERSION = read();
export const CORE_PROTOCOL = 1; // bump on breaking shell<->Core wire changes; the shell refuses a mismatched Core
