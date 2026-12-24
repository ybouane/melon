/**
 * Router — assembles the independent app modules and dispatches RPC by method name. Modules
 * don't know about each other (no orchestrator); the router is just the merge
 * point the sync server calls.
 */
import type { RpcMethodName, RpcMethods } from "@melon/rpc-protocol";
import type { CoreContext } from "./ctx.js";
import { checkParams } from "./rpc-params.js";
import { activityModule } from "./modules/activity.js";
import { agentsModule } from "./modules/agents.js";
import { fsModule } from "./modules/fs.js";
import { gitModule } from "./modules/git.js";
import { lspModule } from "./modules/lsp.js";
import { mcpModule } from "./modules/mcp.js";
import { browserModule } from "./modules/browser.js";
import { modelsModule } from "./modules/models.js";
import { mcpAgentsModule } from "./agents/mcp/server.js";
import type { CoreModule, Handlers } from "./modules/module.js";
import { notesModule } from "./modules/notes.js";
import { ptyModule } from "./modules/pty.js";
import { terminalLaunchModule } from "./modules/terminalLaunch.js";
import { searchModule } from "./modules/search.js";
import { secretsModule } from "./modules/secrets.js";
import { spacesModule, profilesModule } from "./modules/spaces.js";
import { sshModule } from "./modules/ssh.js";
import { arcImportModule } from "./modules/arcImport.js";
import { chromiumImportModule } from "./modules/chromiumImport.js";
import { tasksModule } from "./modules/tasks.js";
import { remoteModule } from "./modules/remote.js";
import { cloudModule } from "./modules/cloud.js";
import { appUpdateModule } from "./modules/appupdate.js";
import type { RemoteRuntime } from "./remote/runtime.js";
import type { VaultIdentity } from "./cloud/vault.js";
import type { RemoteClientHandlers } from "./remote/clientHandlers.js";

export function buildModules(
  ctx: CoreContext,
  remote?: { runtime: RemoteRuntime | null; client: RemoteClientHandlers | null; runtimeError?: string | null },
): CoreModule[] {
  const remotes = remoteModule(ctx, remote?.runtime ?? null, remote?.client ?? null, remote?.runtimeError);
  // activity first so agents can import its snapshot helper at module-eval time; runtime order
  // here only affects init()/handler registration.
  return [
    spacesModule(ctx),
    profilesModule(ctx),
    fsModule(ctx),
    gitModule(ctx),
    lspModule(ctx),
    ptyModule(ctx),
    terminalLaunchModule(ctx),
    agentsModule(ctx),
    searchModule(ctx),
    notesModule(ctx),
    tasksModule(ctx),
    mcpModule(ctx),
    browserModule(ctx),
    modelsModule(ctx),
    mcpAgentsModule(ctx),
    sshModule(ctx),
    arcImportModule(ctx),
    chromiumImportModule(ctx),
    secretsModule(ctx),
    activityModule(ctx),
    remotes,
    appUpdateModule(ctx),
    // Melon Cloud client (account, vault, sync): off unless the build is configured for it (cloud/config.ts).
    cloudModule(ctx, {
      identity: () => remote?.client?.deviceIdentity as VaultIdentity | undefined,
      deviceRemoved: async (edPub) => void (await remote?.client?.accountDeviceRemoved?.(edPub)),
      shareSession: async (p) => remotes.handlers["remote.cloudSession"]?.(p as never),
    }),
  ];
}

/** Lets the connection supervisor run a call on a remote environment instead of the local handler. */
export interface RouterInterceptor {
  intercept(
    method: string,
    params: unknown,
    local: () => Promise<unknown>,
  ): Promise<{ handled: false } | { handled: true; result: unknown }>;
  interceptStream(streamId: string, frame: { data?: string; close?: boolean }): boolean;
}

export class Router {
  /** Set by the Core at boot: remote Spaces execute on their environment (the single execution backend). */
  interceptor: RouterInterceptor | null = null;
  private handlers: Handlers = {};
  private streamConsumers: CoreModule[] = [];

  constructor(private modules: CoreModule[]) {
    for (const mod of modules) {
      for (const [name, fn] of Object.entries(mod.handlers)) {
        if (this.handlers[name as RpcMethodName]) {
          throw new Error(`duplicate handler for ${name} (modules ${mod.name})`);
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (this.handlers as any)[name] = fn;
      }
      if (mod.onStreamData || mod.onStreamClose) this.streamConsumers.push(mod);
    }
  }

  async init(): Promise<void> {
    for (const mod of this.modules) await mod.init?.();
  }

  has(method: string): boolean {
    return Object.hasOwn(this.handlers, method);
  }

  async dispatch<M extends RpcMethodName>(
    method: M,
    params: RpcMethods[M]["params"],
  ): Promise<RpcMethods[M]["result"]> {
    const handler = Object.hasOwn(this.handlers, method) ? this.handlers[method] : undefined;
    if (!handler) throw new Error(`no handler for method: ${method}`);
    checkParams(method, params);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const local = async (): Promise<any> => (handler as any)(params);
    if (this.interceptor) {
      const r = await this.interceptor.intercept(method, params, local);
      if (r.handled) return r.result as RpcMethods[M]["result"];
    }
    return local();
  }

  routeStreamData(streamId: string, data: string): void {
    if (this.interceptor?.interceptStream(streamId, { data })) return;
    for (const mod of this.streamConsumers) mod.onStreamData?.(streamId, data);
  }

  routeStreamClose(streamId: string): void {
    if (this.interceptor?.interceptStream(streamId, { close: true })) return;
    for (const mod of this.streamConsumers) mod.onStreamClose?.(streamId);
  }

  async dispose(): Promise<void> {
    for (const mod of this.modules) await mod.dispose?.();
  }
}
