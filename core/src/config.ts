/**
 * Core configuration & storage paths. Source of truth is files on
 * disk; the external Space store lives under the OS app-support dir, keyed by Space id —
 * repos are referenced by path and never touched by default.
 */
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { logWarn } from "./log.js";
import { defaultHome } from "./platform.js";

export interface Config {
  /** Root of the external store (Tier 1). */
  home: string;
  spacesDir: string;
  profilesDir: string;
  /** WebSocket port for the state-sync/intents bridge. */
  port: number;
}

/** Melon's data (Spaces, notes, terminal history, agents' files) is this person's alone: on Linux a new folder is
 *  usually readable by everyone on the computer. */
export function keepPrivate(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform === "win32" || (statSync(home).mode & 0o077) === 0) return;
  try {
    chmodSync(home, 0o700);
  } catch (e) {
    logWarn("config", `couldn't make ${home} private`, e); // someone else's folder, or a disk without permissions
  }
}

export function loadConfig(): Config {
  // MELON_HOME lets dev/tests use an isolated dir instead of the real app-support path.
  const home = process.env.MELON_HOME ?? defaultHome();
  return {
    home,
    spacesDir: join(home, "spaces"),
    profilesDir: join(home, "profiles"),
    port: Number(process.env.MELON_PORT ?? 8787),
  };
}
