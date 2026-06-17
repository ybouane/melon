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

export async function boot(): Promise<{ stop: () => Promise<void>; port: number }> {
  const config = loadConfig();
  const bus = new EventBus();
  const store = new SpaceStore(config);
  await store.init();

  const ctx = createContext(config, bus, store);
  const router = new Router(buildModules(ctx));
  await router.init();

  const server = await startSyncServer(ctx, router, config.port);
  const stop = async () => {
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
    void stop().finally(() => { clearTimeout(t); process.exit(0); });
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return { port: server.port, stop };
}

// Run when invoked directly (node dist/index.js / tsx src/index.ts).
const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("index.ts");
if (isMain) {
  boot()
    .then(({ port }) => {
      // eslint-disable-next-line no-console
      if (process.env.MELON_SOCK) console.log(`[melon-core] ready (portless: unix socket ${process.env.MELON_SOCK})`);
      else console.log(`[melon-core] listening on http+ws://127.0.0.1:${port} (workspace + RPC)`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[melon-core] failed to start:", err);
      process.exit(1);
    });
}
