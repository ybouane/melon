import { join } from "node:path";
import type { CoreContext } from "../ctx.js";
import { Updater } from "../appupdate/updater.js";
import type { CoreModule, Handlers } from "./module.js";

/**
 * Melon's own updates (Windows). `MELON_APP_DIR` is the folder the program runs from, given by the shell; without it
 * (the Mac app, a bare Core) the module reports "unavailable" and does nothing.
 */
export const appUpdateModule = (ctx: CoreContext): CoreModule => {
  const appDir = process.env.MELON_APP_DIR;
  const updater = appDir ? new Updater({ appDir, home: join(ctx.config.home, "update"), parentPid: process.ppid }) : null;
  const need = () => {
    if (!updater) throw new Error("Updates are not available here.");
    return updater;
  };
  const handlers = {
    /** The shell's health check: any answer means the Core's event loop is running (a stuck Core is restarted). */
    "core.ping": () => ({ ok: true, at: Date.now() }),
    "appupdate.status": () => updater?.state ?? { phase: "unavailable", current: "", channel: "stable", reason: "Updates are not available here.", autoDownload: true },
    "appupdate.check": () => need().check(),
    "appupdate.autoDownload": ({ on }: { on: boolean }) => need().setAutoDownload(on),
    "appupdate.download": async () => {
      const u = need();
      const r = u.state.release;
      if (r && u.state.phase !== "ready") await u.download(r);
      return u.state;
    },
    "appupdate.apply": ({ restart }: { restart: boolean }) => need().apply(restart),
  } as unknown as Handlers;
  return { name: "appupdate", handlers, init: () => updater?.start(), dispose: () => updater?.stop() };
};

