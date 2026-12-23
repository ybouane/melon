/**
 * The native Codex runtime for a thread (docs/AGENT-SESSIONS.md §10.5, WP3), as the RuntimeRegistry's factory builds
 * it: `CodexRuntime` from @melon/agent-adapters, local or on the Space's plain-SSH host, with Codex's writer-lock
 * refusal turned into the typed `native_session_busy` the orchestrator answers with D3's choices. Its events are also
 * projected for old clients (`providerToLegacy`), as LegacyAdapterRuntime's raw events were.
 */
import { CodexRuntime, CodexThreadBusyError, localCodexLauncher, sshCodexLauncher, type CodexLauncher, type SshAuth } from "@melon/agent-adapters";
import { RpcError } from "@melon/rpc-protocol";
import type { AgentEvent, Holder, ItemType, NativeSessionBusyDetails } from "@melon/types";
import { providerToLegacy } from "./legacy.js";
import type { Observation, ThreadRow } from "./model.js";
import { tapEvents, type ProviderRuntime, type SpawnSpec } from "./runtimes.js";

export interface CodexRuntimeDeps {
  /** The Space's plain-SSH host, when its provider runs there. */
  ssh?: { host: string; auth: SshAuth };
  /** The model argument Codex takes (resolved from the thread's UI model id). */
  modelArg?: string;
  env?: Record<string, string>;
  /** Who holds the thread, after Codex refused (the monitor's view; may be null when it can't tell). */
  holder(threadId: string): Promise<Observation | null>;
  /** A legacy event for old clients (agents.events / agent.event). */
  onLegacy?(e: AgentEvent): void;
  /** Item types per key, for the legacy projection. */
  keyTypes?: Map<string, ItemType>;
  /** Tests: the app-server to launch. */
  launcher?: CodexLauncher;
}

export async function openCodexRuntime(t: ThreadRow, spec: SpawnSpec, deps: CodexRuntimeDeps): Promise<ProviderRuntime> {
  const mode = spec.mode;
  const resumeId = mode === "start" ? undefined : spec.resumeId;
  let rt: CodexRuntime;
  try {
    rt = await CodexRuntime.open({
      mode,
      ...(resumeId ? { resumeId } : {}),
      ...(mode === "fork" && spec.atNativeId ? { lastTurnId: spec.atNativeId } : {}),
      cwd: t.cwd,
      ...(deps.modelArg ? { model: deps.modelArg } : {}),
      ...(t.effort ? { effort: t.effort } : {}),
      permissionMode: t.permissionMode ?? "auto",
      ...(deps.env ? { env: deps.env } : {}),
      // Melon's MCP bridge (§14.1) runs on this machine: an SSH host can't start it.
      ...(spec.mcp?.stdio && !deps.ssh ? { mcpServers: { [spec.mcp.name || "melon"]: spec.mcp.stdio } } : {}),
      launcher: deps.launcher ?? (deps.ssh ? sshCodexLauncher(deps.ssh.host, t.cwd, deps.ssh.auth) : localCodexLauncher()),
    });
  } catch (e) {
    if (e instanceof CodexThreadBusyError) throw await busy(t, deps, e);
    throw e;
  }
  return tapEvents(rt, (ev) => {
    if (!deps.onLegacy) return;
    for (const le of providerToLegacy(ev, deps.keyTypes ?? new Map())) deps.onLegacy(le);
  });
}

/** Codex refused a second writer (§7.3 hard guard): `native_session_busy` with whoever the monitor sees holding it. */
async function busy(t: ThreadRow, deps: CodexRuntimeDeps, e: CodexThreadBusyError): Promise<RpcError> {
  let obs: Observation | null = null;
  try {
    obs = await deps.holder(t.threadId);
  } catch {
    obs = null;
  }
  const seen = obs && (obs.state === "open_external" || obs.state === "running_external") ? obs : null;
  const holder: Holder = seen?.holder ?? { label: "another Codex client", since: Date.now(), confidence: "certain" };
  const details: NativeSessionBusyDetails = {
    state: seen?.state === "running_external" ? "running_external" : "open_external",
    holder,
    choices: ["follow", "queue", "fork", "take_over"],
  };
  return new RpcError("native_session_busy", e.message, details as unknown as Record<string, unknown>);
}
