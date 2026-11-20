import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Set by the single-binary build (`bun build --define MELON_BUILD_VERSION=…`); undeclared everywhere else. */
declare const MELON_BUILD_VERSION: string | undefined;

/** The Core's version: injected at packaging time (MELON_CORE_VERSION / the compiled build's define), else package.json. */
function read(): string {
  if (typeof MELON_BUILD_VERSION === "string" && MELON_BUILD_VERSION) return MELON_BUILD_VERSION;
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
