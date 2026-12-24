/**
 * A Melon Server updating ITSELF to a signed release (`melon-service update`, and the `remote.selfUpdate` RPC a client
 * calls over its session — typically through the Quick Tunnel — instead of reaching the host over SSH).
 *
 * The same checks as every other install path: the release entry's Ed25519 signature is verified here against the
 * release key built into this server (never trusted because a client or a feed said so), the download's size and
 * SHA-256 must match the signed entry, the unpacked tree must match its manifest, and the new version must actually run
 * on this machine (`verify`) before it becomes `current` for good — otherwise it is rolled back at once. Then the server
 * moves onto it: an installed service is restarted by its service manager, a temporary (ephemeral) server starts the
 * new version in its place with the same arguments, and a server started by hand keeps running until its owner
 * restarts it.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { RpcError } from "@melon/rpc-protocol";
import { CORE_VERSION } from "../version.js";
import { isBun } from "../host-runtime.js";
import { compareVersions, downloadRuntime, isReleaseVersion, latestRuntime, releasedRuntime, type ReleasedRuntime } from "./releases.js";
import { installArtifact } from "./updater.js";
import { parseChannel, updateChannel } from "./channel.js";
import { baseArch, flavorOf, flavoredArch } from "./target.js";

/** The release build this machine runs: what the installed runtime was built as (its manifest names e.g. x64-musl or
 *  x64-glibc217), else what fits this CPU and C library. */
export async function runtimeArch(): Promise<string> {
  const { installRoot } = await import("./manifest.js");
  const root = installRoot();
  if (root) {
    try {
      const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as { arch?: string };
      if (m.arch) return m.arch;
    } catch {
      /* no manifest: a development checkout */
    }
  }
  const { localLibc, runtimeArchFor } = await import("./target.js");
  const flavor = isBun ? "bun" : "node";
  const t = runtimeArchFor(platform(), arch(), localLibc(), "this machine", flavor);
  return flavoredArch(t.ok ? t.arch : arch(), flavor);
}

/**
 * The just-installed version (`dir`, already `current`) must run here, not just unpack: a single Bun binary this CPU or
 * kernel can't run is rolled back at once, so the service never restarts into it. Returns why it failed, or null.
 */
export async function checkInstalled(root: string, dir: string): Promise<string | null> {
  try {
    await promisify(execFile)(join(dir, "bin", platform() === "win32" ? "melon-service.cmd" : "melon-service"), ["verify"], {
      timeout: 120_000,
      env: { ...process.env, MELON_CORE_BIN: "" },
    });
    return null;
  } catch (e) {
    const { rollback } = await import("./updater.js");
    rollback(root);
    const err = e as { stderr?: string; code?: number | string; signal?: string; message: string };
    return (err.stderr?.trim().split("\n").slice(-2).join(" ") || err.signal || err.message).slice(0, 300);
  }
}

/** The install root (`~/.melon-service`) for a data home, the way `melon-service update` finds it. */
export const installRootFor = (home: string, fallback: string): string =>
  dirname(home).endsWith(".melon-service") || existsSync(join(dirname(home), "versions")) ? dirname(home) : fallback;

export interface InstalledRelease {
  version: string;
  arch: string;
  dir: string;
  changed: boolean;
}

/**
 * Download, verify and activate the release of `want` (or the newest on `channel`) for this machine. The single binary's
 * Node build is used when the binary can't run here, while one is released. Throws with a short reason on any failure;
 * the running version is kept in every failure case.
 */
