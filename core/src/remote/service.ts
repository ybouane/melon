/**
 * Background-service management for `melon-service`:
 *   Linux    systemd USER unit (+ `loginctl enable-linger` so it outlives logout, when permitted)
 *   macOS    launchd LaunchAgent (runs in the user's login session; see docs/MELON-REMOTE.md for the boot-time variant)
 *   Windows  Windows Service via WinSW (a real SCM service host) under an explicit user identity, or a per-user
 *            Scheduled Task at logon when service credentials are not supplied
 * The service runs the stable `current/bin/melon-service` path, so an upgrade (atomic symlink flip) takes effect on the
 * next restart while identity, config, devices, projects and agent sessions (all under the DATA home) are untouched.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ServiceStatus } from "@melon/rpc-protocol";
import { entryPath, isCompiled } from "../host-runtime.js";
import { readInstance } from "./instance.js";

const exec = promisify(execFile);
const run = async (cmd: string, args: string[], timeout = 30_000): Promise<{ ok: boolean; out: string }> => {
  try {
    const r = await exec(cmd, args, { timeout, windowsHide: true });
    return { ok: true, out: `${r.stdout}${r.stderr}` };
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: `${x.stdout ?? ""}${x.stderr ?? ""}` || x.message };
  }
};

export type ServiceAction = "install" | "uninstall" | "start" | "stop" | "restart" | "status";
export const SERVICE_NAME = "melon-service";
export const LAUNCHD_LABEL = "dev.melon.service";
export const DEFAULT_SERVICE_PORT = 43117;

export interface ServiceSpec {
  /** The launcher to execute (stable path through `current`). */
  bin: string;
  /** Extra leading args when `bin` is a script path run through node (dev only). */
  prefixArgs: string[];
  home: string;
  port: number;
  logFile: string;
  user: string;
  winPassword?: string;
}

