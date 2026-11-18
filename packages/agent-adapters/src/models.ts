/**
 * Model registry + harness routing (PLAN.md §7). The UI presents *models*; the Core routes each
 * to the right *harness* behind the scenes: Claude models → Claude Code (Agent SDK), GPT models →
 * Codex, Cursor models → cursor-agent, plus a mock for offline/CI. One agent UI, the correct SDK
 * underneath the selected model.
 *
 * Model ids/args are best-effort and easy to edit — adjust as providers add/rename models.
 */
import type { AdapterId, ModelInfo, PlatformInfo } from "@melon/types";
import { which } from "./util.js";
import { findClaudeBinary, findCodexBinary, findCursorBinary, findOpenCodeBinary, probeProvider } from "./detect.js";

export interface ModelSpec {
  id: string;
  label: string;
  harness: AdapterId;
  /** What gets passed to the harness to select the model (CLI --model / SDK config). */
  modelArg: string;
}

export const MODELS: ModelSpec[] = [
  // Claude → Claude Code harness via @anthropic-ai/claude-agent-sdk.
  { id: "claude-opus-4-8", label: "Claude Opus 4.8", harness: "claude", modelArg: "opus" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", harness: "claude", modelArg: "sonnet" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", harness: "claude", modelArg: "haiku" },

  // GPT / OpenAI → Codex harness via @openai/codex-sdk (spawns the `codex` CLI).
  { id: "gpt-5-codex", label: "GPT-5 Codex", harness: "codex", modelArg: "gpt-5-codex" },
  { id: "gpt-5", label: "GPT-5", harness: "codex", modelArg: "gpt-5" },
  { id: "o4-mini", label: "o4-mini", harness: "codex", modelArg: "o4-mini" },

  // Cursor → cursor-agent (itself routes to many providers).
  { id: "cursor-auto", label: "Cursor · Auto", harness: "cursor", modelArg: "auto" },
  { id: "cursor-sonnet", label: "Cursor · Claude Sonnet", harness: "cursor", modelArg: "sonnet" },
  { id: "cursor-gpt5", label: "Cursor · GPT-5", harness: "cursor", modelArg: "gpt-5" },

  // OpenCode → provider-agnostic CLI (bring-your-own-key). Optional.
  { id: "opencode", label: "OpenCode (BYO key)", harness: "opencode", modelArg: "" },
  // No mock harness: Melon's orchestrator always drives a real platform.
];

const PLATFORM_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};
const PLATFORM_ORDER = ["claude", "codex", "cursor", "opencode"];

/** Per-platform onboarding (install command · auth method · docs · context window). */
const PLATFORM_ONBOARD: Record<
  string,
  {
    installHint: string;
    /** Updates the CLI in place (shown when it is too old for Melon). */
    updateHint?: string;
    auth: "oauth" | "apikey" | "none";
    authHint?: string;
    apiKeyEnv?: string;
    docsUrl: string;
    contextWindow: number;
  }
> = {
  claude: {
    installHint: "npm install -g @anthropic-ai/claude-code",
    updateHint: "claude update",
    auth: "oauth",
    authHint: "claude auth login", // signs in with the Claude subscription; the Sign in button runs this in a terminal
    apiKeyEnv: "ANTHROPIC_API_KEY", // optional alternative to the subscription OAuth flow
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code",
    contextWindow: 200_000,
  },
  codex: {
    installHint: "npm install -g @openai/codex",
    updateHint: "npm install -g @openai/codex@latest",
    auth: "oauth",
    authHint: "codex login",
    apiKeyEnv: "OPENAI_API_KEY", // optional alternative to `codex login`
    docsUrl: "https://github.com/openai/codex",
    contextWindow: 272_000,
  },
  cursor: {
    installHint: "curl https://cursor.com/install -fsS | bash",
    updateHint: "cursor-agent update",
    auth: "oauth",
    authHint: "cursor-agent login",
    docsUrl: "https://docs.cursor.com/cli",
    contextWindow: 200_000,
  },
  opencode: {
    installHint: "npm install -g opencode-ai",
    updateHint: "opencode upgrade",
    auth: "apikey",
    apiKeyEnv: "OPENROUTER_API_KEY",
    authHint: "opencode auth login",
    docsUrl: "https://opencode.ai/docs",
    contextWindow: 200_000,
  },
};

/** The CLI each harness needs installed (null = none). */
const HARNESS_BIN: Record<string, string | null> = {
  claude: "claude", // Agent SDK drives the claude binary
  codex: "codex", // codex-sdk spawns the codex CLI
  cursor: "cursor-agent",
  opencode: "opencode",
  mock: null,
};

/** Infer the harness for a dynamically-detected model id not in the curated MODELS list. */
function inferHarness(id: string): AdapterId {
  if (/^(claude|anthropic)/i.test(id)) return "claude";
  if (/^(gpt|o\d|chatgpt|codex|text-|davinci)/i.test(id)) return "codex";
  if (/^cursor/i.test(id)) return "cursor";
  return "claude";
}

export function resolveModel(id: string): ModelSpec {
  const m = MODELS.find((x) => x.id === id);
  if (m) return m;
  // A dynamically-detected model (detectModels, below) isn't in the curated list — infer its harness from
  // the id and pass the id straight through as the model arg (the CLIs accept full model ids).
  const harness = inferHarness(id);
  return { id, label: id, harness, modelArg: id };
}

