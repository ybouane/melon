/**
 * Finding Google's `agy`, as T3 Code does: a compatible one on PATH first, else the copy Melon downloaded from Google's
 * release manifest (SHA-512 checked). Release URL rules ported from T3 Code's antigravityCliRelease.ts
 * (MIT, Copyright (c) 2026 T3 Tools Inc.).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { envPath } from "../util.js";

export const ANTIGRAVITY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
/** `agy acp` 1.5.1 offers every model to every ACP client; older runtimes allowlist editors. */
export const ANTIGRAVITY_MIN_VERSION = "1.5.1";

export interface AntigravityRelease {
  version: string;
  url: string;
  sha512: string;
  format: "tar.gz" | "executable";
}

export function antigravityTarget(platform: NodeJS.Platform, arch: string, musl = false): string | null {
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) return null;
  const os = platform === "win32" ? "windows" : platform;
  return `${os}_${arch === "x64" ? "amd64" : arch}${platform === "linux" && musl ? "_musl" : ""}`;
}

export function parseAntigravityRelease(value: unknown, platform: NodeJS.Platform, arch: string, musl = false): AntigravityRelease | null {
  const m = (value ?? {}) as { version?: unknown; url?: unknown; sha512?: unknown };
  if (typeof m.version !== "string" || !/^\d+\.\d+\.\d+$/.test(m.version)) return null;
  if (typeof m.url !== "string" || typeof m.sha512 !== "string" || !/^[a-f0-9]{128}$/i.test(m.sha512)) return null;
  if (!antigravityTarget(platform, arch, musl)) return null;
  const os = platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "linux";
  const cpu = arch === "x64" ? "x64" : "arm64";
  const suffix = platform === "linux" && musl ? "_musl" : "";
  const folder = `${platform === "win32" ? "windows" : platform}-${arch === "arm64" ? "arm" : "x64"}${suffix ? "-musl" : ""}`;
  const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${m.version}-`;
  const rest = m.url.startsWith(prefix) ? m.url.slice(prefix.length) : "";
  const extension = platform === "win32" ? "exe" : "tar.gz";
  if (!/^\d+\//.test(rest) || rest.replace(/^\d+\//, "") !== `${folder}/cli_${os}_${cpu}${suffix}.${extension}`) return null;
  return { version: m.version, url: m.url, sha512: m.sha512.toLowerCase(), format: platform === "win32" ? "executable" : "tar.gz" };
}

export function versionAtLeast(version: string, min = ANTIGRAVITY_MIN_VERSION): boolean {
  const parts = (v: string) => (/(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1) ?? []).map(Number);
  const a = parts(version);
  const b = parts(min);
  if (!a.length) return true; // unreadable: the handshake still checks it
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

const run = (command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 20_000, env }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}` }));
  });

export interface AntigravityBinary {
  path: string;
  version?: string;
  source: "path" | "managed";
  /** False: too old to serve third-party clients (`agy update`). */
  compatible: boolean;
}

const EXE = process.platform === "win32" ? "agy.exe" : "agy";

function pathCandidates(env: NodeJS.ProcessEnv): string[] {
  const dirs = envPath(env).split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  const extra = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  return [...new Set([...dirs, ...extra])].map((d) => join(d, EXE)).filter((p) => existsSync(p));
}

const managedRoot = (dir: string) => join(dir, "runtime");

function managedBinary(dir: string): { path: string; version: string } | null {
  try {
    const { version, path } = JSON.parse(readFileSync(join(managedRoot(dir), "current.json"), "utf8")) as { version: string; path: string };
    return existsSync(path) ? { path, version } : null;
  } catch {
    return null;
  }
}

/** @param dir Melon's Antigravity folder. @param override a binary path set by hand (MELON_AGY). */
export async function findAntigravity(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<AntigravityBinary | null> {
  if (env.MELON_AGY) return existsSync(env.MELON_AGY) ? { path: env.MELON_AGY, source: "path", compatible: true } : null;
  let old: AntigravityBinary | null = null;
  for (const path of pathCandidates(env)) {
    // The Antigravity app and IDE install their own `agy`-named launchers inside app bundles.
    if (/\.app\//.test(realpathSync(path))) continue;
    const v = await run(path, ["--version"], env);
    const version = /\d+\.\d+\.\d+/.exec(v.out)?.[0];
    const found: AntigravityBinary = { path, source: "path", compatible: version ? versionAtLeast(version) : true, ...(version ? { version } : {}) };
    if (found.compatible) return found;
    old ??= found;
  }
  const managed = managedBinary(dir);
  if (managed) return { ...managed, source: "managed", compatible: versionAtLeast(managed.version) };
  return old;
}

export interface InstallOptions {
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
}

const isMusl = () => process.platform === "linux" && !(process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime;

/** Downloads Google's runtime into Melon's folder. Only ever on the person's request. */
export async function installAntigravity(dir: string, o: InstallOptions = {}): Promise<{ path: string; version: string }> {
  const get = o.fetch ?? fetch;
  const platform = o.platform ?? process.platform;
  const arch = o.arch ?? process.arch;
  const musl = o.platform ? false : isMusl();
  const target = antigravityTarget(platform, arch, musl);
  if (!target) throw new Error(`Google doesn't publish an Antigravity runtime for ${platform}-${arch}.`);
  const manifest = await get(`${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`, { signal: AbortSignal.timeout(20_000) });
  if (!manifest.ok) throw new Error(`Google's release list answered ${manifest.status}.`);
  const release = parseAntigravityRelease(await manifest.json(), platform, arch, musl);
  if (!release) throw new Error("Google's release list wasn't in the expected form.");
  const response = await get(release.url, { signal: AbortSignal.timeout(10 * 60_000), redirect: "error" });
  if (!response.ok) throw new Error(`The download answered ${response.status}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha512").update(bytes).digest("hex") !== release.sha512) throw new Error("The download didn't match Google's checksum.");

  const root = managedRoot(dir);
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, ".download-"));
  try {
    let binary: string;
    if (release.format === "executable") {
      binary = join(work, "agy.exe");
      writeFileSync(binary, bytes);
    } else {
      const archive = join(work, basename(release.url));
      writeFileSync(archive, bytes);
      const out = join(work, "out");
      mkdirSync(out);
      if (!(await run("tar", ["-xzf", archive, "-C", out])).ok) throw new Error("The download couldn't be unpacked.");
      const name = readdirSync(out).find((f) => f === "antigravity" || f === "agy");
      if (!name) throw new Error("The download has no Antigravity executable.");
      binary = join(out, name);
      chmodSync(binary, 0o755);
    }
    const from = release.format === "executable" ? work : join(work, "out");
    const dest = join(root, release.version);
    rmSync(dest, { recursive: true, force: true });
    const path = join(dest, basename(binary));
    renameSync(from, dest);
    writeFileSync(join(root, "current.json"), JSON.stringify({ version: release.version, path }));
    return { path, version: release.version };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
