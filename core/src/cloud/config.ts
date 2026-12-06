/**
 * Where the optional hosted service lives and how this build is configured for it. With no configuration (every
 * self-build) `resolveCloudConfig()` is null: every cloud feature is off and nothing touches the network.
 *
 * URL: `MELON_CLOUD_URL` (or `setCloudUrl`, handed by the shell). Build proof: `MELON_CLOUD_BUILD_KEY` +
 * `MELON_CLOUD_VERSION`, or the shell-vended `setCloudBuild` (remote/cloud.ts, which keeps the key out of process.env).
 * Only https, or http to a loopback host (a local melon-cloud), is accepted.
 */
import { cloudBuild } from "../remote/cloud.js";

export interface CloudConfig {
  /** Origin without a trailing slash. */
  baseUrl: string;
  /** The build proof; null only when `allowUnsigned` (a local melon-cloud started with MELON_CLOUD_ALLOW_UNSIGNED=1). */
  build: { version: string; key: string } | null;
  /** Sent in the User-Agent. */
  appName: string;
}

let urlOverride: string | null = null;
let unsignedOverride = false;
/** The shell hands over the service URL (its Info.plist value) so it needn't be an environment variable. */
export function setCloudUrl(url: string | null): void {
  urlOverride = url && url.trim() ? url.trim() : null;
}
/** Development only: talk to a local melon-cloud that lets unsigned clients in (MELON_CLOUD_ALLOW_UNSIGNED=1). */
export function setCloudAllowUnsigned(on: boolean): void {
  unsignedOverride = on;
}

export function normalizeBaseUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function resolveCloudConfig(env: NodeJS.ProcessEnv = process.env): CloudConfig | null {
  const baseUrl = normalizeBaseUrl(env.MELON_CLOUD_URL) ?? (env === process.env ? normalizeBaseUrl(urlOverride) : null);
  if (!baseUrl) return null;
  const build = cloudBuild(env);
  const unsigned = env.MELON_CLOUD_ALLOW_UNSIGNED === "1" || (env === process.env && unsignedOverride);
  // Unsigned is for a local melon-cloud only: never against a remote host.
  if (!build && !(unsigned && baseUrl.startsWith("http://"))) return null;
  return { baseUrl, build, appName: "Melon" };
}
