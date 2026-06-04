/**
 * Core configuration & storage paths (PLAN.md §1.1, §2.5). Source of truth is files on
 * disk; the external Space store lives under the OS app-support dir, keyed by Space id —
 * repos are referenced by path and never touched by default.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  /** Root of the external store (Tier 1). */
  home: string;
  spacesDir: string;
  profilesDir: string;
  /** WebSocket port for the state-sync/intents bridge. */
  port: number;
}

export function loadConfig(): Config {
  // COMMANDER_HOME lets dev/tests use an isolated dir instead of the real app-support path.
  const home =
    process.env.COMMANDER_HOME ??
    join(homedir(), "Library", "Application Support", "Commander");
  return {
    home,
    spacesDir: join(home, "spaces"),
    profilesDir: join(home, "profiles"),
    port: Number(process.env.COMMANDER_PORT ?? 8787),
  };
}
