#!/usr/bin/env node
/**
 * The Core — a privileged host for independent per-app modules (PLAN.md §2.2). NOT a daemon
 * or orchestrator; it exists because renderers can't touch the OS. Boots the modules and the
 * state-sync bridge, then waits.
 */
import { EventBus } from "./bus.js";
import { loadConfig } from "./config.js";
import { createContext } from "./ctx.js";
import { buildModules, Router } from "./router.js";
import { SpaceStore } from "./store/spaceStore.js";
import { startSyncServer } from "./sync/server.js";
import { RemoteRuntime, type ListenOptions } from "./remote/runtime.js";
import { EnvironmentSupervisor } from "./remote/supervisor.js";
import { ConnectService } from "./remote/connect.js";
import { startBlocklistUpdater } from "./blocklist.js";
import { pinSecretKeyFromEnv } from "./secrets-store.js";
import { CORE_VERSION, CORE_PROTOCOL } from "./version.js";

export interface BootOptions {
  /** Listen for authenticated remote clients (standalone service / `melon-core serve`). Desktop-managed Cores
   *  leave this off and stay on the unix socket until the user enables exposure. */
  remote?: ListenOptions;
  /** Skip the legacy local TCP/unix sync listener (standalone servers expose only the authenticated server). */
  noLocalListener?: boolean;
}

export interface BootResult {
  stop: () => Promise<void>;
  port: number;
  remote: RemoteRuntime | null;
}

export async function boot(opts: BootOptions = {}): Promise<BootResult> {
  const config = loadConfig();
  const bus = new EventBus();
  const store = new SpaceStore(config);
  await store.init();

  const ctx = createContext(config, bus, store);
  let runtime: RemoteRuntime | null = null;
  try {
    runtime = new RemoteRuntime(ctx, CORE_VERSION);
  } catch (e) {
    console.error(`[melon-core] remote disabled: ${(e as Error).message}`);
  }
  // Client side of Melon Remote: Spaces bound to an environment execute there through ONE shared connection each.
  const supervisor = new EnvironmentSupervisor(ctx);
  const router = new Router(buildModules(ctx, { runtime, client: supervisor }));
  router.interceptor = supervisor;
  runtime?.attachRouter(router);
  if (runtime) {
    // Optional Melon Connect (cloud account + managed tunnel). Inert until the user signs in; SSH/LAN/VPN never need it.
    const connect = new ConnectService({
      home: config.home,
      auth: runtime.auth,
      identity: runtime.identity,
      ensureListening: async (port, hostname) => {
        await runtime!.listen({
          ...(runtime!.listenOptions ?? {}),
          host: "127.0.0.1",
          port,
          tls: false,
          extraHosts: [hostname],
        });
        runtime!.server?.setReady();
      },
      pairRelay: (o) => supervisor.pairRelay(o),
      devicePublicKey: () => supervisor.deviceIdentity.publicKey,
      deviceName: () => supervisor.deviceIdentity.name,
    });
    supervisor.attachConnect(connect);
  }

  const server = opts.noLocalListener
    ? { port: 0, close: async () => {} }
    : await startSyncServer(ctx, router, config.port);

  // Listen BEFORE init so /v1/health answers while modules start and /v1/ready flips only when they are done.
  const saved = runtime?.loadExposure();
  if (runtime && (opts.remote || saved?.enabled)) {
    await runtime.listen(opts.remote ?? { host: saved!.host, port: saved!.port, tls: saved!.tls });
  }
  await router.init();
  runtime?.server?.setReady();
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

// Run when invoked directly (node dist/index.js / tsx src/index.ts).
const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("index.ts");
if (isMain) {
  pinSecretKeyFromEnv(); // keep the master key out of the env every spawned terminal/agent inherits
  // One forgotten catch in any module must not take every terminal and agent down with the process.
  process.on("unhandledRejection", (reason) => {
    console.error("[melon-core] unhandled rejection:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
  });
  boot()
    .then(({ port }) => {
      // eslint-disable-next-line no-console
      // Machine-readable ready handshake (one JSON line on stdout). The shell parses this and checks `protocol`.
      console.log(
        JSON.stringify({
          "melon-core": "ready",
          protocol: CORE_PROTOCOL,
          version: CORE_VERSION,
          socket: process.env.MELON_SOCK ?? null,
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
      if (process.env.MELON_SOCK) console.log(`[melon-core] ready (portless: unix socket ${process.env.MELON_SOCK})`);
      else console.log(`[melon-core] listening on http+ws://127.0.0.1:${port} (workspace + RPC)`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[melon-core] failed to start:", err);
      process.exit(1);
    });
}
