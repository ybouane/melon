/**
 * Melon's own updates on Windows and Linux (the Mac app has its own, in Swift). Same trust model: the feed only says what exists;
 * a release installs only if its Ed25519 signature over `melon|<version>|windows|<arch>|<sha256>` verifies against the
 * pinned release key and the download matches that sha256 and size. The new program is unpacked beside the running one
 * and swapped in by a helper after Melon quits (or on "Restart to Update"): a PowerShell script started through the Task
 * Scheduler on Windows, a shell script started in its own session on Linux. A Linux install made by a package (the .deb)
 * is left to its package manager: the feed is still read, to say a newer Melon exists, but nothing is downloaded.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { verifyMessage } from "../remote/crypto.js";
import { compareVersions, isReleaseVersion, isSecureFeedUrl, RELEASE_PUBKEY } from "../remote/updater.js";

const exec = promisify(execFile);

export interface Release {
  version: string;
  notes?: string;
  publishedAt?: number;
  critical?: boolean;
  url: string;
  size: number;
  sha256: string;
  sig: string;
}

export type Phase = "unavailable" | "idle" | "checking" | "downloading" | "verifying" | "ready" | "error";

export interface UpdateStatus {
  phase: Phase;
  current: string;
  channel: string;
  release?: Release;
  /** 0 to 1 while downloading. */
  progress?: number;
  checkedAt?: number;
  error?: string;
  /** The swap helper could not install a downloaded release (it runs after Melon has quit, so it tells the next run). */
  failure?: string;
  /** Why updates are off (no feed, no key, a folder Melon cannot write to). */
  reason?: string;
  /** Linux package installs: what to run to update, since the package manager owns the files. The feed is only read. */
  managed?: string;
  autoDownload: boolean;
}

export interface UpdaterOptions {
  /** The folder the program runs from (chrome.exe or chrome, version.txt). */
  appDir: string;
  /** Where settings live (auto-download choice). */
  home: string;
  feed?: string;
  channel?: string;
  pubkey?: string;
  os?: string;
  arch?: string;
  /** The process whose exit lets the swap happen. */
  parentPid?: number;
  fetchImpl?: typeof fetch;
  /** The AppImage file Melon is running from (set by the AppImage runtime): updates replace that file, not a folder. */
  appImage?: string;
  /** What a package manager install says about updating itself; replaced in tests. */
  packageHint?: (appDir: string) => string | undefined;
  /** Starts the swap helper; replaced in tests. */
  launch?: (script: string, job: string) => void;
  onChange?: (s: UpdateStatus) => void;
}

const isWindows = () => process.platform === "win32";
/** The program's file name in a release: chrome.exe, or chrome on Linux. */
const exeFor = (os: string) => (os === "windows" ? "chrome.exe" : "chrome");

