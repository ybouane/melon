#!/usr/bin/env node
/**
 * The Core — a privileged host for independent per-app modules. NOT a daemon
 * or orchestrator; it exists because renderers can't touch the OS. Boots the modules and the
 * state-sync bridge, then waits.
 */
import { isEntry } from "./platform.js";
import { EventBus } from "./bus.js";
import { loadConfig } from "./config.js";
import { createContext } from "./ctx.js";
import { buildModules, Router } from "./router.js";
import { SpaceStore } from "./store/spaceStore.js";
import { startSyncServer } from "./sync/server.js";
import { RemoteRuntime, type ListenOptions } from "./remote/runtime.js";
import { IdentityUnavailableError, resetIdentity } from "./remote/identity.js";
import { EnvironmentSupervisor } from "./remote/supervisor.js";
import { startBlocklistUpdater } from "./blocklist.js";
import { pinSecretKeyFromEnv, secretsLocked } from "./secrets-store.js";
import { pinCloudBuildFromEnv } from "./remote/cloud.js";
import { CORE_VERSION, CORE_PROTOCOL } from "./version.js";
import { isCompiled } from "./host-runtime.js";
import { readShellToken } from "./sync/shellToken.js";

export interface BootOptions {
  /** Listen for remote clients (standalone service / `melon-service serve`). Desktop-managed Cores stay on the unix socket
   *  until remote access is turned on (then they listen on loopback, reached through the Quick Tunnel or LAN). */
  remote?: ListenOptions;
  /** Skip the legacy local TCP/unix sync listener (standalone servers expose only the authenticated server). */
  noLocalListener?: boolean;
  /** The secret the shell that launched this Core sends with every request on the local socket (sync/shellToken.ts). */
  shellToken?: string;
}

export interface BootResult {
  stop: () => Promise<void>;
  port: number;
  remote: RemoteRuntime | null;
}

export async function boot(opts: BootOptions = {}): Promise<BootResult> {
  // The socket this Core serves, taken out of the environment so nothing it starts inherits it: a terminal or an agent
  // that launched another Melon passed it on, and that copy's Core took over this one's socket.
  const socketPath = process.env.MELON_SOCK || undefined;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const bus = new EventBus();
  const store = new SpaceStore(config);
  await store.init();

  const ctx = createContext(config, bus, store);
  ctx.desktopApp = !opts.noLocalListener;
  let runtime: RemoteRuntime | null = null;
  let runtimeError: string | null = null;
  try {
    runtime = new RemoteRuntime(ctx, CORE_VERSION);
  } catch (e) {
    // Inside the Mac app (not a standalone server), a server identity whose key was wiped (the keychain was cleared)
    // is replaced, as the device key is: this Mac keeps working as a Melon Server; phones paired to it pair again.
    // Never when the key is only locked (written with another master key than this process has): the identity is
    // still there for the right key, and replacing it breaks every device paired with this Mac.
    if (e instanceof IdentityUnavailableError && !opts.remote && secretsLocked(config.home)) {
      console.error("[melon-service] this Mac's Melon Server key is saved with another secret key than this process has: not replacing it; Melon Remote is off until the right key is back");
    } else if (e instanceof IdentityUnavailableError && !opts.remote) {
      console.error("[melon-service] this Mac's Melon Server key was unreadable (the keychain was cleared?): created a new server identity; devices paired with this Mac must pair again");
      try {
        resetIdentity(config.home);
        runtime = new RemoteRuntime(ctx, CORE_VERSION);
      } catch (e2) {
        e = e2; // eslint-disable-line no-ex-assign -- report the later failure instead
      }
    }
    if (!runtime) {
      runtimeError = (e as Error).message;
      console.error(`[melon-service] remote disabled: ${runtimeError}`);
    }
  }
  // Client side of Melon Remote: Spaces bound to an environment execute there through ONE shared connection each.
  const supervisor = new EnvironmentSupervisor(ctx);
  const router = new Router(buildModules(ctx, { runtime, client: supervisor, runtimeError }));
  router.interceptor = supervisor;
  runtime?.attachRouter(router);
  ctx.runtime.mcp?.attach(router); // MCP tools call the agents RPCs as their client (docs/AGENT-SESSIONS.md §14)

  const server = opts.noLocalListener
    ? { port: 0, close: async () => {} }
    : await startSyncServer(ctx, router, config.port, socketPath, opts.shellToken);

  // Listen BEFORE init so /v1/health answers while modules start and /v1/ready flips only when they are done. A desktop
  // Core listens (loopback only) once remote access was turned on; a standalone server always does.
  const st = runtime?.settings;
  if (runtime && (opts.remote || st?.tunnel || st?.direct)) await runtime.listen(opts.remote ?? { host: "127.0.0.1", port: 0 });
  await router.init();
  runtime?.setReady();
  if (!opts.noLocalListener) supervisor.autoconnect(); // reconnect to known environments in the background

  const stop = async () => {
    await supervisor.dispose();
    await runtime?.dispose();
    await server.close();
    await router.dispose();
  };
  // Graceful shutdown on quit (the shell sends SIGTERM): run module dispose() — which flushes terminal
  // scrollback to disk — before exiting, with a safety timeout so a hung dispose can't block the quit.
  let shuttingDown = false;
  const onSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const t = setTimeout(() => process.exit(0), 1500);
    void stop().finally(() => {
      clearTimeout(t);
      process.exit(0);
    });
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return { port: server.port, stop, remote: runtime };
}

// Run when invoked directly (node dist/index.js / tsx src/index.ts). Never in the single-binary build: its entry is
// cli.ts (`melon-service serve` boots through it), and every bundled module there shares the executable's
// import.meta.url, which would otherwise start a second, desktop-style Core next to the server.
const isMain =
  !isCompiled && (isEntry(import.meta.url, process.argv[1]) || !!process.argv[1]?.endsWith("index.ts"));
if (isMain) {
  pinSecretKeyFromEnv(); // keep the master key out of the env every spawned terminal/agent inherits
  pinCloudBuildFromEnv(); // and the official build's cloud key
  const socketPath = process.env.MELON_SOCK || undefined; // boot() takes it out of the env
  // One forgotten catch in any module must not take every terminal and agent down with the process.
  process.on("unhandledRejection", (reason) => {
    console.error("[melon-service] unhandled rejection:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
  });
  readShellToken()
    .then((shellToken) => boot(shellToken ? { shellToken } : {}))
    .then(({ port }) => {
      // eslint-disable-next-line no-console
      // Machine-readable ready handshake (one JSON line on stdout). The shell parses this and checks `protocol`.
      console.log(
        JSON.stringify({
          "melon-service": "ready",
          protocol: CORE_PROTOCOL,
          version: CORE_VERSION,
          socket: socketPath ?? null,
          port,
        }),
      );
      // Launched by the Swift shell: if the shell dies without cleaning up (crash, kill -9), exit instead of
      // lingering as an orphan that holds the unix socket and breaks the next launch.
      if (process.env.MELON_EXIT_WITH_PARENT === "1") {
        const parent = process.ppid;
        const watchdog = setInterval(() => {
          if (process.ppid !== parent) process.exit(0);
        }, 2000);
        watchdog.unref();
      }
      startBlocklistUpdater();
      if (socketPath) console.log(`[melon-service] ready (portless: unix socket ${socketPath})`);
      else console.log(`[melon-service] listening on http+ws://127.0.0.1:${port} (workspace + RPC)`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[melon-service] failed to start:", err);
      process.exit(1);
    });
}