export async function installRelease(
  root: string,
  o: { version?: string; channel?: string; feed?: string; allowOlder?: boolean; onProgress?: (m: string) => void } = {},
): Promise<InstalledRelease> {
  const os = platform() === "win32" ? "windows" : platform();
  const log = o.onProgress ?? (() => {});
  let target = await runtimeArch();
  const channel = o.channel ?? updateChannel();
  const find = (a: string) => (o.version ? releasedRuntime(o.version, os, a, o.feed) : latestRuntime(os, a, channel, o.feed));
  let r: ReleasedRuntime | null = await find(target);
  // A host on the Node build (the single binary didn't run here) moves to the single binary once no Node build of the
  // release exists any more.
  if (!r && flavorOf(target) === "node") r = await find((target = baseArch(target)));
  if (!r) throw new RpcError("not_found", o.version ? `melon-service ${o.version} isn't released for ${os}/${target}` : `no release for ${os}/${target}`);
  // The newest release is never older than what runs here: a feed that says so is stale, or replaying an old release.
  if (!o.version && !o.allowOlder && isReleaseVersion(CORE_VERSION) && compareVersions(r.version, CORE_VERSION) < 0)
    throw new RpcError("unavailable", `the release feed offers ${r.version}, older than ${CORE_VERSION}; kept the current version`);
  log(`downloading melon-service ${r.version} (${os}/${r.arch})`);
  let done = await installArtifact(root, await downloadRuntime(r, join(root, "cache")), r);
  log("checking that it runs here");
  let broken = done.changed ? await checkInstalled(root, done.dir) : null;
  if (broken && flavorOf(r.arch) === "bun") {
    const node = await releasedRuntime(r.version, os, flavoredArch(r.arch, "node"), o.feed).catch(() => null);
    if (node) {
      log(`the single binary doesn't run here (${broken}); installing its Node build`);
      r = node;
      done = await installArtifact(root, await downloadRuntime(r, join(root, "cache")), r);
      broken = done.changed ? await checkInstalled(root, done.dir) : null;
    }
  }
  if (broken) throw new RpcError("internal", `melon-service ${r.version} (${r.arch}) doesn't run here, kept the current version: ${broken}`, { kind: "install-failed" });
  return { version: r.version, arch: r.arch, dir: done.dir, changed: done.changed };
}

// ── `remote.selfUpdate`: the update a client asks for over its session ──────────────────────────────────────────

/** How this process was started (`melon-service serve …`), so a temporary server can start its successor the same way. */
export interface ServeArgs {
  managed: "service" | "ephemeral" | "foreground";
  home: string;
  host?: string;
  launchedBy?: string;
  idleExitMin?: number;
}
let serveArgs: ServeArgs | null = null;
export const setServeArgs = (a: ServeArgs | null): void => {
  serveArgs = a;
};

export interface SelfUpdateResult {
  /** `current`: already on that version (or newer). `restarting`: installed; this server restarts onto it right after
   *  answering. `deferred`: installed; the restart waits while agent turns run (ask again later). `manual`: installed;
   *  this server was started by hand, so its owner restarts it. */
  state: "current" | "restarting" | "deferred" | "manual";
  version: string;
  running: string;
  busy?: number;
}

let inflight: Promise<SelfUpdateResult> | null = null;

/** Whether clients may update this server over a session (`MELON_SELF_UPDATE=0` turns it off). */
export const selfUpdateEnabled = (): boolean => process.env.MELON_SELF_UPDATE !== "0";

/** Validate a client-supplied feed origin: https, or plain http on loopback (development). */
const okFeed = (f: unknown): string | undefined => {
  if (typeof f !== "string" || !f) return undefined;
  if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(f)) throw new RpcError("invalid_params", "feed must be an https URL");
  return f.replace(/\/+$/, "");
};

/**
 * Install `version` (or, without one, the newest release on `channel`, else on this server's own update channel) and
 * move onto it. `busy()` counts agent turns in flight (the restart waits for zero, as the SSH path does); `stop()` shuts
 * this process down gracefully (dispose, flush scrollback, exit).
 */
