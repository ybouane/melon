/**
 * The shape every app module exposes. Modules are INDEPENDENT (no orchestrator, PLAN.md
 * §2.2) — each owns its app's logic + domain state and contributes RPC handlers. The router
 * merges them; the sync server dispatches.
 */
import type { RpcMethodName, RpcMethods } from "@commander/rpc-protocol";
import type { CoreContext } from "../ctx.js";

export type RpcHandler<M extends RpcMethodName> = (
  params: RpcMethods[M]["params"],
) => Promise<RpcMethods[M]["result"]> | RpcMethods[M]["result"];

export type Handlers = {
  [M in RpcMethodName]?: RpcHandler<M>;
};

export interface CoreModule {
  name: string;
  handlers: Handlers;
  /** Optional startup (e.g. open watchers). */
  init?(): Promise<void> | void;
  /** Optional inbound stream data routing (e.g. PTY input). */
  onStreamData?(streamId: string, data: string): void;
  onStreamClose?(streamId: string): void;
  /** Optional teardown — close watchers, kill child processes (so the Core can stop cleanly). */
  dispose?(): void | Promise<void>;
}

export type ModuleFactory = (ctx: CoreContext) => CoreModule;
