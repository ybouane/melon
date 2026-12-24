/**
 * After `pnpm install`: node-pty's prebuilt `spawn-helper` comes out of the package without its execute bit, and on macOS
 * no terminal starts without it ("posix_spawnp failed"). The packaged app does the same in package-core.mjs.
 */
import { chmodSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const prebuilds = join(dirname(fileURLToPath(import.meta.url)), "../core/node_modules/node-pty/prebuilds");
if (existsSync(prebuilds))
  for (const target of readdirSync(prebuilds)) {
    const helper = join(prebuilds, target, "spawn-helper");
    if (existsSync(helper)) chmodSync(helper, 0o755);
  }
