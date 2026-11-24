/**
 * Melon Server's update channel: `stable` (prod releases, the default) or `dev` (dev builds; a dev server is offered the
 * newest of dev and stable together). MELON_UPDATE_CHANNEL wins, else `melon-service config set update-channel dev`
 * (stored in the data home's config.json), else stable. Melon Cloud also accepts the old name `beta` for dev.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const UPDATE_CHANNELS = ["stable", "dev"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** A channel name as typed (`dev`, `stable`, the old `beta`), or null when it isn't one. */
export const parseChannel = (c: unknown): UpdateChannel | null => {
  const s = typeof c === "string" ? c.trim().toLowerCase() : "";
  return s === "dev" || s === "beta" ? "dev" : s === "stable" ? "stable" : null;
};

const configFile = (home: string): string => join(home, "config.json");

/** The data home's settings (`melon-service config`); {} when there are none. */
export function readConfig(home: string): Record<string, unknown> {
  try {
    const j = JSON.parse(readFileSync(configFile(home), "utf8")) as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function writeConfig(home: string, cfg: Record<string, unknown>): void {
  const f = configFile(home);
  const tmp = `${f}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, f);
}

export const hasConfig = (home: string): boolean => existsSync(configFile(home));

/** The channel this server updates from. `home` defaults to MELON_HOME (set by the CLI for every command). */
export function updateChannel(home = process.env.MELON_HOME): UpdateChannel {
  const env = parseChannel(process.env.MELON_UPDATE_CHANNEL);
  if (env) return env;
  if (home) return parseChannel(readConfig(home)["update-channel"]) ?? "stable";
  return "stable";
}
