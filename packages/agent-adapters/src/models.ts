/**
 * Model registry + harness routing (PLAN.md §7). The UI presents *models*; the Core routes each
 * to the right *harness* behind the scenes: Claude models → Claude Code (dash-p), GPT models →
 * Codex, Cursor models → cursor-agent, plus a mock for offline/CI. One agent UI, the correct SDK
 * underneath the selected model.
 *
 * Model ids/args are best-effort and easy to edit — adjust as providers add/rename models.
 */
import type { AdapterId, ModelInfo, PlatformInfo } from "@melon/types";
import { which } from "./util.js";

export interface ModelSpec {
  id: string;
  label: string;
  harness: AdapterId;
  /** What gets passed to the harness to select the model (CLI --model / SDK config). */
  modelArg: string;
}

export const MODELS: ModelSpec[] = [
  // Claude → Claude Code harness via @ybouane/dash-p (drives the `claude` CLI).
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

/** The CLI each harness needs installed (null = none). */
const HARNESS_BIN: Record<string, string | null> = {
  claude: "claude", // dash-p drives the claude CLI
  codex: "codex", // codex-sdk spawns the codex CLI
  cursor: "cursor-agent",
  opencode: "opencode",
  mock: null,
};

export function resolveModel(id: string): ModelSpec {
  const m = MODELS.find((x) => x.id === id);
  if (!m) throw new Error(`unknown model: ${id}`);
  return m;
}

/** The registry with an `available` flag per model (its harness CLI is installed). */
export async function availableModels(): Promise<ModelInfo[]> {
  const cache = new Map<string, boolean>();
  const check = async (h: string): Promise<boolean> => {
    if (cache.has(h)) return cache.get(h)!;
    const bin = HARNESS_BIN[h];
    const ok = bin == null ? true : (await which(bin)) !== null;
    cache.set(h, ok);
    return ok;
  };
  const out: ModelInfo[] = [];
  for (const m of MODELS) {
    out.push({ id: m.id, label: m.label, harness: m.harness, available: await check(m.harness) });
  }
  return out;
}

/** Platforms (harnesses) with their models — what the new-session picker shows. */
export async function availablePlatforms(): Promise<PlatformInfo[]> {
  const models = await availableModels();
  const byHarness = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const list = byHarness.get(m.harness) ?? [];
    list.push(m);
    byHarness.set(m.harness, list);
  }
  const ids = [...byHarness.keys()].sort(
    (a, b) => (PLATFORM_ORDER.indexOf(a) + 1 || 99) - (PLATFORM_ORDER.indexOf(b) + 1 || 99),
  );
  return ids.map((id) => {
    const list = byHarness.get(id) ?? [];
    return { id, label: PLATFORM_LABELS[id] ?? id, models: list, available: list.some((m) => m.available) };
  });
}
