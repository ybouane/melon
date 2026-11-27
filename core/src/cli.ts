#!/usr/bin/env node
/**
 * `melon-service` — the standalone Core. The same code runs as the desktop-managed child (index.ts) or, through this
 * entry point, as a persistent service on any machine:
 *
 *   melon-service serve [--home DIR] [--host 127.0.0.1] [--port N] [--tls] [--managed service|ephemeral|foreground]
 *   melon-service service install|uninstall|start|stop|restart|status
 *   melon-service pair [--json] [--ttl SEC] [--bind DEVICE_PUBKEY] [--scopes a,b] [--url-base URL]
 *   melon-service auth devices|revoke <id>|rotate|bootstrap
 *   melon-service connect login|register|run|status|logout      (optional Melon Connect)
 *   melon-service connect relay login|register|run|pair|status|logout|unregister   (Melon Cloud relay)
 *   melon-service update [--version V] [--channel C] [--check] | --from DIR [--allow-unsigned] | --rollback
 *   melon-service doctor [--json]      melon-service status [--json]      melon-service stop --only-ephemeral --launched-by ID
 *   melon-service mcp [--client NAME]  (the MCP stdio bridge to this machine's Core, docs/AGENT-SESSIONS.md §14)
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statfsSync } from "node:fs";
import { homedir, arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { RpcError, REMOTE_MIN_PROTOCOL_VERSION, REMOTE_PROTOCOL_VERSION, type Scope } from "@melon/rpc-protocol";
import QRCode from "qrcode";
import { CORE_VERSION } from "./version.js";
import { isBun, isCompiled, runtimeLabel } from "./host-runtime.js";

type Args = { _: string[]; flags: Record<string, string | true> };

function parse(argv: string[]): Args {
  const a: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      if (eq > 0) a.flags[t.slice(2, eq)] = t.slice(eq + 1);
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) a.flags[t.slice(2)] = argv[++i]!;
      else a.flags[t.slice(2)] = true;
    } else a._.push(t);
  }
  return a;
}
const str = (a: Args, k: string): string | undefined =>
  typeof a.flags[k] === "string" ? (a.flags[k] as string) : undefined;
const defaultHome = (): string =>
  process.env.MELON_HOME ??
  (existsSync(join(homedir(), ".melon-service"))
    ? join(homedir(), ".melon-service", "data")
    : join(homedir(), ".melon-service", "data"));
const out = (j: boolean, human: string, data: unknown): void => console.log(j ? JSON.stringify(data) : human);

/**
 * The Linux launcher puts the runtime's own libraries (musl builds: libstdc++, libgcc_s) on LD_LIBRARY_PATH so its
 * Node can start. Take that back out right away: terminals, agents and git started by this Core must see the host's
 * environment, not ours.
 */
function restoreLibraryPath(): void {
  if (!process.env.MELON_RUNTIME_LIB) return;
  const saved = process.env.MELON_SAVED_LD_LIBRARY_PATH;
  if (saved) process.env.LD_LIBRARY_PATH = saved;
  else delete process.env.LD_LIBRARY_PATH;
  delete process.env.MELON_SAVED_LD_LIBRARY_PATH;
  delete process.env.MELON_RUNTIME_LIB;
}

/**
 * Load what the server needs the way it will: a too-old glibc / missing library / unsupported CPU or kernel shows up
 * now, while installing, instead of later. The Node build loads its native addons; the single-binary (Bun) build
 * opens a real terminal and checks its JS ChaCha20-Poly1305, the two things it does differently from Node.
 */
