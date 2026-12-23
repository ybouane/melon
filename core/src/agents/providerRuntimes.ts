/**
 * Grok Build and Antigravity in the Core: where their account data lives, the sign-in / install actions Melon runs
 * itself, and their native runtimes as the RuntimeRegistry's factory builds them (events also projected for old
 * clients, as for Codex).
 */
import { join } from "node:path";
import {
  AntigravityRuntime,
  GrokRuntime,
  antigravityGeminiHome,
  cancelGrokSignIn,
  findAntigravity,
  antigravityHome,
  grokSignOut,
  installManagedAntigravity,
  probeProvider,
  setAntigravityHome,
  setGrokCredentialStore,
  startGrokSignIn,
} from "@melon/agent-adapters";
import { RpcError } from "@melon/rpc-protocol";
import type { AgentEvent, ItemType } from "@melon/types";
import { logWarn } from "../log.js";
import { deleteSecret, getSecret, setSecret } from "../secrets-store.js";
import { providerToLegacy } from "./legacy.js";
import type { ThreadRow } from "./model.js";
import { tapEvents, type ProviderRuntime, type SpawnSpec } from "./runtimes.js";

/** A dotted name: never handed to agent processes as an environment variable. */
const GROK_CREDENTIAL = "melon.grok.credential";

export function setUpNativeProviders(home: string): void {
  setGrokCredentialStore({
    load: () => getSecret(home, GROK_CREDENTIAL),
    save: (json) => setSecret(home, GROK_CREDENTIAL, json),
    clear: () => deleteSecret(home, GROK_CREDENTIAL),
  });
  setAntigravityHome(join(home, "antigravity"));
}

const recheck = (platform: string) => void probeProvider(platform, { force: true }).catch(() => {});

export async function providerAction(platform: string, action: "signIn" | "signOut" | "cancel" | "install"): Promise<{ url?: string }> {
  try {
    if (platform === "cursor") {
      if (action === "signIn") {
        const url = await startGrokSignIn((error) => {
          if (error) logWarn("agents", "Grok Build sign-in failed", error);
          recheck(platform);
        });
        return { url };
      }
      if (action === "signOut") grokSignOut();
      else if (action === "cancel") cancelGrokSignIn();
      recheck(platform);
      return {};
    }
    if (platform === "antigravity" && action === "install") {
      await installManagedAntigravity();
      recheck(platform);
      return {};
    }
  } catch (e) {
    throw new RpcError("unavailable", String((e as Error)?.message ?? e));
  }
  throw new RpcError("unavailable", `${platform} has no "${action}" step in Melon.`);
}

export interface NativeProviderDeps {
  /** The model argument (resolved from the thread's UI model id). */
  modelArg?: string;
  env: Record<string, string>;
  /** An untrusted folder with settings that run programs (modules/folderTrust.ts). */
  userSettingsOnly?: boolean;
  onLegacy?(e: AgentEvent): void;
  keyTypes?: Map<string, ItemType>;
}

export async function openNativeProviderRuntime(t: ThreadRow, spec: SpawnSpec, deps: NativeProviderDeps): Promise<ProviderRuntime> {
  // Neither has a native fork; a fork of one of their threads starts a new session.
  const resumeId = spec.mode === "resume" ? (spec.resumeId ?? spec.chosenId) : undefined;
  const options = {
    mode: resumeId ? ("resume" as const) : ("start" as const),
    ...(resumeId ? { resumeId } : {}),
    cwd: t.cwd,
    ...(deps.modelArg ? { model: deps.modelArg } : {}),
    ...(t.effort ? { effort: t.effort } : {}),
    permissionMode: t.permissionMode ?? "auto",
    env: deps.env,
    ...(deps.userSettingsOnly ? { userSettingsOnly: true } : {}),
    ...(spec.mcp?.stdio ? { mcpServers: { [spec.mcp.name || "melon"]: spec.mcp.stdio } } : {}),
  };
  let runtime: ProviderRuntime;
  if (t.provider === "cursor") runtime = await GrokRuntime.open(options);
  else {
    const binary = await findAntigravity(antigravityHome(), { ...process.env, ...deps.env });
    if (!binary) throw new RpcError("unavailable", "Google's Antigravity runtime isn't installed. Install it from the agent's setup card.");
    runtime = await AntigravityRuntime.open({ ...options, binary: binary.path, geminiHome: antigravityGeminiHome() });
  }
  return tapEvents(runtime, (ev) => {
    if (!deps.onLegacy) return;
    for (const le of providerToLegacy(ev, deps.keyTypes ?? new Map())) deps.onLegacy(le);
  });
}