/** For a program a package manager put there (dpkg), the line that says how it updates; otherwise undefined. */
export function packageManagerHint(appDir: string, run: typeof spawnSync = spawnSync): string | undefined {
  if (isWindows() || !/^\/(opt|usr)\//.test(appDir)) return undefined;
  const r = run("dpkg-query", ["-S", join(appDir, "chrome")], { encoding: "utf8" });
  if (r.status === 0 && /^melon[:,]/.test(String(r.stdout))) {
    return "Melon was installed with your package manager, so it updates there: sudo apt update && sudo apt install --only-upgrade melon. (If apt finds nothing newer, add Melon's repository first: melon.surf/install-linux.)";
  }
  const q = run("rpm", ["-qf", join(appDir, "chrome")], { encoding: "utf8" });
  if (q.status === 0 && /^melon-\d/.test(String(q.stdout))) {
    return "Melon was installed with your package manager, so it updates there: sudo dnf upgrade melon. (If dnf finds nothing newer, add Melon's repository first: melon.surf/install-linux.)";
  }
  return undefined;
}

export const releaseMessage = (r: Pick<Release, "version" | "sha256">, os: string, arch: string) =>
  `melon|${r.version}|${os}|${arch}|${r.sha256.toLowerCase()}`;

export function readFeedConfig(appDir: string): { feed?: string; channel?: string } {
  try {
    const j = JSON.parse(readFileSync(join(appDir, "update.json"), "utf8")) as { feed?: string; channel?: string };
    return { feed: typeof j.feed === "string" ? j.feed : undefined, channel: typeof j.channel === "string" ? j.channel : undefined };
  } catch {
    return {};
  }
}

export function readCurrentVersion(appDir: string): string {
  try {
    return readFileSync(join(appDir, "version.txt"), "utf8").trim();
  } catch {
    return "";
  }
}

async function matches(file: string, r: Release): Promise<boolean> {
  try {
    if (r.size && statSync(file).size !== r.size) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest("hex") === r.sha256.toLowerCase();
  } catch {
    return false;
  }
}

/** The folder with the program (chrome.exe, or chrome on Linux) in an unpacked update: the stage itself, or its single top-level folder. */
export function programRoot(stage: string, exe = "chrome.exe"): string | null {
  if (existsSync(join(stage, exe))) return stage;
  const dirs = readdirSync(stage, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const d of dirs) if (existsSync(join(stage, d.name, exe))) return join(stage, d.name);
  return null;
}

export class Updater {
  private status: UpdateStatus;
  private timer?: NodeJS.Timeout;
  private busy = false;
  private readonly settingsFile: string;
  private readonly o: Required<Pick<UpdaterOptions, "os" | "arch" | "pubkey" | "fetchImpl">> & UpdaterOptions;

  constructor(opts: UpdaterOptions) {
    const cfg = readFeedConfig(opts.appDir);
    this.o = {
      ...opts,
      feed: (opts.feed ?? cfg.feed)?.replace(/\/+$/, ""),
      channel: opts.channel ?? cfg.channel ?? "stable",
      os: opts.os ?? (isWindows() ? "windows" : "linux"),
      arch: opts.arch ?? (process.arch === "arm64" ? "arm64" : "x64"),
      pubkey: opts.pubkey ?? RELEASE_PUBKEY,
      fetchImpl: opts.fetchImpl ?? fetch,
      appImage: opts.appImage ?? (process.env.MELON_PACKAGE === "appimage" && process.env.APPIMAGE ? process.env.APPIMAGE : undefined),
    };
    this.settingsFile = join(opts.home, "update-settings.json");
    const current = readCurrentVersion(opts.appDir);
    const reason = this.unavailable(current);
    const managed = reason ? undefined : (opts.packageHint ?? packageManagerHint)(opts.appDir);
    this.status = {
      phase: reason ? "unavailable" : "idle",
      managed,
      current,
      channel: this.o.channel!,
      reason: reason ?? undefined,
      autoDownload: this.readAuto(),
    };
    if (!reason) this.afterSwap(current);
  }

  /** The record a swap helper leaves when it could not install. */
  private get failureFile(): string {
    return join(this.o.home, "update-failed.json");
  }

  private failedVersion?: string;

  /** At start: says what a failed swap left behind, and removes downloads this version has caught up with. */
  private afterSwap(current: string): void {
    try {
      // (PowerShell's UTF8 begins with a byte order mark.) Only a version and one of two reasons are taken from it.
      const f = JSON.parse(readFileSync(this.failureFile, "utf8").replace(/^\uFEFF/, "")) as { version?: unknown; reason?: unknown };
      const v = typeof f.version === "string" ? f.version : "";
      if (!isReleaseVersion(v) || compareVersions(v, current) <= 0) rmSync(this.failureFile, { force: true });
      else {
        this.failedVersion = v;
        this.status.failure =
          f.reason === "in-use"
            ? `Melon ${v} couldn't be installed because another program is using Melon's folder (${this.o.appDir}). Close what has a file or folder open there, then choose Restart to Update.`
            : `Melon ${v} couldn't be installed. ${join(this.o.home, "update.log")} says why.`;
      }
    } catch {
      /* no failure to tell */
    }
    this.sweep((v) => compareVersions(v, current) <= 0);
  }

  /** Removes what updates left beside the program (only Melon's own names, only the versions `old` picks). */
  private sweep(old: (version: string) => boolean, packagesOnly = false): void {
    const parent = dirname(this.o.appDir);
    try {
      for (const name of readdirSync(parent)) {
        const m = /^\.Melon-update-(.+?)(-program)?(\.pkg)?$/.exec(name);
        if (m && isReleaseVersion(m[1]) && (!packagesOnly || m[3]) && old(m[1])) rmSync(join(parent, name), { recursive: true, force: true });
      }
    } catch {
      /* not ours to list, or something holds it: next time */
    }
  }

  private unavailable(current: string): string | null {
    if (!this.o.feed || !isSecureFeedUrl(this.o.feed)) return "This build of Melon isn't set up for updates.";
    if (!this.o.pubkey) return "This build has no release key.";
    if (!isReleaseVersion(current)) return "This build has no version.";
    return null;
  }

  private readAuto(): boolean {
    try {
      return (JSON.parse(readFileSync(this.settingsFile, "utf8")) as { autoDownload?: boolean }).autoDownload !== false;
    } catch {
      return true;
    }
  }

  get state(): UpdateStatus {
    return this.status;
  }

  setAutoDownload(on: boolean): UpdateStatus {
    mkdirSync(this.o.home, { recursive: true });
    writeFileSync(this.settingsFile, JSON.stringify({ autoDownload: on }));
    return this.set({ autoDownload: on });
  }

  private set(patch: Partial<UpdateStatus>): UpdateStatus {
    this.status = { ...this.status, ...patch };
    this.o.onChange?.(this.status);
    return this.status;
  }

  /** Checks 15 s after start, then hourly. */
  start(first = 15_000, every = 3_600_000): void {
    if (this.status.phase === "unavailable") return;
    const tick = () => void this.check().catch(() => {});
    setTimeout(tick, first).unref();
    this.timer = setInterval(tick, every);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async fetchLatest(): Promise<Release | null> {
    const q = new URLSearchParams({ version: this.status.current, os: this.o.os, arch: this.o.arch, channel: this.o.channel! });
    // An AppImage updates to the AppImage of the new release (a whole file), not to the tarball's program folder.
    if (this.o.appImage) q.set("format", "appimage");
    const res = await this.o.fetchImpl(`${this.o.feed}/v1/updates/melon?${q}`, {
      headers: { accept: "application/json", "user-agent": `Melon/${this.status.current} (${this.o.os === "windows" ? "Windows" : "Linux"})` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`The update check failed (HTTP ${res.status}).`);
    const r = ((await res.json()) as { update?: Release | null }).update;
    if (!r) return null;
    if (!isReleaseVersion(r.version) || compareVersions(r.version, this.status.current) <= 0) return null;
    return r;
  }

  /** Looks for a newer release; downloads it in the background when that is on. */
  async check(): Promise<UpdateStatus> {
    if (this.status.phase === "unavailable" || this.busy) return this.status;
    if (this.status.phase === "ready") return this.status;
    this.busy = true;
    try {
      this.set({ phase: "checking", error: undefined });
      const release = await this.fetchLatest();
      // A newer release than the one that failed: that message is about something no longer offered.
      const stale = release && this.failedVersion && release.version !== this.failedVersion;
      this.set({ phase: "idle", release: release ?? undefined, checkedAt: Date.now(), ...(stale ? { failure: undefined } : {}) });
      // A package manager owns the files: Melon only says a newer one exists.
      if (release && this.status.autoDownload && !this.status.managed) await this.download(release);
    } catch (e) {
      this.set({ phase: "error", error: (e as Error).message });
    } finally {
      this.busy = false;
    }
    return this.status;
  }

  /** Downloads, verifies and unpacks `release` beside the program. */
  async download(r: Release): Promise<void> {
    if (this.status.managed) throw new Error(this.status.managed);
    if (!isSecureFeedUrl(r.url)) throw new Error("The update link isn't secure.");
    if (!r.sig || !verifyMessage(this.o.pubkey, releaseMessage(r, this.o.os, this.o.arch), r.sig)) {
      throw new Error(`Melon ${r.version} isn't signed with Melon's release key, so it wasn't downloaded.`);
    }
    if (this.o.appImage) return this.downloadAppImage(r, this.o.appImage);
    const parent = dirname(this.o.appDir);
    const stage = join(parent, `.Melon-update-${r.version}`);
    const zip = `${stage}.pkg`;
    const exe = exeFor(this.o.os);
    try {
      mkdirSync(parent, { recursive: true });
      writeFileSync(join(parent, ".melon-write-test"), "");
      rmSync(join(parent, ".melon-write-test"), { force: true });
    } catch {
      throw new Error(`Melon can't replace itself in ${parent}. Install it in a folder you own.`);
    }
    this.sweep((v) => v !== r.version, true);
    try {
      await this.fetchVerified(r, zip);
      rmSync(stage, { recursive: true, force: true });
      mkdirSync(stage, { recursive: true });
      await exec("tar", ["-xf", zip, "-C", stage], { windowsHide: true });
      const root = programRoot(stage, exe);
      if (!root) throw new Error(`The download isn't Melon ${r.version}.`);
      if (readCurrentVersion(root) !== r.version) throw new Error(`The download isn't Melon ${r.version}.`);
      // Whatever sits in the stage's top folder is what runs after the swap.
      if (root !== stage) {
        const inner = join(parent, `.Melon-update-${r.version}-program`);
        rmSync(inner, { recursive: true, force: true });
        renameSync(root, inner);
        rmSync(stage, { recursive: true, force: true });
        renameSync(inner, stage);
      }
      // The package stays until the new version runs: a swap that fails is tried again without downloading.
      this.set({ phase: "ready" });
      this.armSwap(stage, false);
    } catch (e) {
      rmSync(stage, { recursive: true, force: true });
      rmSync(zip, { force: true });
      throw e;
    }
  }

  /**
   * Leaves in `file` the download of `r`, which the caller has checked is signed. A file already there is used only if
   * its size and sha256 (the signed one) still match; what was unpacked from it before is never used again.
   */
  private async fetchVerified(r: Release, file: string, mode?: number): Promise<void> {
    if (existsSync(file)) {
      this.set({ phase: "verifying", progress: undefined, release: r });
      if (await matches(file, r)) return;
      rmSync(file, { force: true });
    }
    this.set({ phase: "downloading", progress: 0, release: r });
    const res = await this.o.fetchImpl(r.url, { signal: AbortSignal.timeout(30 * 60_000) });
    if (!res.ok || !res.body) throw new Error(`The download failed (HTTP ${res.status}).`);
    let got = 0;
    const total = r.size || Number(res.headers.get("content-length")) || 0;
    const hash = createHash("sha256");
    const counted = Readable.fromWeb(res.body as never);
    counted.on("data", (c: Buffer) => {
      got += c.length;
      hash.update(c);
      if (total) this.set({ progress: Math.min(1, got / total) });
    });
    await pipeline(counted, createWriteStream(file, mode ? { mode } : {}));
    this.set({ phase: "verifying", progress: undefined });
    if (r.size && got !== r.size) throw new Error("The download was incomplete. It will be fetched again.");
    if (hash.digest("hex") !== r.sha256.toLowerCase()) throw new Error(`The download of Melon ${r.version} was damaged. It will be fetched again.`);
  }

  /** An AppImage's update: the new AppImage is downloaded and checked beside the old one, and put in its place when Melon quits. */
  private async downloadAppImage(r: Release, target: string): Promise<void> {
    const dir = dirname(target);
    const part = `${target}.melon-update`;
    try {
      writeFileSync(join(dir, ".melon-write-test"), "");
      rmSync(join(dir, ".melon-write-test"), { force: true });
    } catch {
      throw new Error(`Melon can't replace itself in ${dir}. Move the AppImage to a folder you own.`);
    }
    try {
      await this.fetchVerified(r, part, 0o755);
      chmodSync(part, 0o755);
      this.set({ phase: "ready" });
      this.armSwap(part, false, target, r.sha256.toLowerCase());
    } catch (e) {
      rmSync(part, { force: true });
      throw e;
    }
  }

  private swapFlag?: string;
  private staged?: string;

  /** Starts the helper that waits for Melon to quit and then swaps the folders; `restart` also reopens Melon. */
  private armSwap(stage: string, restart: boolean, appImage?: string, sha256?: string): void {
    this.staged = stage;
    mkdirSync(this.o.home, { recursive: true });
    this.swapFlag = join(this.o.home, "update-restart.flag");
    rmSync(this.swapFlag, { force: true });
    if (restart) writeFileSync(this.swapFlag, "1");
    const parent = this.o.parentPid ?? process.ppid;
    const version = this.status.release?.version ?? "";
    if (this.o.os === "windows") {
      const script = join(this.o.home, "apply-update.ps1");
      writeFileSync(script, APPLY_SCRIPT);
      const job = join(this.o.home, "update-job.json");
      writeFileSync(job, JSON.stringify({ parent, app: this.o.appDir, stage, flag: this.swapFlag, version }));
      (this.o.launch ?? launchDetached)(script, job);
      return;
    }
    const script = join(this.o.home, "apply-update.sh");
    writeFileSync(script, appImage ? APPLY_APPIMAGE_SH : APPLY_SCRIPT_SH, { mode: 0o755 });
    const job = join(this.o.home, "update-job.sh");
    // The browser's own command line, so a restart opens it the way it was opened (its profile and Core folders included).
    let argv: string[] = [];
    try {
      // The shell hands its command line over (MELON_LAUNCH_ARGS, JSON): Chromium rewrites its own /proc/<pid>/cmdline with spaces.
      const given = process.env.MELON_LAUNCH_ARGS ? (JSON.parse(process.env.MELON_LAUNCH_ARGS) as unknown) : null;
      argv = Array.isArray(given) ? given.filter((a): a is string => typeof a === "string") : readFileSync(`/proc/${parent}/cmdline`, "utf8").split("\0").filter(Boolean).slice(1);
    } catch {
      /* not readable: it reopens with no arguments */
    }
    writeFileSync(job, shellJob({ PARENT: String(parent), APP: this.o.appDir, STAGE: stage, FLAG: this.swapFlag, VERSION: version, ...(appImage ? { TARGET: appImage, SHA256: sha256 ?? "" } : {}) }, argv));
    (this.o.launch ?? launchDetachedLinux)(script, job);
  }

  /** The update is staged; it is installed when Melon quits. `restart` makes the helper open Melon again after. */
  apply(restart: boolean): UpdateStatus {
    if (this.status.phase !== "ready") throw new Error("There is no update ready.");
    // Windows: the helper's task can have been ended since it was started (it may wait for days). Start it again;
    // the Task Scheduler leaves one that is still waiting alone.
    if (this.o.os === "windows" && this.staged && existsSync(this.staged)) this.armSwap(this.staged, restart);
    else if (restart && this.swapFlag) writeFileSync(this.swapFlag, "1");
    return this.status;
  }

  /** Whether a staged update has been left in place (a swap that did not happen). */
  stageExists(version: string): boolean {
    return existsSync(join(dirname(this.o.appDir), `.Melon-update-${version}`)) && statSync(dirname(this.o.appDir)).isDirectory();
  }
}

/**
 * Melon's Core runs in a job that ends with the program, and so would anything it starts. The Task Scheduler starts the
 * helper instead, which puts it outside that job (and, unlike a second PowerShell, is quick enough to finish before Melon quits).
 */
function launchDetached(script: string, job: string): void {
  const win = (p: string) => p.replace(/\//g, "\\");
  const task = "MelonApplyUpdate";
  const run = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${win(script)}" -Job "${win(job)}"`;
  const log = join(dirname(script), "update-launch.log");
  const sh = (args: string[]) => {
    const r = spawnSync("schtasks.exe", args, { windowsHide: true, encoding: "utf8" });
    appendFileSync(log, `schtasks ${args[0]}: ${r.status} ${(r.stdout + r.stderr).trim()}\n`);
    return r.status === 0;
  };
  if (sh(["/Create", "/TN", task, "/TR", run, "/SC", "ONCE", "/ST", "00:00", "/F"])) sh(["/Run", "/TN", task]);
}

const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** The job file the Linux helper sources: its values and the browser's arguments, quoted for the shell. */
export function shellJob(vars: Record<string, string>, args: string[]): string {
  return Object.entries(vars).map(([k, v]) => `${k}=${quote(v)}\n`).join("") + `ARGS=(${args.map(quote).join(" ")})\n`;
}

/**
 * Melon's Core ends with the program, and so would a helper left in its process group. The helper gets a session of its own
 * (setsid) and the browser's environment without the variables the shell sets for its Core.
 */
function launchDetachedLinux(script: string, job: string): void {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^MELON_(SOCK|EXIT_WITH_PARENT|APP_DIR|LOG_FILE|BLOCKLIST_FILE|ADBLOCK_FILE|CLOUD_.*|SHOT_DIR|LAUNCH_ARGS)$/.test(k)) delete env[k];
  const child = spawn("setsid", ["bash", script, job], { detached: true, stdio: "ignore", env });
  child.on("error", (e) => appendFileSync(join(dirname(script), "update-launch.log"), `setsid: ${e.message}\n`));
  child.unref();
}

/** Waits for the program to be gone (its main process and everything running from its folder), swaps the staged folder in keeping the old one until the new one is in place, reopens Melon if asked. */
export const APPLY_SCRIPT_SH = `#!/bin/bash
. "$1"
LOG="$(dirname "$FLAG")/update.log"
note() { echo "$(date -Is) $*" >> "$LOG"; }
FAILED="$(dirname "$FLAG")/update-failed.json"
# "Restart to Update" closed Melon: it is opened again, also to say that the update failed.
reopen() {
  [ -f "$FLAG" ] || return 0
  rm -f "$FLAG"
  [ -x "$APP/chrome" ] && cd "$(dirname "$APP")" && nohup "$APP/chrome" "\${ARGS[@]}" >/dev/null 2>&1 </dev/null &
}
failed() { printf '{"version":"%s","reason":"other"}' "$VERSION" > "$FAILED"; note "$1"; reopen; }
note "waiting for $PARENT"
while true; do
  alive=0
  [ -d "/proc/$PARENT" ] && alive=1
  if [ $alive = 0 ]; then
    for p in /proc/[0-9]*; do
      exe=$(readlink "$p/exe" 2>/dev/null) || continue
      case "$exe" in "$APP"/*) alive=1; break ;; esac
    done
  fi
  [ $alive = 0 ] && break
  sleep 1
done
[ -x "$STAGE/chrome" ] || { note "staged update is gone"; exit 1; }
OLD="$APP.old"
rm -rf "$OLD"
mv "$APP" "$OLD" || { failed "could not move the program aside"; exit 1; }
if ! mv "$STAGE" "$APP"; then mv "$OLD" "$APP"; failed "could not move the update in"; exit 1; fi
rm -f "$FAILED"
note "installed $VERSION"
rm -rf "$OLD"
reopen
`;

/** The AppImage's version of that: the new AppImage file replaces the old one (renamed over it, so the running copy is unaffected until it quits). */
export const APPLY_APPIMAGE_SH = `#!/bin/bash
. "$1"
LOG="$(dirname "$FLAG")/update.log"
note() { echo "$(date -Is) $*" >> "$LOG"; }
FAILED="$(dirname "$FLAG")/update-failed.json"
# "Restart to Update" closed Melon: it is opened again, also to say that the update failed.
reopen() {
  [ -f "$FLAG" ] || return 0
  rm -f "$FLAG"
  [ -x "$TARGET" ] && cd "$(dirname "$TARGET")" && nohup "$TARGET" "\${ARGS[@]}" >/dev/null 2>&1 </dev/null &
}
failed() { printf '{"version":"%s","reason":"other"}' "$VERSION" > "$FAILED"; note "$1"; reopen; }
note "waiting for $PARENT"
while true; do
  alive=0
  [ -d "/proc/$PARENT" ] && alive=1
  if [ $alive = 0 ]; then
    for p in /proc/[0-9]*; do
      exe=$(readlink "$p/exe" 2>/dev/null) || continue
      case "$exe" in "$APP"/*) alive=1; break ;; esac
    done
  fi
  [ $alive = 0 ] && break
  sleep 1
done
[ -x "$STAGE" ] || { note "staged update is gone"; exit 1; }
# It has waited beside the AppImage since it was checked: the same checksum again before it replaces the program.
if [ "$(sha256sum < "$STAGE" | cut -d' ' -f1)" = "$SHA256" ]; then
  mv -f "$STAGE" "$TARGET" || { failed "could not replace the AppImage"; exit 1; }
  rm -f "$FAILED"
  note "installed $VERSION"
else
  note "the staged update changed since it was checked: not installed"
  rm -f "$STAGE"
fi
reopen
`;

/** Waits for the running program to be gone, swaps the staged folder in (keeping the old one until the new one is in place), reopens Melon if asked. */
export const APPLY_SCRIPT = `param([string]$Job)
$ErrorActionPreference = 'Stop'
$j = Get-Content -Raw $Job | ConvertFrom-Json
$Parent = [int]$j.parent; $App = $j.app; $Stage = $j.stage; $Flag = $j.flag; $Version = $j.version
$log = Join-Path (Split-Path $Flag) 'update.log'
function Note($m) { "$(Get-Date -Format s) $m" | Add-Content $log }
Note "waiting for $Parent"
# How Melon was started (its profile and Core folders), read while it still runs: it is reopened the same way.
$cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$Parent" -ErrorAction SilentlyContinue).CommandLine
$launch = if ($cmd) { ($cmd -replace '^\\s*("[^"]*"|\\S+)\\s*', '').Trim() } else { '' }
# A helper started again as Melon quits can be too late to read it: what an earlier one read for the same process.
$saved = Join-Path (Split-Path $Flag) 'update-launch-args.json'
if ($cmd) { @{ parent = $Parent; launch = $launch } | ConvertTo-Json -Compress | Set-Content -LiteralPath $saved -Encoding UTF8 }
elseif (Test-Path -LiteralPath $saved) {
  $s = Get-Content -Raw -LiteralPath $saved | ConvertFrom-Json
  if ($s.parent -eq $Parent) { $launch = $s.launch }
}
$failed = Join-Path (Split-Path $Flag) 'update-failed.json'
$reason = 'other'
# A folder that something has open (a file, or a program's working folder) can't be renamed. It may let go shortly.
function Move-Folder($from, $leaf) {
  for ($i = 1; ; $i++) {
    try { Rename-Item -LiteralPath $from -NewName $leaf; return }
    catch { if ($i -ge 30) { throw }; Start-Sleep -Seconds 1 }
  }
}
function Reopen {
  if (-not (Test-Path $Flag)) { return }
  Remove-Item $Flag -Force
  $start = @{ FilePath = (Join-Path $App 'chrome.exe'); WorkingDirectory = $env:USERPROFILE }
  if ($launch) { $start.ArgumentList = $launch }
  Start-Process @start
}
try {
  # The program is gone when its main process and every helper running from its folder have ended.
  while ($true) {
    $main = Get-Process -Id $Parent -ErrorAction SilentlyContinue
    $kids = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith("$App\\", [StringComparison]::OrdinalIgnoreCase) }
    if (-not $main -and -not $kids) { break }
    Start-Sleep -Seconds 2
  }
  if (-not (Test-Path (Join-Path $Stage 'chrome.exe'))) { Note 'staged update is gone'; exit 1 }
  $old = "$App.old"
  if (Test-Path $old) { Remove-Item -Recurse -Force $old }
  $reason = 'in-use'
  Move-Folder $App (Split-Path $old -Leaf)
  $reason = 'other'
  try { Move-Folder $Stage (Split-Path $App -Leaf) }
  catch { Move-Folder $old (Split-Path $App -Leaf); throw }
  Note "installed $Version"
  Remove-Item -LiteralPath $failed -Force -ErrorAction SilentlyContinue
  schtasks.exe /Delete /TN MelonApplyUpdate /F | Out-Null
  Remove-Item -Recurse -Force $old -ErrorAction SilentlyContinue
  Reopen
} catch {
  Note "update failed: $_"
  @{ version = $Version; reason = $reason } | ConvertTo-Json -Compress | Set-Content -LiteralPath $failed -Encoding ASCII
  # "Restart to Update" closed Melon: open it again, as it was, to say what happened.
  if (Test-Path (Join-Path $App 'chrome.exe')) { Reopen }
  exit 1
}
`;