async function nativeAddonProblems(root: string): Promise<string[]> {
  const problems: string[] = [];
  try {
    const { openSqlite } = await import("./remote/db.js");
    openSqlite(":memory:").close();
  } catch (e) {
    problems.push(`node:sqlite: ${(e as Error).message}`);
  }
  if (isBun) {
    problems.push(...(await bunRuntimeProblems()));
    return problems;
  }
  const { createRequire } = await import("node:module");
  const req = createRequire(join(root, "app", "package.json"));
  const tryLoad = (name: string, use: (m: any) => void): void => {
    let m: unknown;
    try {
      m = req(name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND" && !String((e as Error).message).includes(".node")) return; // not shipped
      problems.push(`${name}: ${(e as Error).message}`);
      return;
    }
    try {
      use(m);
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
    }
  };
  tryLoad("node-pty", () => undefined);
  return problems;
}

/**
 * Bun build: the AEAD round-trips, and a terminal really opens and exits with its code. A terminal that can't open is
 * only a warning (stderr): it is usually the host's PTY setup (e.g. glibc 2.17's grantpt in a user namespace), which
 * the Node build couldn't use either, and the rest of the server still works.
 */
async function bunRuntimeProblems(): Promise<string[]> {
  const problems: string[] = [];
  try {
    const { chachaOpen, chachaSeal } = await import("./secure/aead.js");
    const k = Buffer.alloc(32, 7);
    const n = Buffer.alloc(12, 1);
    const ct = chachaSeal(k, n, Buffer.from("aad"), Buffer.from("melon"));
    if (chachaOpen(k, n, Buffer.from("aad"), ct).toString() !== "melon") problems.push("chacha20-poly1305: round trip failed");
  } catch (e) {
    problems.push(`chacha20-poly1305: ${(e as Error).message}`);
  }
  if (platform() === "win32") return problems;
  try {
    const pty = await import("./modules/bun-pty.js");
    if (!pty.available()) throw new Error("this Bun has no Bun.Terminal");
    const { tmpdir } = await import("node:os");
    const code = await new Promise<number>((resolve, reject) => {
      const t = pty.spawn("/bin/sh", ["-c", "exit 7"], { cols: 80, rows: 24, cwd: tmpdir(), env: { PATH: "/usr/bin:/bin" } });
      const timer = setTimeout(() => reject(new Error("a test terminal didn't exit within 10 s")), 10_000);
      t.onExit((e) => {
        clearTimeout(timer);
        resolve(e.exitCode);
      });
    });
    if (code !== 7) console.error(`warning: terminals: a test terminal exited with ${code}, expected 7`);
  } catch (e) {
    console.error(`warning: terminals: ${(e as Error).message}`);
  }
  return problems;
}

const runtimeArch = async (): Promise<string> => (await import("./remote/selfUpdate.js")).runtimeArch();
const checkInstalled = async (root: string, dir: string): Promise<string | null> => (await import("./remote/selfUpdate.js")).checkInstalled(root, dir);

async function main(): Promise<number> {
  restoreLibraryPath();
  // The MCP stdio bridge (docs/AGENT-SESSIONS.md §14.1): stdout is the protocol, so nothing else may print first.
  if (process.argv[2] === "mcp") {
    await (await import("./agents/mcp/bridge.js")).runBridge(process.argv.slice(3));
    return 0;
  }
  const args = parse(process.argv.slice(2));
  const cmd = args._[0] ?? (args.flags["version"] ? "version" : "help");
  const json = !!args.flags["json"];
  const home = str(args, "home") ?? defaultHome();
  process.env.MELON_HOME = home;
  mkdirSync(home, { recursive: true, mode: 0o700 });

  switch (cmd) {
    case "version":
      console.log(CORE_VERSION);
      return 0;

    case "serve":
      return serve(args, home);

    case "status": {
      const { readInstance } = await import("./remote/instance.js");
      const { localService } = await import("./remote/service.js");
      const inst = readInstance(home);
      const service = await localService(home, "status").catch(() => ({
        manager: "none" as const,
        installed: false,
        running: false,
      }));
      // Agent turns in flight in the running Core (written by it; ignored when it names another process).
      let busy = 0;
      try {
        const b = JSON.parse(readFileSync(join(home, "environment", "busy.json"), "utf8")) as { turns?: number; pid?: number };
        if (inst && b.pid === inst.pid) busy = Number(b.turns) || 0;
      } catch {
        /* none recorded */
      }
      const st = {
        installed: true,
        version: CORE_VERSION,
        running: !!inst,
        busy,
        instance: inst
          ? { ...inst, protocol: { version: REMOTE_PROTOCOL_VERSION, min: REMOTE_MIN_PROTOCOL_VERSION } }
          : undefined,
        service,
      };
      out(
        json,
        `melon-service ${CORE_VERSION}: ${inst ? `running on ${inst.host}:${inst.port} (${inst.managedBy}, pid ${inst.pid})` : "not running"}; service: ${service.installed ? (service.running ? "running" : "installed") : "not installed"}`,
        st,
      );
      return 0;
    }

    case "stop": {
      const { readInstance } = await import("./remote/instance.js");
      const inst = readInstance(home);
      if (!inst) {
        console.log("not running");
        return 0;
      }
      if (args.flags["only-ephemeral"]) {
        // Safety rail: never stop an installed service or a foreground process on a client's say-so.
        if (inst.managedBy !== "ephemeral" || inst.launchedBy !== str(args, "launched-by")) {
          console.error("refused: not a temporary Core launched by that client");
          return 3;
        }
      }
      process.kill(inst.pid, "SIGTERM");
      console.log("stopped");
      return 0;
    }

    case "service": {
      const action = args._[1] as "install" | "uninstall" | "start" | "stop" | "restart" | "status" | undefined;
      if (!action || !["install", "uninstall", "start", "stop", "restart", "status"].includes(action)) {
        console.error("usage: melon-service service install|uninstall|start|stop|restart|status");
        return 2;
      }
      const { localService } = await import("./remote/service.js");
      try {
        const r = await localService(home, action, {
          port: str(args, "port") ? Number(str(args, "port")) : undefined,
          user: str(args, "user"),
          winPassword: str(args, "password"),
          winSw: str(args, "winsw"),
        });
        out(
          json,
          `${r.manager}: ${r.installed ? "installed" : "not installed"}, ${r.running ? "running" : "stopped"}${r.detail ? `\n${r.detail}` : ""}`,
          r,
        );
        return 0;
      } catch (e) {
        console.error((e as Error).message);
        return 1;
      }
    }

    case "pair":
      return pair(args, home, json);
    case "auth":
      return auth(args, home, json);

    case "tunnel":
      return tunnel(args, home, json);

    case "update":
      return update(args, home, json);

    case "config":
      return config(args, home, json);

    case "verify": {
      const { installRoot, verifyManifest } = await import("./remote/manifest.js");
      const root = installRoot();
      if (!root) {
        console.log("development checkout: nothing to verify");
        return 0;
      }
      const r = verifyManifest(root);
      if (!r.ok) {
        console.error(`integrity check FAILED:\n${r.problems.slice(0, 10).join("\n")}`);
        return 1;
      }
      const native = await nativeAddonProblems(root);
      if (native.length) {
        console.error(`native modules can't load on this system:\n${native.join("\n")}`);
        return 1;
      }
      console.log(`ok (${r.checked} files verified, version ${r.manifest?.version})`);
      return 0;
    }

    case "doctor":
      return doctor(home, json);

    default:
      console.log(
        `melon-service ${CORE_VERSION}\n\nCommands: serve · service · pair · auth · tunnel · update · config · doctor · status · stop · verify\nRun with --home DIR to choose the data directory (default ~/.melon-service/data).`,
      );
      return cmd === "help" ? 0 : 2;
  }
}

async function serve(args: Args, home: string): Promise<number> {
  const { boot } = await import("./index.js");
  // One forgotten error handler must not take the server down: every connected device drops, and the restart comes
  // back on a new tunnel address (a folder watcher's ELOOP killed it). A system error (a file that can't be
  // read, a symlink loop, too many open files) is logged and the server carries on; anything else still ends it, so
  // the service manager restarts it clean.
  process.on("unhandledRejection", (reason) => {
    console.error("[melon-service] unhandled rejection:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
  });
  process.on("uncaughtException", (err) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (typeof code === "string" && /^E[A-Z]+$/.test(code)) {
      console.error(`[melon-service] ignored a ${code} error nothing handled:`, err.message);
      return;
    }
    console.error("[melon-service] uncaught exception:", err?.stack ?? err);
    process.exit(1);
  });
  (await import("./secrets-store.js")).pinSecretKeyFromEnv();
  (await import("./remote/cloud.js")).pinCloudBuildFromEnv();
  const managed = (str(args, "managed") ?? (args.flags["ephemeral"] ? "ephemeral" : "foreground")) as
    "service" | "ephemeral" | "foreground";
  const host = str(args, "host") ?? process.env.MELON_BIND ?? "127.0.0.1";
  const port = Number(str(args, "port") ?? process.env.MELON_PORT ?? 0);
  // Bound to loopback by default: Quick Tunnels and SSH forwards reach it there. `--host 0.0.0.0` (or `tunnel` settings'
  // direct access) is fine too: every session is end-to-end encrypted and authenticated, so there is no TLS to configure.
  // How this process was started: a temporary server that updates itself (`remote.selfUpdate`) starts its successor so.
  (await import("./remote/selfUpdate.js")).setServeArgs({
    managed,
    home,
    ...(str(args, "host") ? { host: str(args, "host") } : {}),
    ...(str(args, "launched-by") ? { launchedBy: str(args, "launched-by") } : {}),
    ...(Number(str(args, "idle-exit-min")) > 0 ? { idleExitMin: Number(str(args, "idle-exit-min")) } : {}),
  });
  const r = await boot({
    noLocalListener: true,
    remote: { host, port, managedBy: managed, launchedBy: str(args, "launched-by") },
  });
  const s = r.remote?.server;
  if (!s) {
    console.error("remote server failed to start");
    return 1;
  }
  console.log(
    `[melon-service] ${CORE_VERSION} server ${r.remote!.identity.serverId} listening on ${s.host}:${s.port} (${managed}); ready`,
  );
  // Idle-exit for TEMPORARY processes only: a Core Melon started on demand cleans itself up when nobody is using it
  // (no clients, no running agents, no live terminals). Services and foreground runs never self-terminate.
  const idleMin = Number(str(args, "idle-exit-min") ?? 0);
  if (managed === "ephemeral" && idleMin > 0) {
    const ctx = r.remote!.ctx;
    let idleSince = Date.now();
    setInterval(() => {
      const active =
        s.connectionCount() > 0 ||
        ctx.runtime.listTerminals().length > 0 ||
        [...ctx.runtime.agentRuns.values()].some(
          (x) => x.state === "thinking" || x.state === "running" || x.state === "waiting",
        );
      if (active) idleSince = Date.now();
      else if (Date.now() - idleSince > idleMin * 60_000) {
        console.log("[melon-service] idle; exiting");
        void r.stop().finally(() => process.exit(0));
      }
    }, 30_000).unref();
  }
  await new Promise(() => {}); // run until signalled (boot() installs SIGINT/SIGTERM handlers that dispose and exit)
  return 0;
}

async function openAuthority(home: string) {
  const { openDb } = await import("./remote/db.js");
  const { loadOrCreateIdentity } = await import("./remote/identity.js");
  const { AuditLog } = await import("./remote/audit.js");
  const { DeviceAuthority } = await import("./remote/authority.js");
  const db = openDb(home);
  const identity = loadOrCreateIdentity(home);
  return { db, identity, authority: new DeviceAuthority({ db, audit: new AuditLog(home) }) };
}

/**
 * `melon-service pair [--new-device] [--bind KEY] [--scopes a,b] [--ttl SEC] [--json]` — a single-use invitation (QR + link).
 * Run in a shell ON the server, this is administrative enrollment: `--new-device` makes it pre-approved (the device is
 * authorized as soon as it proves the invitation; this is how SSH bootstrap enrolls a desktop, and how you get back in
 * when every device is lost). Without it, the new device waits for an authorized device to approve it.
 */
async function pair(args: Args, home: string, json: boolean): Promise<number> {
  const { db, identity, authority } = await openAuthority(home);
  const admin = !!args.flags["new-device"];
  const scopes = (str(args, "scopes")?.split(",").filter(Boolean) as Scope[] | undefined) ?? (admin ? (["*"] as Scope[]) : undefined);
  const inv = authority.createInvitation({
    ttlSec: Number(str(args, "ttl") ?? 600),
    scopes,
    preApproved: admin,
    boundKey: str(args, "bind"),
    label: str(args, "label") ?? (admin ? "admin-cli" : "cli"),
    createdBy: admin ? "admin-cli" : "cli",
  });
  const { loadEndpointState } = await import("./remote/endpoint.js");
  const urls = loadEndpointState(home).urls.map((u) => u.url);
  const q = new URLSearchParams({ v: "2", s: identity.serverId, k: identity.file.publicKey, i: inv.id, c: inv.secret.toString("base64url"), n: identity.file.name });
  for (const u of urls) q.append("u", u);
  const link = `melon://pair?${q.toString()}`;
  if (json)
    console.log(
      JSON.stringify({
        environmentId: identity.file.environmentId,
        serverId: identity.serverId,
        edPub: identity.file.publicKey,
        fingerprint: identity.displayFingerprint,
        name: identity.file.name,
        id: inv.id,
        secret: inv.secret.toString("base64url"),
        expiresAt: inv.expiresAt,
        preApproved: inv.preApproved,
        link,
      }),
    );
  else {
    console.log(`Server ${identity.file.name} — ${identity.displayFingerprint}`);
    console.log(`${admin ? "Enrollment" : "Pairing"} link (single use, expires ${new Date(inv.expiresAt).toLocaleTimeString()}):\n${link}\n`);
    console.log(await QRCode.toString(link, { type: "terminal", small: true }));
    if (!urls.length) console.log("This server has no public address yet. Turn the tunnel on (melon-service tunnel on) or use 'Add SSH host' in Melon.");
    if (!admin) console.log("The new device will wait until an authorized device approves it.");
  }
  db.close();
  return 0;
}

/** `melon-service tunnel on|off|status [--direct on|off] [--port-mapping on|off]`: the running server applies it within a
 *  couple of seconds. Direct access follows the tunnel unless `--direct` says otherwise. */
async function tunnel(args: Args, home: string, json: boolean): Promise<number> {
  const sub = args._[1] ?? "status";
  const { existsSync: ex, readFileSync: rd, writeFileSync: wr, renameSync: mv, mkdirSync: mk } = await import("node:fs");
  const f = join(home, "environment", "remote.json");
  let cur: Record<string, unknown> = {};
  try {
    if (ex(f)) cur = JSON.parse(rd(f, "utf8"));
  } catch {
    cur = {};
  }
  if (sub === "on" || sub === "off") {
    cur.tunnel = sub === "on";
    // Direct access follows the tunnel unless chosen here; port mapping is off unless turned on.
    const d = str(args, "direct");
    if (d === "on" || d === "off") cur.directChoice = d === "on";
    const pm = str(args, "port-mapping");
    if (pm === "on" || pm === "off") cur.portMapping = pm === "on";
    mk(join(home, "environment"), { recursive: true, mode: 0o700 });
    wr(`${f}.tmp`, JSON.stringify(cur), { mode: 0o600 });
    mv(`${f}.tmp`, f);
  } else if (sub !== "status") {
    console.error("usage: melon-service tunnel on|off|status [--direct on|off] [--port-mapping on|off]");
    return 2;
  }
  const { loadEndpointState } = await import("./remote/endpoint.js");
  const ep = loadEndpointState(home);
  const { RemoteRuntime } = await import("./remote/runtime.js");
  const eff = RemoteRuntime.effective(cur);
  out(json, `tunnel ${eff.tunnel ? "on" : "off"}${eff.direct ? ", direct access on" : ""}${eff.portMapping ? ", router port mapping on" : ""}; addresses: ${ep.urls.map((u) => u.url).join(", ") || "none yet"} (generation ${ep.generation})`, { settings: cur, endpoint: ep });
  return 0;
}

async function auth(args: Args, home: string, json: boolean): Promise<number> {
  const sub = args._[1];
  if (sub === "reset") {
    // An explicit, destructive act: a NEW server identity. Every client sees a different server and must re-verify.
    if (!args.flags["yes"]) {
      console.error("This replaces the server's identity: every paired device must pair again. Re-run with --yes to confirm.");
      return 2;
    }
    const { resetIdentity } = await import("./remote/identity.js");
    const i = resetIdentity(home);
    console.log(`new server identity ${i.serverId} (${i.displayFingerprint})`);
    return 0;
  }
  const { db, authority, identity } = await openAuthority(home);
  try {
    if (sub === "devices") {
      const d = authority.list();
      out(
        json,
        d.length
          ? d.map((x) => `${x.deviceId}  ${x.name}  ${x.platform ?? ""}  ${x.fingerprint}  ${x.revokedAt ? "REVOKED" : "active"}  ${x.basis ?? ""}  approved by ${x.approvedBy ?? "?"}  last seen ${new Date(x.lastSeenAt).toISOString()}`).join("\n")
          : "no devices authorized",
        d,
      );
    } else if (sub === "revoke" && args._[2]) {
      authority.revoke(args._[2], "admin-cli");
      console.log("revoked (the running server closes its sessions within seconds)");
    } else if (sub === "refresh") {
      // Run by a device through its own SSH login (docs/ACCOUNT-ACCESS.md §4): it still holds credentials to this host.
      const key = str(args, "bind");
      if (!key) {
        console.error("usage: melon-service auth refresh --bind <device edPub>");
        return 2;
      }
      const r = authority.refreshSsh(key);
      out(json, r.refreshed ? `credentials refreshed for ${r.deviceId}` : "no device with that key on this server", r);
      return r.refreshed ? 0 : 3;
    } else if (sub === "access") {
      // Account access as this server holds it; `--clear` turns it off (this shell holds credentials).
      if (args.flags["clear"]) authority.clearAccountAccess({ kind: "local" });
      const a = authority.accountAccess();
      out(json, a ? `account access: epoch ${a.epoch}, Spaces ${a.spaces.join(", ")} (set by ${a.setBy} ${new Date(a.setAt).toISOString()})` : "account access is off", { access: a });
    } else if (sub === "identity") {
      out(json, `${identity.serverId}  ${identity.displayFingerprint}  ${identity.file.name}`, { serverId: identity.serverId, edPub: identity.file.publicKey, fingerprint: identity.displayFingerprint, name: identity.file.name, environmentId: identity.file.environmentId });
    } else {
      console.error("usage: melon-service auth devices | revoke <deviceId> | refresh --bind <edPub> | access [--clear] | identity | reset --yes");
      return 2;
    }
    return 0;
  } finally {
    db.close();
  }
}

async function update(args: Args, home: string, json: boolean): Promise<number> {
  const { installArtifact, newestFor, readIndex, rollback } = await import("./remote/updater.js");
  const root =
    dirname(home).endsWith(".melon-service") || existsSync(join(dirname(home), "versions"))
      ? dirname(home)
      : join(homedir(), ".melon-service");
  if (args.flags["rollback"]) {
    const p = rollback(root);
    console.log(p ? `rolled back to ${p}` : "nothing to roll back to");
    return p ? 0 : 1;
  }
  const from = str(args, "from") ?? process.env.MELON_RUNTIME_DIR;
  if (!from) return updateFromRelease(args, root, home, json);
  const target = await runtimeArch();
  const entry = newestFor(readIndex(from), platform(), target);
  if (!entry) {
    console.error(`no runtime for ${platform()}/${target} in ${from}`);
    return 1;
  }
  if (entry.version === CORE_VERSION && !args.flags["force"]) {
    out(json, `already up to date (${CORE_VERSION})`, { updated: false, version: CORE_VERSION });
    return 0;
  }
  if (args.flags["check"]) {
    out(json, `update available: ${CORE_VERSION} -> ${entry.version}`, { updated: false, available: entry.version });
    return 0;
  }
  const r = await installArtifact(root, join(from, entry.path), entry, { allowUnsigned: !!args.flags["allow-unsigned"] });
  const broken = r.changed ? await checkInstalled(root, r.dir) : null;
  if (broken) {
    console.error(`melon-service ${entry.version} (${entry.arch}) doesn't run here, kept the current version: ${broken}`);
    return 1;
  }
  out(json, `installed ${entry.version} at ${r.dir}; restart the service to run it (data untouched)`, {
    updated: r.changed,
    version: entry.version,
    dir: r.dir,
  });
  return 0;
}

/** `melon-service update [--version <v>] [--channel dev] [--check]`: install a signed release from updates.melon.surf
 *  (the same code a running server uses for `remote.selfUpdate`). Without --channel, the configured update channel. */
async function updateFromRelease(args: Args, root: string, home: string, json: boolean): Promise<number> {
  const { compareVersions, latestRuntime, releasedRuntime } = await import("./remote/releases.js");
  const { installRelease } = await import("./remote/selfUpdate.js");
  process.env.MELON_UPDATE_URL ||= str(args, "feed") ?? process.env.MELON_CLOUD_URL ?? "https://melon.surf";
  const os = platform() === "win32" ? "windows" : platform();
  const want = str(args, "version");
  const { parseChannel, updateChannel } = await import("./remote/channel.js");
  const typed = str(args, "channel");
  const channel = typed === undefined ? updateChannel(home) : parseChannel(typed);
  if (!channel) {
    console.error(`unknown channel ${typed} (stable or dev)`);
    return 2;
  }
  if (!args.flags["force"] && !want || args.flags["check"]) {
    const { baseArch, flavorOf } = await import("./remote/target.js");
    const target = await runtimeArch();
    const find = (a: string) => (want ? releasedRuntime(want, os, a) : latestRuntime(os, a, channel));
    const r = (await find(target)) ?? (flavorOf(target) === "node" ? await find(baseArch(target)) : null);
    if (!r) {
      console.error(want ? `melon-service ${want} isn't released for ${os}/${target}` : `no release for ${os}/${target}`);
      return 1;
    }
    if (!args.flags["force"] && !want && compareVersions(r.version, CORE_VERSION) <= 0) {
      out(json, `already up to date (${CORE_VERSION})`, { updated: false, version: CORE_VERSION });
      return 0;
    }
    if (args.flags["check"]) {
      out(json, `update available: ${CORE_VERSION} -> ${r.version}`, { updated: false, available: r.version });
      return 0;
    }
  }
  try {
    const done = await installRelease(root, { version: want, channel, onProgress: (m) => !json && console.error(m) });
    out(json, `installed ${done.version} at ${done.dir}; restart the service to run it (data untouched)`, {
      updated: done.changed,
      version: done.version,
      dir: done.dir,
    });
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}

/**
 * `melon-service config get|set|unset <key> [value]`, stored in the data home's config.json. Keys:
 *   update-channel   stable (default) or dev: which releases `melon-service update` and updates over a session follow.
 */
async function config(args: Args, home: string, json: boolean): Promise<number> {
  const { parseChannel, readConfig, updateChannel, writeConfig } = await import("./remote/channel.js");
  const [, action = "list", key, value] = args._;
  const KEYS = ["update-channel"];
  const cfg = readConfig(home);
  if (action === "list") {
    const all = { "update-channel": updateChannel(home) };
    out(json, Object.entries(all).map(([k, v]) => `${k} = ${v}${k === "update-channel" && process.env.MELON_UPDATE_CHANNEL ? " (from MELON_UPDATE_CHANNEL)" : ""}`).join("\n"), all);
    return 0;
  }
  if (!key || !KEYS.includes(key)) {
    console.error(`usage: melon-service config get|set|unset ${KEYS.join("|")} [value]   (or: config list)`);
    return 2;
  }
  if (action === "get") {
    const v = updateChannel(home);
    out(json, v, { [key]: v });
    return 0;
  }
  if (action === "set") {
    const ch = parseChannel(value);
    if (!ch) {
      console.error(`update-channel must be stable or dev (got ${value ?? "nothing"})`);
      return 2;
    }
    writeConfig(home, { ...cfg, [key]: ch });
    out(json, `update-channel = ${ch}`, { [key]: ch });
    if (process.env.MELON_UPDATE_CHANNEL && parseChannel(process.env.MELON_UPDATE_CHANNEL) !== ch)
      console.error(`note: MELON_UPDATE_CHANNEL=${process.env.MELON_UPDATE_CHANNEL} overrides it in this environment`);
    return 0;
  }
  if (action === "unset") {
    delete cfg[key];
    writeConfig(home, cfg);
    out(json, `update-channel = ${updateChannel(home)}`, { [key]: updateChannel(home) });
    return 0;
  }
  console.error(`unknown config action ${action} (get, set, unset, list)`);
  return 2;
}

async function doctor(home: string, json: boolean): Promise<number> {
  type Check = { name: string; ok: boolean; detail: string; fatal?: boolean };
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, fatal = true): void => {
    checks.push({ name, ok, detail, fatal });
  };
  const tryRun = (bin: string, a: string[]): string | null => {
    try {
      return execFileSync(bin, a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    } catch {
      return null;
    }
  };

  if (isBun) add("runtime", true, `${runtimeLabel()}${isCompiled ? " (single binary)" : ""}`);
  else {
    const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map(Number);
    add("runtime", nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 13), `node v${process.versions.node} (22.13 or newer needed)`);
  }
  try {
    accessSync(home, constants.W_OK);
    add("data dir writable", true, home);
  } catch {
    add("data dir writable", false, home);
  }
  try {
    const { openDb } = await import("./remote/db.js");
    const db = openDb(home);
    const v = (db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
    db.close();
    add("sqlite (durable state)", true, `node:sqlite (SQLite ${v})`);
  } catch (e) {
    add("sqlite (durable state)", false, (e as Error).message);
  }
  try {
    if (isBun) {
      const pty = await import("./modules/bun-pty.js");
      if (!pty.available()) throw new Error("this Bun has no Bun.Terminal");
      add("pty (terminals)", true, "Bun.Terminal");
    } else {
      await import("node-pty");
      add("pty (terminals)", true, "node-pty loaded");
    }
  } catch (e) {
    add("pty (terminals)", false, (e as Error).message.split("\n")[0] ?? "", false);
  }
  {
    const { rgPath } = await import("./modules/rg.js");
    let rg: string | null = null;
    try {
      rg = rgPath(home);
    } catch (e) {
      add("search (ripgrep)", false, (e as Error).message, false);
    }
    if (rg !== null) {
      const v = tryRun(rg, ["--version"]);
      add("search (ripgrep)", !!v, v ? `${v.split("\n")[0]} (${rg})` : `${rg} doesn't run`, false);
    }
  }
  {
    const { AEAD_IMPL } = await import("./secure/aead.js");
    add("encryption", true, `ChaCha20-Poly1305 via ${AEAD_IMPL === "node" ? "OpenSSL" : "@noble/ciphers (JS)"}`, false);
  }
  try {
    const { loadOrCreateIdentity } = await import("./remote/identity.js");
    const i = loadOrCreateIdentity(home);
    add("server identity", true, `${i.serverId} (${i.displayFingerprint})`);
  } catch (e) {
    add("environment identity", false, (e as Error).message);
  }
  try {
    const fs = statfsSync(home);
    const gb = (fs.bavail * fs.bsize) / 1e9;
    add("disk space", gb > 1, `${gb.toFixed(1)} GB free`, false);
  } catch {
    /* unsupported */
  }
  const { readInstance } = await import("./remote/instance.js");
  const inst = readInstance(home);
  if (inst) {
    try {
      const { httpJson } = await import("./remote/http.js");
      const r = await httpJson(`http://${inst.host === "0.0.0.0" ? "127.0.0.1" : inst.host}:${inst.port}/v1/ready`, {
        timeoutMs: 3000,
        pinSha256: undefined,
        publicCa: true,
      }).catch(() => null);
      add(
        "core running",
        !!r && r.status === 200,
        `${inst.managedBy}, pid ${inst.pid}, port ${inst.port}${r?.status === 503 ? " (starting)" : ""}`,
        false,
      );
    } catch {
      add("core running", false, "instance file present but unreachable", false);
    }
  } else add("core running", true, "not running (start with: melon-service serve)", false);
  try {
    const { localService } = await import("./remote/service.js");
    const s = await localService(home, "status");
    add(
      "background service",
      true,
      `${s.manager}: ${s.installed ? (s.running ? "running" : "installed, stopped") : "not installed"}`,
      false,
    );
  } catch (e) {
    add("background service", false, (e as Error).message, false);
  }
  add("git", !!tryRun("git", ["--version"]), tryRun("git", ["--version"]) ?? "not found (needed for Git tools)", false);
  add("ssh client", !!tryRun("ssh", ["-V"]) || existsSync("/usr/bin/ssh"), "needed to reach other hosts", false);
  const cf = tryRun("cloudflared", ["--version"]);
  add("cloudflared (Melon Connect)", !!cf, cf ?? "not installed; only needed for Melon Connect", false);
  {
    // Address publishing to Melon Cloud (the running server writes its status; doctor runs in another process).
    const read = (f: string): Record<string, any> | null => {
      try {
        return JSON.parse(readFileSync(join(home, "environment", f), "utf8"));
      } catch {
        return null;
      }
    };
    const settings = read("remote.json");
    const st = read("discovery-status.json");
    const ago = (t?: number) => (t ? `${Math.max(0, Math.round((Date.now() - t) / 60_000))} min ago` : "never");
    if (!settings?.publish) add("cloud discovery", true, "not linked to a Melon Cloud account (devices find this server over SSH, LAN or a link)", false);
    else if (!st) add("cloud discovery", true, "linked; no publishing status yet (is the server running?)", false);
    else if (st.state === "rejected")
      add("cloud discovery", false, `Melon Cloud rejected this server's credential (${st.lastError?.message ?? "unauthorized"}); open Melon on a signed-in Mac connected to this server to link it again`, false);
    else if (st.state === "retrying")
      add("cloud discovery", false, `can't reach Melon Cloud (${st.lastError?.message ?? "error"}); retrying${st.nextRetryAt ? ` in ${Math.max(0, Math.round((st.nextRetryAt - Date.now()) / 1000))} s` : ""}; last published ${ago(st.lastPublished?.at)}`, false);
    else
      add("cloud discovery", true, `linked to ${st.cloud?.host ?? "Melon Cloud"}${st.cloud?.sealed ? " (sealed addresses)" : ""}; ${st.lastPublished ? `generation ${st.lastPublished.generation} published ${ago(st.lastPublished.at)}` : "nothing to publish yet (no address)"}`, false);
  }
  {
    // Address publishing to Melon Cloud (the running server writes its status; doctor runs in another process).
    const read = (f: string): Record<string, any> | null => {
      try {
        return JSON.parse(readFileSync(join(home, "environment", f), "utf8"));
      } catch {
        return null;
      }
    };
    const settings = read("remote.json");
    const st = read("discovery-status.json");
    const ago = (t?: number) => (t ? `${Math.max(0, Math.round((Date.now() - t) / 60_000))} min ago` : "never");
    if (!settings?.publish) add("cloud discovery", true, "not linked to a Melon Cloud account (devices find this server over SSH, LAN or a link)", false);
    else if (!st) add("cloud discovery", true, "linked; no publishing status yet (is the server running?)", false);
    else if (st.state === "rejected")
      add("cloud discovery", false, `Melon Cloud rejected this server's credential (${st.lastError?.message ?? "unauthorized"}); open Melon on a signed-in Mac connected to this server to link it again`, false);
    else if (st.state === "retrying")
      add("cloud discovery", false, `can't reach Melon Cloud (${st.lastError?.message ?? "error"}); retrying${st.nextRetryAt ? ` in ${Math.max(0, Math.round((st.nextRetryAt - Date.now()) / 1000))} s` : ""}; last published ${ago(st.lastPublished?.at)}`, false);
    else
      add("cloud discovery", true, `linked to ${st.cloud?.host ?? "Melon Cloud"}${st.cloud?.sealed ? " (sealed addresses)" : ""}; ${st.lastPublished ? `generation ${st.lastPublished.generation} published ${ago(st.lastPublished.at)}` : "nothing to publish yet (no address)"}`, false);
  }
  const { installRoot, verifyManifest } = await import("./remote/manifest.js");
  const root = installRoot();
  if (root) {
    const v = verifyManifest(root);
    add("install integrity", v.ok, v.ok ? `${v.checked} files verified` : v.problems.slice(0, 3).join("; "));
  }
  const bad = checks.filter((c) => !c.ok && c.fatal);
  if (json)
    console.log(
      JSON.stringify({ ok: bad.length === 0, version: CORE_VERSION, platform: `${platform()}/${await runtimeArch()}`, checks }),
    );
  else {
    console.log(`melon-service ${CORE_VERSION} on ${platform()}/${await runtimeArch()}`);
    for (const c of checks) console.log(`  ${c.ok ? "✓" : c.fatal ? "✗" : "!"} ${c.name.padEnd(28)} ${c.detail}`);
    console.log(bad.length ? `\n${bad.length} problem(s) need attention.` : "\nAll required checks passed.");
  }
  return bad.length ? 1 : 0;
}

main().then(
  (c) => {
    if (c !== 0 || process.argv[2] !== "serve") process.exit(c);
  },
  (e) => {
    console.error(e instanceof RpcError ? `${e.code}: ${e.message}` : (e as Error).message);
    process.exit(1);
  },
);