/** Curated fallback models for one platform (when live detection isn't possible). */
function staticModelsFor(platform: string): ModelInfo[] {
  return MODELS.filter((m) => m.harness === platform).map((m) => ({
    id: m.id,
    label: m.label,
    harness: m.harness,
    available: true,
  }));
}

async function fetchJSON(url: string, headers: Record<string, string>, timeoutMs = 6000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Dynamic model detection (PLAN.md §7): once a platform is AUTHENTICATED, return the models the user
 * ACTUALLY has access to. The mechanism is per-platform — when an API key is present we query that
 * provider's REST model list (the real entitlement); otherwise (OAuth/subscription login, which has no
 * public model endpoint) we fall back to the curated default list. Never throws — always yields a usable
 * list so the picker is never empty.
 */
export async function detectModels(
  platform: string,
  env: Record<string, string | undefined> = process.env,
): Promise<ModelInfo[]> {
  try {
    // The harness knows best which models this account can use (Claude init / Codex model/list).
    const probe = await probeProvider(platform);
    const live = probe?.models.filter((m) => !m.hidden) ?? [];
    if (live.length) return live;
    if (platform === "claude") {
      const key = env.ANTHROPIC_API_KEY;
      if (!key) return staticModelsFor("claude");
      const data = (await fetchJSON("https://api.anthropic.com/v1/models", {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      })) as { data?: Array<{ id: string; display_name?: string }> } | null;
      const rows = data?.data ?? [];
      if (rows.length === 0) return staticModelsFor("claude");
      return rows.map((m) => ({
        id: m.id,
        label: m.display_name ?? m.id,
        harness: "claude" as AdapterId,
        available: true,
      }));
    }
    if (platform === "codex") {
      const key = env.OPENAI_API_KEY;
      if (!key) return staticModelsFor("codex");
      const data = (await fetchJSON("https://api.openai.com/v1/models", {
        authorization: `Bearer ${key}`,
      })) as { data?: Array<{ id: string }> } | null;
      const rows = data?.data ?? [];
      // Keep only chat/reasoning models Codex can drive; drop embeddings/audio/image/moderation/realtime.
      const keep = /^(gpt-5|gpt-4|o4|o3|o1|codex)/i;
      const drop =
        /(embedding|whisper|tts|audio|realtime|image|dall-e|moderation|transcribe|search|babbage|davinci-002)/i;
      const ids = rows.map((m) => m.id).filter((id) => keep.test(id) && !drop.test(id));
      if (ids.length === 0) return staticModelsFor("codex");
      ids.sort();
      return ids.map((id) => ({ id, label: id, harness: "codex" as AdapterId, available: true }));
    }
    // Cursor / OpenCode have no simple keyed model endpoint — use the curated list.
    return staticModelsFor(platform);
  } catch {
    return staticModelsFor(platform);
  }
}

/** Probed platforms have live health + the models the account really has; the rest fall back to `which`. */
async function platformEntry(id: string, force: boolean): Promise<PlatformInfo> {
  const ob = PLATFORM_ONBOARD[id];
  const curated = staticModelsFor(id);
  const base = {
    id: id as AdapterId,
    label: PLATFORM_LABELS[id] ?? id,
    installHint: ob?.installHint,
    updateHint: ob?.updateHint,
    auth: ob?.auth,
    authHint: ob?.authHint,
    apiKeyEnv: ob?.apiKeyEnv,
    docsUrl: ob?.docsUrl,
    contextWindow: ob?.contextWindow,
  };
  const probe = await probeProvider(id, { force });
  if (probe) {
    const live = probe.models.filter((m) => !m.hidden);
    const usable = probe.health.status === "ready" || probe.health.status === "warning";
    const models = (live.length ? live : curated).map((m) => ({ ...m, available: usable }));
    return { ...base, models, available: usable && probe.health.installed, health: probe.health };
  }
  const bin = HARNESS_BIN[id];
  const ok = bin == null ? true : (await which(bin)) !== null;
  return { ...base, models: curated.map((m) => ({ ...m, available: ok })), available: ok };
}

/** Platforms (harnesses) with their models and live health — what the new-session picker shows. */
export async function availablePlatforms(opts: { force?: boolean } = {}): Promise<PlatformInfo[]> {
  const ids = [...new Set(MODELS.map((m) => m.harness))].sort(
    (a, b) => (PLATFORM_ORDER.indexOf(a) + 1 || 99) - (PLATFORM_ORDER.indexOf(b) + 1 || 99),
  );
  return Promise.all(ids.map((id) => platformEntry(id, opts.force ?? false)));
}

/** Every selectable model with its `available` flag. */
export async function availableModels(): Promise<ModelInfo[]> {
  return (await availablePlatforms()).flatMap((p) => p.models);
}

/** The binary a harness will run (PATH hit, app bundle, …) so adapters launch what detection found. */
export async function harnessBinary(harness: string): Promise<string | null> {
  if (harness === "claude") return findClaudeBinary();
  if (harness === "codex") return findCodexBinary();
  if (harness === "cursor") return findCursorBinary();
  if (harness === "opencode") return findOpenCodeBinary();
  const bin = HARNESS_BIN[harness];
  return bin ? which(bin) : null;
}