/** The launcher the service should run. Prefers the stable `current` symlink over a versioned directory. */
export function resolveLauncher(): { bin: string; prefixArgs: string[] } {
  const env = process.env.MELON_CORE_BIN;
  if (env) return { bin: env.replace(/\/versions\/[^/]+\/bin\//, "/current/bin/"), prefixArgs: [] };
  const m = /^(.*\/\.melon-service)\/versions\/[^/]+\//.exec(entryPath());
  if (m) return { bin: `${m[1]}/current/bin/melon-service`, prefixArgs: [] };
  // The single-binary build is the program itself (argv[1] is inside the executable, not a script to pass).
  if (isCompiled) return { bin: process.execPath, prefixArgs: [] };
  return { bin: process.execPath, prefixArgs: [process.argv[1] ?? ""] };
}

export function makeSpec(home: string, o: { port?: number; user?: string; winPassword?: string } = {}): ServiceSpec {
  const l = resolveLauncher();
  return {
    ...l,
    home,
    port: o.port ?? DEFAULT_SERVICE_PORT,
    logFile: join(dirname(home), "core.log"),
    user: o.user ?? userInfo().username,
    winPassword: o.winPassword,
  };
}

const serveArgs = (s: ServiceSpec): string[] => [
  ...s.prefixArgs,
  "serve",
  "--home",
  s.home,
  "--host",
  "127.0.0.1",
  "--port",
  String(s.port),
  "--managed",
  "service",
];
const xml = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sq = (v: string): string => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);

export function renderSystemdUnit(s: ServiceSpec): string {
  return `[Unit]
Description=Melon Core (remote execution environment)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${[s.bin, ...serveArgs(s)].map(sq).join(" ")}
Restart=on-failure
RestartSec=3
# Agents and terminals are children of the Core; a restart must not orphan them silently.
KillMode=control-group
TimeoutStopSec=20
Environment=MELON_HOME=${s.home}
StandardOutput=append:${s.logFile}
StandardError=append:${s.logFile}
# Privileges are not locked down: terminals and agents inherit them, and sudo, su and other setuid tools must work.
PrivateTmp=no

[Install]
WantedBy=default.target
`;
}

export function renderLaunchdPlist(s: ServiceSpec): string {
  const args = [s.bin, ...serveArgs(s)].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>MELON_HOME</key><string>${xml(s.home)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(s.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(s.logFile)}</string>
</dict>
</plist>
`;
}

/** WinSW service definition (https://github.com/winsw/winsw): a genuine SCM service host that supervises our process. */
export function renderWinswXml(s: ServiceSpec): string {
  const account = s.winPassword
    ? `  <serviceaccount>\n    <username>${xml(s.user)}</username>\n    <password>${xml(s.winPassword)}</password>\n    <allowservicelogon>true</allowservicelogon>\n  </serviceaccount>\n`
    : "";
  return `<service>
  <id>${SERVICE_NAME}</id>
  <name>Melon Core</name>
  <description>Melon remote execution environment</description>
  <executable>${xml(s.bin)}</executable>
  <arguments>${xml(serveArgs(s).join(" "))}</arguments>
  <env name="MELON_HOME" value="${xml(s.home)}"/>
  <startmode>Automatic</startmode>
  <onfailure action="restart" delay="5 sec"/>
  <stoptimeout>20 sec</stoptimeout>
  <logpath>${xml(dirname(s.logFile))}</logpath>
  <log mode="roll"/>
${account}</service>
`;
}

export function renderSchtasksArgs(s: ServiceSpec): string[] {
  const tr = `"${s.bin}" ${serveArgs(s)
    .map((a) => (a.includes(" ") ? `"${a}"` : a))
    .join(" ")}`;
  return ["/Create", "/F", "/TN", "MelonCore", "/SC", "ONLOGON", "/RL", "LIMITED", "/TR", tr];
}

const unitPath = (): string =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user", `${SERVICE_NAME}.service`);
const plistPath = (): string => join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const uid = (): number => (typeof process.getuid === "function" ? process.getuid() : 0);

export function detectManager(): ServiceStatus["manager"] {
  switch (platform()) {
    case "linux":
      return "systemd";
    case "darwin":
      return "launchd";
    case "win32":
      return "windows-service";
    default:
      return "none";
  }
}

/** Manage the service on THIS machine. `winSw` locates the WinSW executable on Windows. */
export async function localService(
  home: string,
  action: ServiceAction,
  o: { port?: number; user?: string; winPassword?: string; winSw?: string } = {},
): Promise<ServiceStatus> {
  const mgr = detectManager();
  const spec = makeSpec(home, o);
  mkdirSync(home, { recursive: true });
  if (mgr === "systemd") return systemd(action, spec);
  if (mgr === "launchd") return launchd(action, spec);
  if (mgr === "windows-service") return windows(action, spec, o.winSw);
  return { manager: "none", installed: false, running: false, detail: "no supported service manager on this platform" };
}

/** Units written before 0.9.46 set NoNewPrivileges=yes, which every terminal and agent inherits (sudo fails with
 *  "the no new privileges flag is set"). Take it out of an installed unit, keeping the rest of it as it is (its port,
 *  user and launcher). Whether the unit changed. Runs on every start/restart, so a self-update fixes older servers. */
export function stripNoNewPrivileges(unit: string): string {
  return unit
    .replace(/^# Hardening that does not interfere with a development environment\n/m, "")
    .replace(/^NoNewPrivileges=.*\n?/gm, "");
}
function dropNoNewPrivileges(): boolean {
  const path = unitPath();
  if (!existsSync(path)) return false;
  const before = readFileSync(path, "utf8");
  const after = stripNoNewPrivileges(before);
  if (after === before) return false;
  writeFileSync(path, after);
  return true;
}

async function systemd(action: ServiceAction, s: ServiceSpec): Promise<ServiceStatus> {
  const ctl = (...a: string[]) => run("systemctl", ["--user", ...a]);
  let detail: string | undefined;
  if (action === "install") {
    mkdirSync(dirname(unitPath()), { recursive: true });
    writeFileSync(unitPath(), renderSystemdUnit(s));
    await ctl("daemon-reload");
    const en = await ctl("enable", "--now", `${SERVICE_NAME}.service`);
    if (!en.ok) throw new Error(`systemctl enable failed: ${en.out.trim()}`);
    // Lingering keeps the user manager (and this service) alive after logout / across reboots without a login.
    const ln = await run("loginctl", ["enable-linger", s.user]);
    detail = ln.ok
      ? "lingering enabled: the service runs without an active login"
      : `lingering NOT enabled (${ln.out.trim().split("\n").pop()}). Ask an administrator to run: sudo loginctl enable-linger ${s.user}`;
  } else if (action === "uninstall") {
    await ctl("disable", "--now", `${SERVICE_NAME}.service`);
    rmSync(unitPath(), { force: true });
    await ctl("daemon-reload");
  } else if (action !== "status") {
    if ((action === "start" || action === "restart") && dropNoNewPrivileges()) await ctl("daemon-reload");
    const r = await ctl(action, `${SERVICE_NAME}.service`);
    if (!r.ok) throw new Error(`systemctl ${action} failed: ${r.out.trim()}`);
  }
  const act = await ctl("is-active", `${SERVICE_NAME}.service`);
  return { manager: "systemd", installed: existsSync(unitPath()), running: act.out.trim() === "active", detail };
}

async function launchd(action: ServiceAction, s: ServiceSpec): Promise<ServiceStatus> {
  const target = `gui/${uid()}`;
  const label = `${target}/${LAUNCHD_LABEL}`;
  if (action === "install") {
    mkdirSync(dirname(plistPath()), { recursive: true });
    writeFileSync(plistPath(), renderLaunchdPlist(s));
    await run("launchctl", ["bootout", label]);
    const r = await run("launchctl", ["bootstrap", target, plistPath()]);
    if (!r.ok) throw new Error(`launchctl bootstrap failed: ${r.out.trim()}`);
  } else if (action === "uninstall") {
    await run("launchctl", ["bootout", label]);
    rmSync(plistPath(), { force: true });
  } else if (action === "start") {
    const r = await run("launchctl", ["kickstart", label]);
    if (!r.ok) {
      const b = await run("launchctl", ["bootstrap", target, plistPath()]);
      if (!b.ok) throw new Error(b.out.trim());
    }
  } else if (action === "stop") {
    await run("launchctl", ["kill", "SIGTERM", label]);
  } else if (action === "restart") {
    const r = await run("launchctl", ["kickstart", "-k", label]);
    if (!r.ok) throw new Error(`launchctl kickstart failed: ${r.out.trim()}`);
  }
  const pr = await run("launchctl", ["print", label]);
  return {
    manager: "launchd",
    installed: existsSync(plistPath()),
    running: pr.ok && /state = running/.test(pr.out),
    detail:
      "LaunchAgent: runs while this user is logged in (GUI session). For start-at-boot before login, use a LaunchDaemon (see docs/MELON-REMOTE.md).",
  };
}

async function windows(action: ServiceAction, s: ServiceSpec, winSw?: string): Promise<ServiceStatus> {
  const dir = join(dirname(s.home), "service");
  const exe = join(dir, `${SERVICE_NAME}-svc.exe`);
  const haveSvc = !!winSw || existsSync(exe);
  if (haveSvc) {
    if (action === "install") {
      mkdirSync(dir, { recursive: true });
      if (winSw && winSw !== exe) writeFileSync(exe, readFileSync(winSw));
      writeFileSync(join(dir, `${SERVICE_NAME}-svc.xml`), renderWinswXml(s));
      const r = await run(exe, ["install"]);
      if (!r.ok && !/already exists/i.test(r.out))
        throw new Error(`service install failed (needs an elevated prompt): ${r.out.trim()}`);
      await run(exe, ["start"]);
    } else if (action === "uninstall") {
      await run(exe, ["stop"]);
      await run(exe, ["uninstall"]);
    } else if (action !== "status") {
      const r = await run(exe, [action]);
      if (!r.ok) throw new Error(`service ${action} failed: ${r.out.trim()}`);
    }
    const st = await run(exe, ["status"]);
    return {
      manager: "windows-service",
      installed: !/NonExistent/i.test(st.out),
      running: /^Started/im.test(st.out.trim()),
      detail: `runs as ${s.winPassword ? s.user : "the account configured in the service"}`,
    };
  }
  // No service host binary available: per-user logon task (no admin / password needed). Honest about the difference.
  const task = (a: string[]) => run("schtasks", a);
  if (action === "install") {
    const r = await task(renderSchtasksArgs(s));
    if (!r.ok) throw new Error(r.out.trim());
    await task(["/Run", "/TN", "MelonCore"]);
  } else if (action === "uninstall") {
    await task(["/End", "/TN", "MelonCore"]);
    await task(["/Delete", "/F", "/TN", "MelonCore"]);
  } else if (action === "start" || action === "restart") {
    if (action === "restart") await task(["/End", "/TN", "MelonCore"]);
    await task(["/Run", "/TN", "MelonCore"]);
  } else if (action === "stop") await task(["/End", "/TN", "MelonCore"]);
  const q = await task(["/Query", "/TN", "MelonCore", "/FO", "LIST"]);
  return {
    manager: "scheduled-task",
    installed: q.ok,
    running: /Status:\s+Running/i.test(q.out),
    detail:
      "Scheduled Task at logon (runs while this user is logged in). Supply a service host + credentials for a true Windows Service.",
  };
}

/** Is a running process described by instance.json a service? (used by `status`) */
export const instanceManagedBy = (home: string): string | undefined => readInstance(home)?.managedBy;
