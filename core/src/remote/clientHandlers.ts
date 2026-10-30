import type { Handlers } from "../modules/module.js";
/** Client-side `remote.*` handlers contributed by the EnvironmentSupervisor (and Melon Connect agent). */
export interface RemoteClientHandlers {
  handlers: Handlers;
  dispose(): void | Promise<void>;
}