export function selfUpdate(
  p: { version?: unknown; feed?: unknown; channel?: unknown },
  o: { busy: () => number; stop: () => void; log?: (m: string) => void },
): Promise<SelfUpdateResult> {
  const version = typeof p?.version === "string" && p.version ? p.version : undefined;
  if (version !== undefined && !isReleaseVersion(version)) throw new RpcError("invalid_params", "version must be a Melon release version");
  const channel = p?.channel === undefined || p.channel === null ? updateChannel() : parseChannel(p.channel);
  if (!channel) throw new RpcError("invalid_params", "channel must be stable or dev");
  const feed = okFeed(p?.feed);
  if (!selfUpdateEnabled()) throw new RpcError("unavailable", "updates over a session are turned off on this server", { kind: "no-self-update" });
  if (inflight) return inflight;
  inflight = (async (): Promise<SelfUpdateResult> => {
    if (version && isReleaseVersion(CORE_VERSION) && compareVersions(CORE_VERSION, version) >= 0) return { state: "current", version: CORE_VERSION, running: CORE_VERSION };
    const a = serveArgs;
    if (!a || platform() === "win32") throw new RpcError("unavailable", "this Melon Server can't update itself (update it over SSH or with its installer)", { kind: "no-self-update" });
    const root = installRootFor(a.home, "");
    if (!root || !existsSync(join(root, "current"))) throw new RpcError("unavailable", "this Melon Server isn't a melon-service install; update it over SSH", { kind: "no-self-update" });
    if (!version) {
      // The newest on the channel, unless this server already runs it (or something newer).
      const latest = await latestRuntime(platform() === "win32" ? "windows" : platform(), await runtimeArch(), channel, feed).catch(() => null);
      if (latest && isReleaseVersion(CORE_VERSION) && compareVersions(CORE_VERSION, latest.version) >= 0)
        return { state: "current", version: CORE_VERSION, running: CORE_VERSION };
    }
    const got = await installRelease(root, { version, channel, feed, onProgress: o.log });
    const busy = o.busy();
    if (a.managed === "foreground") return { state: "manual", version: got.version, running: CORE_VERSION };
    const bin = join(root, "current", "bin", "melon-service");
    if (!existsSync(bin)) throw new RpcError("internal", "the new version has no bin/melon-service");
    if (busy > 0) {
      // The server moves over by itself as soon as its agent turns are done: a client that stays connected (a tunnel
      // link lasts for days) would otherwise never ask again, and this server would keep running the old version.
      whenIdle(o.busy, () => {
        o.log?.("agent turns are done: restarting onto the installed update");
        restartOnto(bin, a, root, o.stop);
      });
      return { state: "deferred", version: got.version, running: CORE_VERSION, busy };
    }
    // Answer first; the restart begins a moment later (the client expects the drop that follows).
    setTimeout(() => restartOnto(bin, a, root, o.stop), 400).unref?.();
    return { state: "restarting", version: got.version, running: CORE_VERSION };
  })().finally(() => (inflight = null));
  return inflight;
}

/** While an installed update waits for agent turns to end: checked every IDLE_CHECK_MS, it restarts after two quiet
 *  checks in a row (a turn that ends and a queued one that starts right after it don't look idle). */
export const IDLE_CHECK_MS = 15_000;
let idleWatch: ReturnType<typeof setInterval> | null = null;
/** Run `then` once `busy()` has read zero on two checks in a row (one pending wait at a time). */
export function whenIdle(busy: () => number, then: () => void, everyMs = IDLE_CHECK_MS): void {
  if (idleWatch) return;
  let quiet = 0;
  idleWatch = setInterval(() => {
    quiet = busy() > 0 ? 0 : quiet + 1;
    if (quiet < 2) return;
    clearInterval(idleWatch!);
    idleWatch = null;
    then();
  }, everyMs);
  idleWatch.unref?.();
}

const sq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Hand over to the installed version: the service manager restarts the service; a temporary server starts its
 *  successor (same data home, same launcher, same idle timeout) once this process has exited. */
function restartOnto(bin: string, a: ServeArgs, root: string, stop: () => void): void {
  const home = sq(a.home);
  const script =
    a.managed === "service"
      ? // The same steps the SSH path runs: restart the unit; reinstall it first if it still points at an old layout.
        `sleep 1; ${sq(bin)} service restart --home ${home} >/dev/null 2>&1 || { ${sq(bin)} service install --home ${home} >/dev/null 2>&1; ${sq(bin)} service restart --home ${home} >/dev/null 2>&1; }`
      : [
          `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done`,
          `LOG=${sq(join(root, "core.log"))}`,
          `echo "--- ${bin} serve $(date) (self-update)" >> "$LOG"`,
          `exec ${sq(bin)} serve --home ${home}${a.host ? ` --host ${sq(a.host)}` : ""} --port 0 --ephemeral${a.launchedBy ? ` --launched-by ${sq(a.launchedBy)}` : ""}${a.idleExitMin ? ` --idle-exit-min ${a.idleExitMin}` : ""} >> "$LOG" 2>&1 < /dev/null`,
        ].join("\n");
  const env: NodeJS.ProcessEnv = { ...process.env, MELON_CORE_BIN: "" };
  delete env.MELON_SOCK;
  const child = spawn("sh", ["-c", script], { detached: true, stdio: "ignore", env });
  child.unref();
  // A service is stopped by its manager; a temporary server stops itself so its successor can take over.
  if (a.managed !== "service") stop();
}
