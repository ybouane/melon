/**
 * The native Claude runtime for a thread (docs/AGENT-SESSIONS.md §10.4, WP2), as the RuntimeRegistry's factory builds
 * it: `ClaudeRuntime` from @melon/agent-adapters on this machine, with tool-result images stored beside the thread,
 * Melon's MCP server attached when the thread has one, and every event also projected for old clients
 * (`providerToLegacy`), as LegacyAdapterRuntime's raw events were. Plain-SSH Spaces keep the legacy adapter for now.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeRuntime, type ClaudeSdk } from "@melon/agent-adapters";
import type { AgentEvent, AgentImage, ItemType } from "@melon/types";
import { logWarn } from "../log.js";
import { providerToLegacy } from "./legacy.js";
import type { ThreadRow } from "./model.js";
import { tapEvents, type ProviderRuntime, type SpawnSpec } from "./runtimes.js";

export interface ClaudeRuntimeDeps {
  /** Stored secrets and the start request's own variables. */
  env?: Record<string, string>;
  /** The Thinking toggle of the start request. */
  thinking?: boolean;
  /** An untrusted folder with settings that run programs (modules/folderTrust.ts). */
  userSettingsOnly?: boolean;
  /** Where the thread's media lives (tool-result images; read back with `agents.media`). */
  mediaDir: string;
  /** MELON_RECORD_AGENT=1: raw SDK messages go to a jsonl here. */
  recordDir?: string;
  onLegacy?(e: AgentEvent): void;
  keyTypes?: Map<string, ItemType>;
  /** Tests: a scripted SDK. */
  sdk?: ClaudeSdk;
}

let mediaSeq = 0;

export function openClaudeRuntime(t: ThreadRow, spec: SpawnSpec, deps: ClaudeRuntimeDeps): ProviderRuntime {
  const mcp = spec.mcp;
  // An in-process SDK server can be connected once: the first query() gets `sdkServer`, any later one a fresh server.
  let sdkServerUsed = false;
  const mcpServer = (): unknown => {
    if (mcp?.sdkServer && !sdkServerUsed) {
      sdkServerUsed = true;
      return mcp.sdkServer;
    }
    return mcp?.newSdkServer?.() ?? (mcp?.stdio ? { type: "stdio", ...mcp.stdio } : undefined);
  };
  const storeImage = (img: { mime: string; data: string }): AgentImage => {
    const ref = `${Date.now()}-${++mediaSeq}.${(img.mime.split("/")[1] ?? "png").replace(/[^a-z0-9]/gi, "")}`;
    try {
      mkdirSync(deps.mediaDir, { recursive: true });
      writeFileSync(join(deps.mediaDir, ref), Buffer.from(img.data, "base64"));
      return { mime: img.mime, ref };
    } catch (e) {
      logWarn("agents", `could not store an image from ${t.threadId}`, e);
      return { mime: img.mime };
    }
  };
  const rt = new ClaudeRuntime({
    cwd: t.cwd,
    ...(t.model ? { model: t.model } : {}),
    permissionMode: t.permissionMode ?? "auto",
    ...(t.effort ? { effort: t.effort } : {}),
    ...(deps.thinking === false ? { thinking: false } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.userSettingsOnly ? { userSettingsOnly: true } : {}),
    mode: spec.mode,
    ...(spec.resumeId ? { resumeId: spec.resumeId } : {}),
    ...(spec.chosenId && spec.mode !== "resume" ? { sessionId: spec.chosenId } : {}),
    ...(spec.mode === "fork" && spec.atNativeId ? { resumeSessionAt: spec.atNativeId } : {}),
    ...(spec.resumeInterrupted ? { resumeInterrupted: true } : {}),
    ...(deps.recordDir ? { recordPath: join(deps.recordDir, `${t.threadId.replace(/[^\w-]/g, "_")}-${Date.now()}.jsonl`) } : {}),
    storeImage,
    ...(mcp && (mcp.sdkServer || mcp.newSdkServer || mcp.stdio)
      ? {
          extraOptions: () => {
            const server = mcpServer();
            return server ? { mcpServers: { [mcp.name]: server } } : {};
          },
        }
      : {}),
    ...(deps.sdk ? { sdk: deps.sdk } : {}),
  });
  const runtime: ProviderRuntime = rt;
  const keyTypes = deps.keyTypes ?? new Map<string, ItemType>();
  return tapEvents(runtime, (ev) => {
    if (!deps.onLegacy) return;
    // A tool row opens as soon as its call starts streaming (empty input) and again with the full input: old clients
    // get one tool_call, with the input.
    if (ev.t === "item.open" && ev.payload.tool && !ev.nativeId && isEmpty(ev.payload.input) && !keyTypes.has(ev.key)) return;
    for (const le of providerToLegacy(ev, keyTypes)) deps.onLegacy(le);
  });
}

const isEmpty = (v: unknown): boolean => !v || (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0);
