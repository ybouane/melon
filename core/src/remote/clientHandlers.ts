import type { Handlers } from "../modules/module.js";
/** Client-side `remote.*` handlers contributed by the EnvironmentSupervisor. */
export interface RemoteClientHandlers {
  handlers: Handlers;
  /** The app's Melon Cloud session for discovery (null = none). */
  setCloud?(c: { base: string; token: string } | null): void;
  dispose(): void | Promise<void>;
}
