/**
 * Agents pane (PLAN.md §7, §13) — a premium coding-agent chat on par with Claude Code / Codex.
 *
 * A session picks a PLATFORM up front (Claude | Codex | …), fixed for its life; the MODEL and
 * permission mode can change mid-session. Claude is driven by @ybouane/dash-p (the real, logged-in
 * `claude` TUI) as ONE long-lived multi-turn session. The pane renders markdown + code, collapsible
 * tool-call cards, live token streaming, and inline permission prompts; the composer has command
 * history (↑/↓), Enter-to-send / Shift+Enter newline, and a control footer (mode · model · stop).
 * The tab title + favicon reflect the session state (processing · needs-you · done).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { useClient, useCoreEvent } from "@melon/client";
import type { AgentEvent, AgentRun, AgentRunId, AgentState, PlatformInfo } from "@melon/types";
import { paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";
import { EffortSlider, type Effort } from "../components/EffortSlider.js";

const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const lsSet = (k: string, v: string): void => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
};
const kfmt = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));

marked.setOptions({ gfm: true, breaks: true });

/** Group consecutive tool calls into ONE collapsible block (summarised as "N tool calls" when folded, so
 *  a finished run doesn't leave a stack of empty hr-like cards). Messages/permissions render inline. */
function renderBlocks(
  items: Item[],
  onRespond: (id: string, allow: boolean) => void,
  busy: boolean,
  openFile: (p: string) => void,
): ReactNode[] {
  const out: ReactNode[] = [];
  let group: Extract<Item, { kind: "tool" }>[] = [];
  const flush = (key: string, live: boolean) => {
    if (!group.length) return;
    out.push(<ToolGroup key={key} tools={group} live={live} />);
    group = [];
  };
  items.forEach((it, i) => {
    if (it.kind === "tool") {
      group.push(it);
      return;
    }
    // The trailing tool group is "live" only while the agent is still working.
    flush(`g${i}`, false);
    if (it.kind === "perm") out.push(<Row key={i} item={it} onRespond={onRespond} openFile={openFile} />);
    else out.push(<Row key={i} item={it} onRespond={onRespond} openFile={openFile} />);
  });
  flush("gEnd", busy);
  return out;
}

// ── Platform brand logos (official SVG marks, simple-icons) ──────────────────────────────────────
const PLATFORM_LOGOS: Record<string, { d: string; color: string }> = {
  claude: {
    color: "#D97757",
    d: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
  },
  codex: {
    color: "#e6e7ea",
    d: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
  },
  cursor: {
    color: "#cfd2d6",
    d: "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23",
  },
  opencode: {
    color: "#9b8cff",
    d: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm2.6 4.4 2.4 2.4-2.4 2.4M11.5 15.2H17",
  },
};
function PlatformLogo({ id, size = 20 }: { id: string; size?: number }): ReactNode {
  const l = PLATFORM_LOGOS[id];
  if (!l) return <span className="agent-logo-fallback">{id.slice(0, 1).toUpperCase()}</span>;
  const fillMode =
    id === "opencode"
      ? `fill="none" stroke="${l.color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"`
      : `fill="${l.color}"`;
  return (
    <span
      className="agent-logo"
      dangerouslySetInnerHTML={{
        __html: `<svg viewBox="0 0 24 24" width="${size}" height="${size}"><path ${fillMode} d="${l.d}"/></svg>`,
      }}
    />
  );
}

/** Premium animated indicator — a dual-arc conic ring with a soft glow (not the overused spinner glyph). */
function Spinner({ size = 14, color }: { size?: number; color?: string }): ReactNode {
  return (
    <span
      className="agent-spinner"
      style={{ width: size, height: size, ...(color ? { ["--sp" as string]: color } : {}) }}
    />
  );
}

// ── State → visual language ──────────────────────────────────────────────────────────────────
const STATE_META: Record<AgentState, { label: string; color: string }> = {
  thinking: { label: "Thinking", color: "#f5b342" },
  running: { label: "Working", color: "#57c7ff" },
  waiting: { label: "Needs you", color: "#ff9f43" },
  done: { label: "Ready", color: "#5af78e" },
  error: { label: "Error", color: "#ff5c57" },
};
// Compact glyphs used only for the tab/window title prefix.
const STATE_GLYPH: Record<AgentState, string> = { thinking: "◍", running: "◍", waiting: "●", done: "✓", error: "✕" };

const SLASH_COMMANDS = [
  { cmd: "/compact", desc: "Summarise to free up context" },
  { cmd: "/clear", desc: "Start fresh (clears history)" },
  { cmd: "/cost", desc: "Token usage & cost this session" },
  { cmd: "/model", desc: "Switch the model" },
  { cmd: "/init", desc: "Generate an AGENTS/CLAUDE.md" },
  { cmd: "/review", desc: "Review the recent changes" },
  { cmd: "/diff", desc: "Show the working-tree diff" },
  { cmd: "/test", desc: "Run the project's tests" },
  { cmd: "/memory", desc: "Edit project memory" },
  { cmd: "/agents", desc: "Manage subagents" },
  { cmd: "/mcp", desc: "MCP servers & tools" },
  { cmd: "/help", desc: "List every command" },
];
// Project-local custom slash commands (e.g. /goal) live in .claude/commands and aren't enumerable here,
// but typing any "/name" still sends it through — the inline menu just autocompletes the known ones.
// Composer control icons (premium footer).
const ICON = {
  plus: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  send: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="13" height="13"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor"/></svg>',
  shield:
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.4-3 7.6-7 9-4-1.4-7-4.6-7-9V6z"/></svg>',
  warn: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 16H3z"/><path d="M12 10v4M12 17h.01"/></svg>',
};
const PERM_MODES = [
  { id: "plan", label: "Plan", desc: "Read-only — proposes a plan first" },
  { id: "default", label: "Ask", desc: "Asks before each action" },
  { id: "acceptEdits", label: "Accept edits", desc: "Auto-approves file edits" },
  { id: "bypassPermissions", label: "Full access", desc: "No prompts — use with care" },
];
const PERM_LABEL: Record<string, string> = Object.fromEntries(PERM_MODES.map((m) => [m.id, m.label]));

/**
 * Per-harness reasoning capabilities, so the effort/thinking controls match the selected model:
 *  • Claude — a discrete effort scale (low…max, mapped to a thinking-token budget) PLUS a separate
 *    "extended thinking" on/off toggle.
 *  • Codex / OpenAI o-series — inherent reasoning effort (low/medium/high; no "max", no toggle).
 *  • Others (Cursor/OpenCode) — a basic low/medium/high effort, no extended-thinking toggle.
 */
function modelCaps(harness?: string): { efforts: Effort[]; thinking: boolean } {
  if (harness === "claude") return { efforts: ["low", "medium", "high", "max"], thinking: true };
  return { efforts: ["low", "medium", "high"], thinking: false };
}

/** A square SVG dot data-URI in the state colour — used as the live tab favicon. */
function faviconFor(state: AgentState): string {
  const c = STATE_META[state].color;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="11" fill="${c}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false }) as string);
}

// ── Conversation model: fold the raw event stream into ordered render items ─────────────────────
type Item =
  | { kind: "msg"; role: "user" | "assistant" | "system"; text: string; streaming?: boolean }
  | { kind: "tool"; id: string; tool: string; args: unknown; result?: unknown; isError?: boolean; done: boolean }
  | { kind: "perm"; id: string; question: string; options: string[] };

function buildItems(
  events: AgentEvent[],
  resolvedPerms: Set<string>,
): { items: Item[]; usage?: { i: number; o: number; cost?: number } } {
  const items: Item[] = [];
  let delta = "";
  let usage: { i: number; o: number; cost?: number } | undefined;
  const flushDelta = (): void => {
    if (delta) {
      items.push({ kind: "msg", role: "assistant", text: delta, streaming: true });
      delta = "";
    }
  };
  for (const e of events) {
    switch (e.t) {
      case "delta":
        delta += e.text;
        break;
      case "message":
        // A full assistant message supersedes any streamed buffer for the same turn.
        if (e.role === "assistant") delta = "";
        items.push({ kind: "msg", role: e.role, text: e.text });
        break;
      case "tool_call":
        flushDelta();
        items.push({ kind: "tool", id: e.id, tool: e.tool, args: e.args, done: false });
        break;
      case "tool_result": {
        const t = [...items].reverse().find((x) => x.kind === "tool" && x.id === e.id) as
          Extract<Item, { kind: "tool" }> | undefined;
        if (t) {
          t.result = e.result;
          t.isError = e.isError;
          t.done = true;
        }
        break;
      }
      case "permission_request":
        if (!resolvedPerms.has(e.id))
          items.push({
            kind: "perm",
            id: e.id,
            question: e.tool,
            options: Array.isArray(e.args) ? (e.args as string[]) : [],
          });
        break;
      case "usage":
        usage = { i: e.inputTokens, o: e.outputTokens, cost: e.costUsd };
        break;
      default:
        break;
    }
  }
  // Trailing in-progress stream.
  if (delta) items.push({ kind: "msg", role: "assistant", text: delta, streaming: true });
  return { items, usage };
}

function previewArgs(args: unknown): string {
  if (args == null) return "";
  if (typeof args === "string") return args;
  try {
    const s = JSON.stringify(args);
    return s.length > 80 ? s.slice(0, 80) + "…" : s;
  } catch {
    return "";
  }
}

export function AgentsPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);

  const [platforms, setPlatforms] = useState<PlatformInfo[]>([]);
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [activeRun, setActiveRun] = useState<AgentRunId | null>(null);
  const [eventsByRun, setEventsByRun] = useState<Record<string, AgentEvent[]>>({});
  const [resolved, setResolved] = useState<Set<string>>(new Set());
  const [composer, setComposer] = useState("");
  const [creating, setCreating] = useState(true); // start in the new-session flow
  // Defaults persist across sessions — the last platform/model/engine/effort becomes the new default.
  const [draftPlatform, setDraftPlatform] = useState<string | null>(() => lsGet("melon.agent.platform"));
  const [draftModel, setDraftModel] = useState<string>(() => lsGet("melon.agent.model") ?? "");
  const [permMode, setPermMode] = useState<string>("default");
  // Claude engine: dash-p (your Claude subscription via the TUI) is the DEFAULT; the official Agent SDK
  // (API-token pricing) is opt-in.
  const [backend, setBackend] = useState<"sdk" | "dashp">(
    () => (lsGet("melon.agent.backend") as "sdk" | "dashp") ?? "dashp",
  );
  const [effort, setEffort] = useState<Effort>(() => (lsGet("melon.agent.effort") as Effort) ?? "high");
  // Persist the picks so they're the default next time.
  useEffect(() => {
    if (draftPlatform) lsSet("melon.agent.platform", draftPlatform);
  }, [draftPlatform]);
  useEffect(() => {
    if (draftModel) lsSet("melon.agent.model", draftModel);
  }, [draftModel]);
  useEffect(() => {
    lsSet("melon.agent.backend", backend);
  }, [backend]);
  useEffect(() => {
    lsSet("melon.agent.effort", effort);
  }, [effort]);
  // When platforms load, default to a sensible platform/model if none (or an invalid one) is selected.
  useEffect(() => {
    if (platforms.length === 0) return;
    let p = draftPlatform;
    if (!p || !platforms.some((x) => x.id === p)) {
      p = (platforms.find((x) => x.available) ?? platforms[0])?.id ?? null;
      if (p) setDraftPlatform(p);
    }
    const pl = platforms.find((x) => x.id === p);
    if (pl && !pl.models.some((m) => m.id === draftModel)) {
      const m = pl.models.find((x) => x.available) ?? pl.models[0];
      if (m) setDraftModel(m.id);
    }
  }, [platforms, draftPlatform]); // eslint-disable-line react-hooks/exhaustive-deps
  const [thinking, setThinking] = useState(true);
  const [slashSel, setSlashSel] = useState(0); // highlighted inline slash item
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [menuOpen, setMenuOpen] = useState<"perm" | "model" | null>(null); // footer popover
  const [attachments, setAttachments] = useState<{ name: string; dataUrl: string }[]>([]);
  const imgInput = useRef<HTMLInputElement>(null);

  const listEndRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<string[]>([]);
  const histIdxRef = useRef(-1);

  const refreshRuns = useCallback(() => {
    if (!spaceId) return;
    client
      .call("agents.list", { spaceId })
      .then(setRuns)
      .catch(() => {});
  }, [client, spaceId]);

  useEffect(() => {
    client
      .call("agents.platforms", {})
      .then((p) => {
        setPlatforms(p);
        const firstAvail = p.find((x) => x.available) ?? p[0];
        if (firstAvail) {
          setDraftPlatform((cur) => cur ?? firstAvail.id);
          const m = firstAvail.models.find((x) => x.available) ?? firstAvail.models[0];
          if (m) setDraftModel((cur) => cur || m.id);
        }
      })
      .catch(() => {});
    refreshRuns();
  }, [client, refreshRuns]);

  // Dynamic model detection (PLAN.md §7) — once a platform is authenticated, ask the Core for the models
  // the user ACTUALLY has access to (it queries the provider per-platform when an API key is set, else
  // returns the curated list) and merge them into the picker. The detectedRef guards against re-running on
  // the platforms-state churn; `force` re-detects after a sign-in / key change.
  const detectedRef = useRef<Set<string>>(new Set());
  const detectFor = useCallback(
    (platformId: string | null, force = false) => {
      if (!platformId) return;
      if (!force && detectedRef.current.has(platformId)) return;
      detectedRef.current.add(platformId);
      client
        .call("agents.detectModels", { platform: platformId })
        .then((models) => {
          if (models && models.length)
            setPlatforms((prev) => prev.map((x) => (x.id === platformId ? { ...x, models } : x)));
        })
        .catch(() => {
          detectedRef.current.delete(platformId);
        });
    },
    [client],
  );
  // Detect when the selected platform changes (auth is usually already done by then).
  useEffect(() => {
    detectFor(draftPlatform);
  }, [draftPlatform, detectFor]);
  const recheck = useCallback(() => {
    client
      .call("agents.platforms", {})
      .then((p) => {
        setPlatforms(p);
        detectFor(draftPlatform, true);
      })
      .catch(() => {});
  }, [client, draftPlatform, detectFor]);

  useCoreEvent("agent.updated", () => refreshRuns());
  useCoreEvent("agent.event", (p) => {
    setEventsByRun((m) => ({ ...m, [p.runId]: [...(m[p.runId] ?? []), p.event] }));
  });

  // Load transcript history when switching to a session we haven't streamed yet.
  useEffect(() => {
    if (!activeRun) return;
    if (eventsByRun[activeRun]) return;
    client
      .call("agents.history", { runId: activeRun })
      .then((evs) => {
        setEventsByRun((m) => (m[activeRun] ? m : { ...m, [activeRun]: evs }));
      })
      .catch(() => {});
  }, [client, activeRun, eventsByRun]);

  const current = activeRun ? (runs.find((r) => r.id === activeRun) ?? null) : null;
  const events = activeRun ? (eventsByRun[activeRun] ?? []) : [];
  const { items, usage } = useMemo(() => buildItems(events, resolved), [events, resolved]);
  const state: AgentState = current?.state ?? "done";
  const busy = state === "thinking" || state === "running";

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [items.length, activeRun]);

  // Reflect session state in the tab title + favicon.
  useEffect(() => {
    if (creating || !current) {
      document.title = "Agent";
      return;
    }
    document.title = `${STATE_GLYPH[state]} ${current.title || "Agent"}`;
    let link = document.querySelector<HTMLLinkElement>("link#agent-favicon");
    if (!link) {
      link = document.createElement("link");
      link.id = "agent-favicon";
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = faviconFor(state);
  }, [creating, current, state]);

  // Upload any attached images into the project and return [text + image-path references] (every harness
  // can then Read the image by path — works local + remote without a per-adapter content model).
  const withAttachments = async (text: string): Promise<string> => {
    if (!attachments.length || !spaceId) return text;
    const refs: string[] = [];
    for (const a of attachments) {
      const dataBase64 = a.dataUrl.split(",")[1] ?? "";
      const path = `.melon/attachments/${Date.now()}-${a.name.replace(/[^\w.-]/g, "_")}`;
      try {
        await client.call("fs.upload", { spaceId, path, dataBase64 });
        refs.push(path);
      } catch {
        /* ignore */
      }
    }
    setAttachments([]);
    return refs.length ? `${text}\n\n${refs.map((p) => `[Attached image: ${p}]`).join("\n")}` : text;
  };

  const startSession = async (firstPrompt: string) => {
    if (!spaceId || !draftPlatform || !draftModel || (!firstPrompt.trim() && !attachments.length)) return;
    const prompt = await withAttachments(firstPrompt || "(see attached image)");
    const run = await client.call("agents.start", {
      spaceId,
      model: draftModel,
      request: { cwd: ".", prompt, extra: { permissionMode: permMode, backend, effort, thinking } },
    });
    historyRef.current = [firstPrompt];
    histIdxRef.current = -1;
    setActiveRun(run.id);
    setCreating(false);
    setComposer("");
    refreshRuns();
  };

  const send = () => {
    const text = composer.trim();
    if (!text && !attachments.length) return;
    if (creating || !activeRun) {
      void startSession(text);
      return;
    }
    historyRef.current.unshift(text);
    histIdxRef.current = -1;
    setComposer("");
    void withAttachments(text)
      .then((msg) => client.call("agents.sendMessage", { runId: activeRun, text: msg }))
      .catch(() => {});
  };

  // Inline slash autocomplete (Claude Code-style): the menu is derived from the composer text when it
  // starts with "/" and has no space yet. Selecting inserts the command + a space (ready for args / ⏎).
  const slashMatch = /^\/(\S*)$/.exec(composer);
  const slashItems = slashMatch
    ? SLASH_COMMANDS.filter((s) => s.cmd.slice(1).toLowerCase().startsWith(slashMatch[1]!.toLowerCase()))
    : [];
  const showSlash = slashItems.length > 0 && !slashDismissed;
  const slashIdx = Math.min(slashSel, Math.max(0, slashItems.length - 1));
  const selectSlash = (cmd: string) => {
    setComposer(cmd + " ");
    setSlashDismissed(true);
    setSlashSel(0);
    requestAnimationFrame(() => taRef.current?.focus());
  };
  const attachImages = async (files: FileList | File[]) => {
    const add: { name: string; dataUrl: string }[] = [];
    for (const f of Array.from(files)) {
      if (!f.type.startsWith("image/")) continue;
      add.push({
        name: f.name || "image.png",
        dataUrl: await new Promise<string>((r) => {
          const fr = new FileReader();
          fr.onload = () => r(String(fr.result));
          fr.readAsDataURL(f);
        }),
      });
    }
    if (add.length) setAttachments((a) => [...a, ...add]);
  };

  const stop = () => {
    if (activeRun) void client.call("agents.interrupt", { runId: activeRun }).catch(() => {});
  };
  // Open a file referenced in agent output as a native editor tab.
  const openFile = useCallback(
    (path: string) => {
      window.open(toolURL("editor", spaceId ? { spaceId, path } : { path }), "_blank");
    },
    [spaceId],
  );

  const respond = (id: string, allow: boolean) => {
    if (!activeRun) return;
    void client
      .call("agents.permission", {
        runId: activeRun,
        requestId: id,
        decision: allow ? { decision: "allow" } : { decision: "deny" },
      })
      .catch(() => {});
    setResolved((s) => new Set(s).add(id));
  };

  const changeModel = (model: string) => {
    setDraftModel(model);
    if (activeRun && !creating) void client.call("agents.setModel", { runId: activeRun, model }).catch(() => {});
  };
  const changePerm = (mode: string) => {
    setPermMode(mode);
    if (activeRun && !creating) void client.call("agents.setPermission", { runId: activeRun, mode }).catch(() => {});
  };

  const onComposerKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // The inline slash menu owns the arrow/enter/tab keys while it's open.
    if (showSlash) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashSel((s) => (s + 1) % slashItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashSel((s) => (s - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        selectSlash(slashItems[slashIdx]!.cmd);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
      return;
    }
    // ↑/↓ flip through previous prompts when the caret is at the start/end (Claude Code behaviour).
    const ta = e.currentTarget;
    if (e.key === "ArrowUp" && ta.selectionStart === 0 && historyRef.current.length) {
      e.preventDefault();
      histIdxRef.current = Math.min(histIdxRef.current + 1, historyRef.current.length - 1);
      setComposer(historyRef.current[histIdxRef.current] ?? "");
    } else if (e.key === "ArrowDown" && ta.selectionStart === ta.value.length && histIdxRef.current >= 0) {
      e.preventDefault();
      histIdxRef.current -= 1;
      setComposer(histIdxRef.current < 0 ? "" : (historyRef.current[histIdxRef.current] ?? ""));
    }
  };

  // Autogrow the textarea: ONE row when empty, growing to a 180px cap. useLayoutEffect runs pre-paint
  // (no flash), and the scrollHeight>0 guard means a not-yet-laid-out element (opened in a background/
  // hidden tab) keeps the CSS one-row base instead of mis-measuring into a full-height box.
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const sh = ta.scrollHeight;
    if (sh > 0) ta.style.height = Math.min(Math.max(sh, 44), 180) + "px";
  }, [composer]);

  // Auto-focus the composer on mount and whenever this tab becomes visible/focused, so you can type
  // immediately after switching to the agent without clicking first.
  useEffect(() => {
    const focus = () => {
      if (document.visibilityState === "visible") requestAnimationFrame(() => taRef.current?.focus());
    };
    focus();
    document.addEventListener("visibilitychange", focus);
    window.addEventListener("focus", focus);
    window.addEventListener("pageshow", focus);
    return () => {
      document.removeEventListener("visibilitychange", focus);
      window.removeEventListener("focus", focus);
      window.removeEventListener("pageshow", focus);
    };
  }, []);

  // Close the footer popover (permission / model) on any outside click.
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [menuOpen]);

  // Keep the reasoning controls valid for the selected model: clamp the effort to the model's scale and
  // turn off extended thinking for models that don't have it (e.g. Codex/OpenAI).
  useEffect(() => {
    const ap = platforms.find((p) => p.id === (current?.adapter ?? draftPlatform));
    const mid = creating ? draftModel : (current?.model ?? draftModel);
    const caps = modelCaps(ap?.models.find((m) => m.id === mid)?.harness ?? ap?.id);
    if (!caps.efforts.includes(effort)) setEffort(caps.efforts[caps.efforts.length - 1]!);
    if (!caps.thinking && thinking) setThinking(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftModel, draftPlatform, current?.model, current?.adapter, creating, platforms]);

  if (!spaceId)
    return (
      <div className="agent">
        <div className="agent-empty">Agents run in a folder-backed Space.</div>
        <style>{CSS}</style>
      </div>
    );

  const activePlatform = platforms.find((p) => p.id === (current?.adapter ?? draftPlatform));
  const models = activePlatform?.models ?? [];
  const curModelId = creating ? draftModel : (current?.model ?? draftModel);
  const modelShort = (models.find((m) => m.id === curModelId)?.label ?? "Model").replace(/^Claude\s+/, "");
  const caps = modelCaps(models.find((m) => m.id === curModelId)?.harness ?? activePlatform?.id);
  const shownEffort = caps.efforts.includes(effort) ? effort : caps.efforts[caps.efforts.length - 1]!;

  return (
    <div className="agent">
      {/* Main column — the TAB itself IS the session (no session rail). */}
      <main className="agent-main">
        {!creating && current && (
          <header className="agent-head">
            <PlatformLogo id={current.adapter} />
            <span className="agent-head-title">{current.title || activePlatform?.label || "Agent"}</span>
            <span className="agent-head-state" style={{ color: STATE_META[state].color }}>
              {busy ? (
                <Spinner size={12} color={STATE_META[state].color} />
              ) : (
                <span className="agent-statedot" style={{ background: STATE_META[state].color }} />
              )}{" "}
              {STATE_META[state].label}
            </span>
            <span style={{ flex: 1 }} />
            <ContextMeter usage={usage} window={activePlatform?.contextWindow ?? 200_000} />
            <button
              className="agent-head-btn"
              title={
                usage
                  ? `Tokens — in ${usage.i.toLocaleString()} · out ${usage.o.toLocaleString()}${usage.cost != null ? ` · $${usage.cost.toFixed(3)}` : ""}\nClick to ask the agent for full usage (/cost)`
                  : "Check usage & cost (/cost)"
              }
              onClick={() => {
                if (activeRun)
                  void client.call("agents.sendMessage", { runId: activeRun, text: "/cost" }).catch(() => {});
              }}
            >
              {usage
                ? `↑${kfmt(usage.i)} ↓${kfmt(usage.o)}${usage.cost != null ? ` · $${usage.cost.toFixed(2)}` : ""}`
                : "Usage"}
            </button>
            <button
              className="agent-head-btn"
              title="Compact the conversation to free up context"
              onClick={() => {
                if (activeRun) {
                  void client.call("agents.sendMessage", { runId: activeRun, text: "/compact" }).catch(() => {});
                }
              }}
            >
              Compact
            </button>
            <button
              className="agent-head-btn"
              title="Start a new session in this tab"
              onClick={() => {
                setCreating(true);
                setActiveRun(null);
              }}
            >
              ＋ New
            </button>
          </header>
        )}
        {creating ? (
          <NewSession
            platforms={platforms}
            draftPlatform={draftPlatform}
            setDraftPlatform={(p) => {
              setDraftPlatform(p);
              const pl = platforms.find((x) => x.id === p);
              const m = pl?.models.find((x) => x.available) ?? pl?.models[0];
              if (m) setDraftModel(m.id);
            }}
            backend={backend}
            setBackend={setBackend}
            recent={runs}
            onContinue={(id) => {
              setActiveRun(id);
              setCreating(false);
            }}
            spaceId={spaceId}
            onRecheck={recheck}
            onKeyChanged={() => detectFor(draftPlatform, true)}
          />
        ) : (
          <div className="agent-log">
            {items.length === 0 && (
              <div className="agent-empty">Send a message to {activePlatform?.label ?? "the agent"}.</div>
            )}
            {renderBlocks(items, respond, busy, openFile)}
            {busy && (
              <div className="agent-typing">
                <Spinner size={13} color={STATE_META[state].color} /> {STATE_META[state].label}…
              </div>
            )}
            <div ref={listEndRef} />
          </div>
        )}

        {/* Composer — the field is the focal point; controls are a slim premium bar beneath it. */}
        <div className={`agent-composer ${busy ? "busy" : ""}`}>
          {attachments.length > 0 && (
            <div className="agent-attachments">
              {attachments.map((a, i) => (
                <div key={i} className="agent-attach" title={a.name}>
                  <img src={a.dataUrl} alt={a.name} />
                  <button onClick={() => setAttachments((arr) => arr.filter((_, j) => j !== i))}>×</button>
                </div>
              ))}
            </div>
          )}
          {/* Inline slash autocomplete — appears as you type "/" right inside the field (no separate button). */}
          {showSlash && (
            <div className="agent-slash-inline">
              {slashItems.map((s, i) => (
                <button
                  key={s.cmd}
                  className={`agent-slash-item ${i === slashIdx ? "on" : ""}`}
                  onMouseEnter={() => setSlashSel(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSlash(s.cmd);
                  }}
                >
                  <span className="agent-slash-cmd">{s.cmd}</span>
                  <span className="agent-slash-desc">{s.desc}</span>
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={taRef}
            value={composer}
            onChange={(e) => {
              setComposer(e.target.value);
              setSlashDismissed(false);
            }}
            onKeyDown={onComposerKey}
            onPaste={(e) => {
              // Attach pasted images. Some sources expose them as files, others only as clipboard items.
              const dt = e.clipboardData;
              const files = Array.from(dt.files).filter((f) => f.type.startsWith("image/"));
              const items = files.length
                ? []
                : Array.from(dt.items)
                    .filter((it) => it.type.startsWith("image/"))
                    .map((it) => it.getAsFile())
                    .filter((f): f is File => !!f);
              const imgs = files.length ? files : items;
              if (imgs.length) {
                e.preventDefault();
                void attachImages(imgs);
              }
            }}
            placeholder={
              creating
                ? `Describe a task for ${platforms.find((p) => p.id === draftPlatform)?.label ?? "the agent"}…`
                : "Reply…    /  for commands  ·  ↑ history  ·  ⏎ to send"
            }
            rows={1}
          />
          <div className="agent-bar">
            <button className="agent-circ ghost" title="Attach images" onClick={() => imgInput.current?.click()}>
              <span dangerouslySetInnerHTML={{ __html: ICON.plus }} />
            </button>
            <input
              ref={imgInput}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) void attachImages(e.target.files);
                e.currentTarget.value = "";
              }}
            />

            {/* permission mode (turns amber for Full access) */}
            <div className="agent-menuwrap">
              <button
                className={`agent-modebtn ${permMode === "bypassPermissions" ? "warn" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(menuOpen === "perm" ? null : "perm");
                }}
              >
                <span
                  className="agent-mode-ic"
                  dangerouslySetInnerHTML={{ __html: permMode === "bypassPermissions" ? ICON.warn : ICON.shield }}
                />
                <span>{PERM_LABEL[permMode] ?? "Ask"}</span>
                <span className="agent-caret">▾</span>
              </button>
              {menuOpen === "perm" && (
                <div className="agent-popmenu" onClick={(e) => e.stopPropagation()}>
                  {PERM_MODES.map((m) => (
                    <button
                      key={m.id}
                      className={permMode === m.id ? "on" : ""}
                      onClick={() => {
                        changePerm(m.id);
                        setMenuOpen(null);
                      }}
                    >
                      <span className="agent-pm-l">{m.label}</span>
                      <span className="agent-pm-d">{m.desc}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <span className="agent-spacer" />

            {/* model + reasoning effort + extended thinking, consolidated */}
            <div className="agent-menuwrap right">
              <button
                className="agent-modelbtn"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(menuOpen === "model" ? null : "model");
                }}
              >
                <span className="agent-mm">{modelShort}</span>
                <span className="agent-eff">{shownEffort[0]!.toUpperCase() + shownEffort.slice(1)}</span>
                <span className="agent-caret">▾</span>
              </button>
              {menuOpen === "model" && (
                <div className="agent-popmenu wide" onClick={(e) => e.stopPropagation()}>
                  <div className="agent-pm-h">Model</div>
                  {models.map((m) => (
                    <button
                      key={m.id}
                      className={curModelId === m.id ? "on" : ""}
                      disabled={!m.available}
                      onClick={() => changeModel(m.id)}
                    >
                      <span className="agent-pm-l">{m.label}</span>
                      {!m.available && <span className="agent-pm-d">not installed</span>}
                    </button>
                  ))}
                  <div className="agent-pm-h">Reasoning effort</div>
                  <div className="agent-effwrap">
                    <EffortSlider value={shownEffort} levels={caps.efforts} onChange={setEffort} />
                  </div>
                  {caps.thinking && (
                    <button className={`agent-thinkrow ${thinking ? "on" : ""}`} onClick={() => setThinking((t) => !t)}>
                      Extended thinking<span className="agent-think-state">{thinking ? "On" : "Off"}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {busy ? (
              <button className="agent-circ send stop" title="Stop" onClick={stop}>
                <span dangerouslySetInnerHTML={{ __html: ICON.stop }} />
              </button>
            ) : (
              <button
                className="agent-circ send"
                title={creating ? "Start" : "Send (⏎)"}
                onClick={send}
                disabled={!composer.trim() && !attachments.length}
              >
                <span dangerouslySetInnerHTML={{ __html: ICON.send }} />
              </button>
            )}
          </div>
        </div>
      </main>
      <style>{CSS}</style>
    </div>
  );
}

/** Latest-turn input tokens ≈ current context size; a slim meter + %, amber past 80%. */
function ContextMeter({ usage, window: win }: { usage?: { i: number; o: number }; window: number }): ReactNode {
  if (!usage || !usage.i) return null;
  const pct = Math.min(100, Math.round((usage.i / win) * 100));
  return (
    <span
      className={`agent-ctx ${pct >= 80 ? "warn" : ""}`}
      title={`~${usage.i.toLocaleString()} / ${win.toLocaleString()} context tokens — Compact to free space`}
    >
      <span className="agent-ctx-bar">
        <span className="agent-ctx-fill" style={{ width: `${pct}%` }} />
      </span>
      {pct}%
    </span>
  );
}

/**
 * Stores an API key in the encrypted secret store (macOS Keychain-backed master key, PLAN.md §7.4) under
 * its env-var name — the agent layer injects it into the agent process (local + remote). Values are write-
 * only here: we only learn whether one is SAVED (via secrets.list), never read it back into the field.
 */
/// Where to GET an API key for a given secret env var, so onboarding links straight to the provider's
/// key page instead of leaving the user to hunt for it. (The default Claude path uses @ybouane/dash-p,
/// which reuses your existing `claude` CLI login — no key needed there; this is for the API-key platforms.)
function keyHelpURL(env: string): string | null {
  if (env.includes("ANTHROPIC")) return "https://console.anthropic.com/settings/keys";
  if (env.includes("OPENAI")) return "https://platform.openai.com/api-keys";
  if (env.includes("GEMINI") || env.includes("GOOGLE")) return "https://aistudio.google.com/app/apikey";
  return null;
}

function SecretField({
  envName,
  label,
  onChanged,
}: {
  envName: string;
  label: string;
  onChanged?: () => void;
}): ReactNode {
  const client = useClient();
  const [value, setValue] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    client
      .call("secrets.list", {})
      .then((r) => setSaved(r.names.includes(envName)))
      .catch(() => {});
  }, [client, envName]);
  const save = async () => {
    if (!value.trim()) return;
    setBusy(true);
    // Saving a key authenticates the platform → re-detect its real models.
    try {
      await client.call("secrets.set", { name: envName, value: value.trim() });
      setSaved(true);
      setValue("");
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await client.call("secrets.delete", { name: envName });
      setSaved(false);
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="agent-onboard-row">
      <span className="agent-onboard-note">
        {label} <code className="agent-secret-env">{envName}</code>
        {keyHelpURL(envName) && (
          <>
            {" "}
            ·{" "}
            <a href={keyHelpURL(envName)!} target="_blank" rel="noreferrer">
              Get your key ↗
            </a>
          </>
        )}
      </span>
      <input
        className="agent-secret-input"
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder={saved ? "•••••••• (saved — type to replace)" : "Paste API key"}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
        }}
      />
      <button className="agent-onboard-btn" disabled={busy || !value.trim()} onClick={() => void save()}>
        Save
      </button>
      {saved && (
        <button className="agent-onboard-btn ghost" disabled={busy} onClick={() => void remove()}>
          Remove
        </button>
      )}
      {saved && !value && <span className="agent-secret-ok">Stored ✓</span>}
    </div>
  );
}

function NewSession(props: {
  platforms: PlatformInfo[];
  draftPlatform: string | null;
  setDraftPlatform: (p: string) => void;
  backend: "sdk" | "dashp";
  setBackend: (b: "sdk" | "dashp") => void;
  recent: AgentRun[];
  onContinue: (id: AgentRunId) => void;
  spaceId?: string;
  onRecheck: () => void;
  onKeyChanged: () => void;
}): ReactNode {
  const pl = props.platforms.find((p) => p.id === props.draftPlatform);
  const runInTerminal = (command: string) => {
    window.open(toolURL("terminal", props.spaceId ? { spaceId: props.spaceId, command } : { command }), "_blank");
  };
  const isClaude = props.draftPlatform === "claude";
  const usesDashp = isClaude && props.backend === "dashp";
  // An API key is only needed when NOT using a subscription-OAuth engine; dash-p uses your Claude
  // subscription, so it needs none.
  const showApiKey = !!pl?.apiKeyEnv && !usesDashp;

  return (
    <div className="agent-new">
      <div className="agent-new-inner">
        <div className="agent-new-head">
          <div className="agent-new-title">New agent session</div>
          <div className="agent-new-sub">
            Pick a platform — it's fixed for the session. You can change the model anytime.
          </div>
        </div>

        {props.recent.length > 0 && (
          <div className="agent-continue">
            <div className="agent-field-k">Continue a session</div>
            <div className="agent-continue-row">
              {props.recent.slice(0, 6).map((r) => {
                const m = STATE_META[r.state];
                return (
                  <button key={r.id} className="agent-continue-card" onClick={() => props.onContinue(r.id)}>
                    <PlatformLogo id={r.adapter} />
                    <span className="agent-continue-title">{r.title || r.adapter}</span>
                    <span className="dot" style={{ color: m.color }}>
                      {r.state === "thinking" || r.state === "running" ? (
                        <Spinner size={11} color={m.color} />
                      ) : (
                        <span className="agent-statedot" style={{ background: m.color }} />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Square platform tiles */}
        <div className="agent-platgrid">
          {props.platforms.map((p) => (
            <button
              key={p.id}
              className={`agent-platcard ${props.draftPlatform === p.id ? "on" : ""} ${p.available ? "" : "off"}`}
              onClick={() => props.setDraftPlatform(p.id)}
            >
              <span className="agent-platcard-logo">
                <PlatformLogo id={p.id} size={32} />
              </span>
              <span className="agent-platcard-name">{p.label}</span>
              <span className={`agent-platcard-meta ${p.available ? "ok" : "warn"}`}>
                {p.available ? `${p.models.length} model${p.models.length === 1 ? "" : "s"}` : "Not installed"}
              </span>
            </button>
          ))}
        </div>

        {pl && (
          <div className="agent-setup">
            {!pl.available ? (
              <div className="agent-setup-row">
                <div className="agent-setup-l">
                  <div className="agent-setup-h">Install {pl.label}</div>
                  {pl.installHint && <code className="agent-setup-cmd">{pl.installHint}</code>}
                </div>
                {pl.installHint && (
                  <button className="agent-btn primary" onClick={() => runInTerminal(pl.installHint!)}>
                    Install in Terminal
                  </button>
                )}
                <button className="agent-btn ghost" onClick={props.onRecheck}>
                  Re-check
                </button>
              </div>
            ) : (
              <div className="agent-setup-row">
                <div className="agent-setup-l">
                  <div className="agent-setup-h">
                    <span className="agent-ok-dot" />
                    {pl.label} installed
                  </div>
                  <div className="agent-setup-d">
                    {usesDashp
                      ? "dash-p uses your signed-in Claude CLI — run its /login once if needed."
                      : pl.auth === "oauth"
                        ? "Sign in to use your subscription, or paste an API key below."
                        : "Sign in, or paste an API key below."}
                  </div>
                </div>
                {pl.authHint && (
                  <button className="agent-btn" onClick={() => runInTerminal(pl.authHint!)}>
                    Sign in
                  </button>
                )}
                {pl.docsUrl && (
                  <a className="agent-setup-link" href={pl.docsUrl} target="_blank" rel="noreferrer">
                    Docs ↗
                  </a>
                )}
              </div>
            )}

            {isClaude && pl.available && (
              <div className="agent-setup-row col">
                <div className="agent-field-k">Engine</div>
                <div className="agent-seg wide">
                  <button className={props.backend === "dashp" ? "on" : ""} onClick={() => props.setBackend("dashp")}>
                    dash-p
                  </button>
                  <button className={props.backend === "sdk" ? "on" : ""} onClick={() => props.setBackend("sdk")}>
                    Agent SDK
                  </button>
                </div>
                <div className="agent-engine-note">
                  {props.backend === "dashp"
                    ? "dash-p drives the Claude TUI under the hood, so you use your Claude subscription (no API charges)."
                    : "The official Claude Agent SDK uses API-token pricing."}
                </div>
              </div>
            )}

            {showApiKey && pl.apiKeyEnv && (
              <div className="agent-setup-row col">
                <div className="agent-field-k">API key {pl.auth === "oauth" ? "(optional)" : ""}</div>
                <SecretField envName={pl.apiKeyEnv} label="Stored securely as" onChanged={props.onKeyChanged} />
              </div>
            )}

            {pl.available && (
              <div className="agent-setup-hint">Choose the model &amp; reasoning effort under the prompt, below.</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const COPY_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>';
const ARROWS_OUT_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7"/></svg>';
function CopyButton({ text, className = "agent-copy" }: { text: string; className?: string }): ReactNode {
  const [done, setDone] = useState(false);
  return (
    <button
      className={className}
      title="Copy"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1100);
      }}
    >
      {done ? <span className="agent-copied">Copied</span> : <span dangerouslySetInnerHTML={{ __html: COPY_SVG }} />}
    </button>
  );
}

// A token that looks like a project file path (optionally with :line) — clicked inline-code opens it.
const FILE_TOKEN = /^[~]?[\w./@-]+\.[A-Za-z0-9]{1,8}(:\d+)?$/;
function MessageRow({
  item,
  openFile,
}: {
  item: Extract<Item, { kind: "msg" }>;
  openFile: (p: string) => void;
}): ReactNode {
  const html = useMemo(() => renderMarkdown(item.text), [item.text]);
  const onClick = (e: React.MouseEvent) => {
    const code = (e.target as HTMLElement).closest("code");
    const t = code?.textContent?.trim();
    if (t && FILE_TOKEN.test(t)) {
      e.preventDefault();
      openFile(t.split(":")[0]!);
    }
  };
  return (
    <div className={`agent-msg ${item.role}`}>
      <div className="agent-msg-role">{item.role === "user" ? "You" : "Agent"}</div>
      <CopyButton text={item.text} />
      <div className="agent-md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
      {item.streaming && <span className="agent-cursor" />}
    </div>
  );
}

function Row(props: {
  item: Item;
  onRespond: (id: string, allow: boolean) => void;
  openFile: (p: string) => void;
}): ReactNode {
  const it = props.item;
  if (it.kind === "msg") {
    if (it.role === "system") return <div className="agent-system">{it.text}</div>;
    return <MessageRow item={it} openFile={props.openFile} />;
  }
  if (it.kind === "tool") return <ToolCard item={it} />;
  // permission
  return (
    <div className="agent-perm">
      <div className="agent-perm-q">{it.question || "Allow this action?"}</div>
      <div className="agent-perm-actions">
        <button className="agent-allow" onClick={() => props.onRespond(it.id, true)}>
          Allow
        </button>
        <button className="agent-deny" onClick={() => props.onRespond(it.id, false)}>
          Deny
        </button>
      </div>
    </div>
  );
}

/** Consecutive tool calls, collapsed to a "N tool calls" summary (auto-expanded while live). */
function ToolGroup({ tools, live }: { tools: Extract<Item, { kind: "tool" }>[]; live: boolean }): ReactNode {
  const [open, setOpen] = useState(live);
  const [touched, setTouched] = useState(false);
  // Auto-collapse when the run finishes (live → false), unless the user has toggled it manually.
  useEffect(() => {
    if (!touched) setOpen(live);
  }, [live, touched]);
  const n = tools.length;
  const label = `${n} tool call${n > 1 ? "s" : ""}`;
  const toggle = () => {
    setTouched(true);
    setOpen((o) => !o);
  };
  if (!open) {
    return (
      <button className="agent-tg-summary" onClick={toggle}>
        <span className="agent-tg-caret">▸</span> {label}
        <span className="agent-tg-names">
          {tools
            .slice(0, 4)
            .map((t) => t.tool)
            .join(" · ")}
          {n > 4 ? " · …" : ""}
        </span>
      </button>
    );
  }
  return (
    <div className="agent-tg open">
      <button className="agent-tg-head" onClick={toggle}>
        <span className="agent-tg-caret">▾</span> {label}
      </button>
      {tools.map((t, i) => (
        <ToolCard key={t.id || i} item={t} />
      ))}
    </div>
  );
}

function ToolCard(props: { item: Extract<Item, { kind: "tool" }> }): ReactNode {
  const it = props.item;
  const [open, setOpen] = useState(false);
  const resultText =
    it.result == null
      ? ""
      : typeof it.result === "string"
        ? it.result
        : (() => {
            try {
              return JSON.stringify(it.result, null, 2);
            } catch {
              return String(it.result);
            }
          })();
  return (
    <div className={`agent-tool ${it.isError ? "err" : ""}`}>
      <button className="agent-tool-head" onClick={() => setOpen((o) => !o)}>
        <span className="agent-tool-stat">{it.done ? it.isError ? "✕" : "✓" : <Spinner size={11} />}</span>
        <span className="agent-tool-name">{it.tool}</span>
        <span className="agent-tool-prev">{previewArgs(it.args)}</span>
        <span className="agent-tool-caret">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="agent-tool-body">
          {it.args != null && (
            <div className="agent-codewrap">
              <pre className="agent-code">
                {typeof it.args === "string" ? it.args : JSON.stringify(it.args, null, 2)}
              </pre>
              <CopyButton
                className="agent-codecopy"
                text={typeof it.args === "string" ? it.args : JSON.stringify(it.args, null, 2)}
              />
            </div>
          )}
          {it.done && resultText && (
            <div className="agent-codewrap">
              <pre className="agent-code result">{resultText.slice(0, 4000)}</pre>
              <CopyButton className="agent-codecopy" text={resultText} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const CSS = `
.agent{display:flex;height:100%;width:100%;background:var(--bg,#191a1d);color:var(--text,#e6e7ea);font-size:13px}
.agent-empty,.agent-rail-empty{color:var(--text-faint,#888);padding:14px;font-size:12px}
.agent-rail{width:212px;flex:0 0 212px;border-right:1px solid var(--border-subtle,#26272b);display:flex;flex-direction:column;background:var(--bg-sunken,#161719)}
.agent-new{margin:10px;padding:8px 10px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text,#e6e7ea);border-radius:9px;cursor:pointer;font-size:12.5px;font-weight:600}
.agent-new:hover{background:#2c2d31}
.agent-sessions{flex:1;overflow:auto;padding:0 6px}
.agent-session{display:flex;align-items:center;gap:8px;width:100%;text-align:left;padding:8px 9px;margin-bottom:3px;border:0;background:transparent;color:var(--text,#e6e7ea);border-radius:8px;cursor:pointer}
.agent-session:hover{background:var(--bg-hover,#222327)}
.agent-session.on{background:var(--bg-raised,#2a2b30)}
.agent-session .dot{font-size:11px;width:12px;text-align:center}
.agent-session-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px}
.agent-session-plat{font-size:10px;color:var(--text-faint,#777);text-transform:capitalize}
.agent-main{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
.agent-log{flex:1;min-height:0;overflow:auto;padding:18px 20px;display:flex;flex-direction:column;gap:14px}
.agent-msg{display:flex;flex-direction:column;gap:3px;max-width:760px}
.agent-msg.user{align-self:flex-end;align-items:flex-end}
.agent-msg-role{font-size:10.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--text-faint,#7a7b80)}
.agent-md{background:var(--bg-raised,#232327);border:1px solid var(--border-subtle,#2c2d31);border-radius:12px;padding:9px 13px;line-height:1.55;overflow-wrap:anywhere}
.agent-msg.user .agent-md{background:#2b3a55;border-color:#385074}
.agent-md p{margin:.35em 0}.agent-md p:first-child{margin-top:0}.agent-md p:last-child{margin-bottom:0}
.agent-md pre{background:#15161a;border:1px solid #2c2d31;border-radius:8px;padding:9px 11px;overflow:auto;font-family:var(--font-mono,ui-monospace,Menlo,monospace);font-size:12px}
.agent-md code{font-family:var(--font-mono,ui-monospace,Menlo,monospace);font-size:12px;background:#15161a;padding:.1em .35em;border-radius:5px}
.agent-md pre code{background:none;padding:0}
.agent-md a{color:#57c7ff}
.agent-md ul,.agent-md ol{margin:.35em 0;padding-left:1.4em}
.agent-md table{border-collapse:collapse}.agent-md td,.agent-md th{border:1px solid #34353a;padding:3px 7px}
.agent-system{color:var(--text-faint,#8a8b90);font-size:11.5px;font-style:italic;align-self:center}
.agent-cursor{display:inline-block;width:7px;height:14px;background:#57c7ff;animation:ac 1s steps(2) infinite;vertical-align:text-bottom;margin-left:2px;border-radius:1px}
@keyframes ac{0%,50%{opacity:1}50.01%,100%{opacity:0}}
.agent-typing{color:var(--text-faint,#9a9b9f);font-size:12px;display:flex;align-items:center;gap:7px}
.spin{display:inline-block;animation:sp 1s linear infinite}@keyframes sp{to{transform:rotate(360deg)}}
.agent-tool{border:1px solid var(--border-subtle,#2c2d31);border-radius:10px;overflow:hidden;max-width:760px;background:#1d1e22}
.agent-tool.err{border-color:#5a2d2d}
.agent-tool-head{display:flex;align-items:center;gap:9px;width:100%;text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);padding:8px 11px;cursor:pointer;font-size:12.5px}
.agent-tool-head:hover{background:#232429}
.agent-tool-stat{width:13px;text-align:center;color:#5af78e}.agent-tool.err .agent-tool-stat{color:#ff5c57}
.agent-tool-name{font-weight:600;font-family:var(--font-mono,monospace)}
.agent-tool-prev{flex:1;color:var(--text-faint,#83848a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--font-mono,monospace);font-size:11.5px}
.agent-tool-caret{color:var(--text-faint,#83848a)}
.agent-tool-body{border-top:1px solid var(--border-subtle,#2c2d31);padding:8px 11px;display:flex;flex-direction:column;gap:7px}
.agent-code{margin:0;background:#15161a;border:1px solid #2c2d31;border-radius:7px;padding:8px 10px;overflow:auto;font-family:var(--font-mono,monospace);font-size:11.5px;line-height:1.5;max-height:280px}
.agent-code.result{color:#b8c0cc}
.agent-perm{align-self:flex-start;max-width:760px;border:1px solid #ff9f43;background:#2a2218;border-radius:12px;padding:11px 13px}
.agent-perm-q{font-size:12.5px;margin-bottom:9px;line-height:1.5}
.agent-perm-actions{display:flex;gap:8px}
.agent-allow,.agent-deny{padding:6px 16px;border-radius:8px;border:1px solid;cursor:pointer;font-size:12.5px;font-weight:600}
.agent-allow{background:#1f6f43;border-color:#2a8a55;color:#fff}
.agent-deny{background:transparent;border-color:#444;color:var(--text,#ddd)}
.agent-composer{border-top:1px solid var(--border-subtle,#26272b);padding:10px 12px 12px;background:var(--bg,#191a1d);position:relative}
.agent-composer textarea{display:block;width:100%;resize:none;background:var(--bg-raised,#232327);border:1px solid var(--border,#34353a);border-radius:13px;color:var(--text,#e6e7ea);padding:11px 13px;font:inherit;font-size:13px;line-height:1.5;outline:none;box-sizing:border-box;min-height:44px;max-height:180px;height:44px;overflow-y:auto}
.agent-composer textarea:focus{border-color:#3f6fb0}
.agent-composer.busy textarea{border-color:#7a3a3a}
/* inline slash autocomplete — rendered just above the field as you type "/" */
.agent-slash-inline{position:absolute;left:12px;right:12px;bottom:calc(100% - 4px);background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:11px;box-shadow:0 -14px 36px rgba(0,0,0,.5);padding:5px;z-index:20;max-height:230px;overflow:auto}
.agent-slash-item{display:flex;align-items:baseline;gap:10px;width:100%;text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);font:inherit;padding:7px 10px;border-radius:8px;cursor:pointer}
.agent-slash-item.on{background:#2f5b97;color:#fff}
.agent-slash-cmd{font-family:var(--font-mono,monospace);font-size:12.5px;font-weight:700;min-width:74px}
.agent-slash-desc{font-size:11.5px;color:var(--text-faint,#9a9b9f)}
.agent-slash-item.on .agent-slash-desc{color:#cfe3ff}
/* premium control bar */
.agent-bar{display:flex;align-items:center;gap:8px;margin-top:9px}
.agent-spacer{flex:1}
.agent-menuwrap{position:relative}
.agent-circ{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:50%;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text-muted,#b3b4b9);cursor:pointer;flex:0 0 auto;padding:0}
.agent-circ span{display:flex;align-items:center;justify-content:center;line-height:0}
.agent-circ svg{display:block}
.agent-circ.ghost:hover{border-color:#4f8ff7;color:var(--text)}
.agent-circ.send{background:#3a6fb5;border-color:#3a6fb5;color:#fff}
.agent-circ.send:hover{background:#4279c4}
.agent-circ.send:disabled{opacity:.4;cursor:default}
.agent-circ.send.stop{background:#d6453f;border-color:#d6453f}
.agent-modebtn,.agent-modelbtn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 11px;border-radius:9px;border:1px solid var(--border,#313238);background:var(--bg-raised,#232327);color:var(--text,#e6e7ea);font:inherit;font-size:12px;cursor:pointer}
.agent-modebtn:hover,.agent-modelbtn:hover{border-color:#4279c4}
.agent-modebtn.warn{color:#e2b340;border-color:#5e4a1e;background:#2a2415}
.agent-mode-ic{display:inline-flex;opacity:.85}
.agent-caret{color:var(--text-faint,#83848a);font-size:9px}
.agent-mm{font-weight:600}
.agent-eff{font-size:11px;color:var(--text-faint,#9a9b9f);border-left:1px solid var(--border,#34353a);padding-left:7px}
.agent-popmenu{position:absolute;bottom:38px;min-width:210px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:11px;box-shadow:0 -14px 40px rgba(0,0,0,.55);padding:5px;z-index:25;display:flex;flex-direction:column;gap:1px}
.agent-menuwrap .agent-popmenu{left:0}
.agent-menuwrap.right .agent-popmenu{right:0;left:auto}
.agent-popmenu.wide{min-width:248px;max-height:340px;overflow:auto}
.agent-popmenu>button{display:flex;flex-direction:column;align-items:flex-start;gap:2px;text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;padding:7px 10px;border-radius:8px;cursor:pointer}
.agent-popmenu>button:hover:not(:disabled){background:#2f5b97;color:#fff}
.agent-popmenu>button.on{color:#6ca8ff}
.agent-popmenu>button:disabled{opacity:.4;cursor:default}
.agent-pm-l{font-weight:600}
.agent-pm-d{font-size:11px;color:var(--text-faint,#9a9b9f)}
.agent-popmenu>button:hover:not(:disabled) .agent-pm-d{color:#cfe3ff}
.agent-pm-h{font-size:9.5px;text-transform:uppercase;letter-spacing:.5px;color:var(--text-faint,#73747a);padding:7px 8px 3px}
.agent-effseg{display:flex;gap:4px;padding:2px 6px 6px}
.agent-effseg button{flex:1;border:1px solid var(--border,#34353a);background:transparent;color:var(--text-muted,#9a9b9f);font:inherit;font-size:11.5px;padding:5px 0;border-radius:7px;cursor:pointer}
.agent-effseg button.on{background:#3a6fb5;color:#fff;border-color:#3a6fb5}
.agent-thinkrow{flex-direction:row!important;align-items:center!important;justify-content:space-between;margin:4px 6px 2px;border:1px solid var(--border,#34353a)!important;border-radius:8px!important}
.agent-thinkrow .agent-think-state{font-size:11px;color:var(--text-faint,#9a9b9f);font-weight:600}
.agent-thinkrow.on{color:#6ca8ff!important;border-color:#3a6fb5!important}
.agent-thinkrow.on .agent-think-state{color:#6ca8ff}
.agent-new-flow{flex:1;overflow:auto;padding:34px 28px;display:flex;flex-direction:column;gap:20px}
.agent-new-title{font-size:18px;font-weight:700}
.agent-new-sub{color:var(--text-faint,#8a8b90);font-size:12.5px;margin-top:4px}
/* ── Redesigned new-agent-session (centered, square cards, premium controls) ─────────────────── */
.agent-new{flex:1;overflow:auto;display:flex;justify-content:center;padding:40px 24px}
.agent-new-inner{width:100%;max-width:640px;display:flex;flex-direction:column;gap:22px}
.agent-new .agent-new-head{text-align:center}
.agent-new .agent-new-sub{color:var(--text-muted,#9a9b9f)}
.agent-platgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:12px}
.agent-platcard{aspect-ratio:1/.86;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:14px;border:1px solid var(--border,#34353a);border-radius:14px;background:var(--bg-raised,#202126);cursor:pointer;transition:border-color .12s,background .12s}
.agent-platcard:hover{border-color:#4279c4}
.agent-platcard.on{border-color:#4f8ff7;background:#1f2a3d;box-shadow:0 0 0 1px #4f8ff7}
.agent-platcard.off{opacity:.62}
.agent-platcard-logo{display:flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:11px;background:rgba(255,255,255,.04)}
.agent-platcard-name{font-size:14px;font-weight:600;color:var(--text,#e6e7ea)}
.agent-platcard-meta{font-size:11px}
.agent-platcard-meta.ok{color:#73c991}.agent-platcard-meta.warn{color:#e2c08d}
.agent-setup{display:flex;flex-direction:column;gap:16px;padding:18px;border:1px solid var(--border,#34353a);border-radius:14px;background:var(--bg-raised,#1e1f23)}
.agent-setup-row{display:flex;align-items:center;gap:12px}
.agent-setup-row.col{flex-direction:column;align-items:stretch;gap:8px}
.agent-setup-row.gap{gap:20px;align-items:flex-end}
.agent-setup-l{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.agent-setup-h{font-size:13.5px;font-weight:600;color:var(--text,#e6e7ea);display:flex;align-items:center;gap:7px}
.agent-setup-d{font-size:12px;color:var(--text-muted,#9a9b9f)}
.agent-setup-cmd{font-family:var(--font-mono,monospace);font-size:11.5px;background:#15161a;border:1px solid var(--border,#34353a);border-radius:7px;padding:5px 9px;color:#cfe3ff;align-self:flex-start}
.agent-ok-dot{width:8px;height:8px;border-radius:50%;background:#73c991;box-shadow:0 0 7px rgba(115,201,145,.6)}
.agent-setup-link{font-size:12px;color:#6ca8ff;text-decoration:none;white-space:nowrap}
.agent-btn{border:1px solid var(--border,#34353a);background:var(--bg-raised,#26272b);color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;font-weight:600;padding:7px 13px;border-radius:9px;cursor:pointer;white-space:nowrap}
.agent-btn:hover{filter:brightness(1.12)}
.agent-btn.primary{background:#3a6fb5;border-color:#3a6fb5;color:#fff}
.agent-btn.ghost{background:transparent}
.agent-field{display:flex;flex-direction:column;gap:7px}
.agent-field.grow{flex:1}
.agent-field-k{font-size:11px;text-transform:uppercase;letter-spacing:.04em;font-weight:700;color:var(--text-faint,#83848a)}
.agent-seg.wide{display:inline-flex}
.agent-seg.wide button{padding:6px 16px}
.agent-engine-note{font-size:11.5px;color:var(--text-muted,#9a9b9f);line-height:1.5}
.agent-effwrap{padding:6px 8px 9px}
.agent-platforms{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:11px;max-width:560px}
.agent-platform{display:flex;flex-direction:column;gap:5px;align-items:flex-start;padding:14px;border:1px solid var(--border,#34353a);border-radius:13px;background:var(--bg-raised,#202126);cursor:pointer;text-align:left}
.agent-platform:hover{border-color:#4279c4}
.agent-platform.on{border-color:#4279c4;background:#212d40;box-shadow:0 0 0 1px #4279c4}
.agent-platform.off{opacity:.5;cursor:default}
.agent-platform-name{font-size:15px;font-weight:700}
.agent-platform-meta{font-size:11px;color:var(--text-faint,#83848a)}
.agent-model-row{display:flex;align-items:center;gap:8px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:9px;padding:6px 10px;width:max-content}
.agent-backend{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.agent-seg{display:inline-flex;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:9px;padding:2px}
.agent-seg button{border:0;background:transparent;color:var(--text-faint,#9a9b9f);font:inherit;font-size:12px;font-weight:600;padding:5px 12px;border-radius:7px;cursor:pointer}
.agent-seg button.on{background:#3a6fb5;color:#fff}
.agent-backend-note{font-size:11px;color:var(--text-faint,#83848a)}
/* Session header (tab = session) */
.agent-head{display:flex;align-items:center;gap:9px;padding:8px 12px;border-bottom:1px solid var(--border-subtle,#26272b);background:var(--bg-sunken,#161719)}
.agent-head-title{font-size:13px;font-weight:600;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agent-head-state{font-size:11px;font-weight:600;display:flex;align-items:center;gap:4px}
.agent-head-btn{border:1px solid var(--border,#34353a);background:var(--bg-raised,#202126);color:var(--text,#e6e7ea);font:inherit;font-size:11px;font-weight:600;padding:4px 9px;border-radius:7px;cursor:pointer}
.agent-head-btn:hover{border-color:#4279c4}
.agent-ctx{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--text-faint,#9a9b9f)}
.agent-ctx-bar{width:60px;height:5px;border-radius:3px;background:#2c2d32;overflow:hidden}
.agent-ctx-fill{display:block;height:100%;background:#57c7ff;border-radius:3px}
.agent-ctx.warn .agent-ctx-fill{background:#ff9f43}
.agent-ctx.warn{color:#ffb86b}
/* Brand logos */
.agent-logo,.agent-logo svg{display:inline-flex;width:20px;height:20px;flex:0 0 auto}
.agent-logo-fallback{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:5px;background:#34353a;font-size:11px;font-weight:700}
/* Continue + platform cards */
.agent-continue{display:flex;flex-direction:column;gap:8px}
.agent-continue-row{display:flex;gap:9px;flex-wrap:wrap}
.agent-continue-card{display:flex;align-items:center;gap:8px;padding:8px 11px;border:1px solid var(--border,#34353a);border-radius:10px;background:var(--bg-raised,#202126);cursor:pointer;max-width:220px}
.agent-continue-card:hover{border-color:#4279c4}
.agent-continue-title{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agent-platform{flex-direction:row !important;align-items:center !important;gap:9px !important}
.agent-platform-name{font-size:14px}
/* Onboarding */
.agent-onboard{display:flex;flex-direction:column;gap:9px;max-width:560px;padding:14px;border:1px solid var(--border,#34353a);border-radius:13px;background:var(--bg-raised,#202126)}
.agent-onboard-title{font-size:13px;font-weight:700}
.agent-onboard-row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.agent-onboard-cmd{font-family:var(--font-mono,monospace);font-size:11.5px;background:#15161a;border:1px solid var(--border,#34353a);border-radius:7px;padding:5px 9px;color:#cfe3ff}
.agent-onboard-btn{border:1px solid #3a6fb5;background:#2f5b97;color:#fff;font:inherit;font-size:11.5px;font-weight:600;padding:5px 11px;border-radius:7px;cursor:pointer}
.agent-onboard-btn.ghost{background:transparent;border-color:var(--border,#34353a);color:var(--text,#e6e7ea)}
.agent-onboard-btn:hover{filter:brightness(1.1)}
.agent-onboard-note{font-size:12px;color:var(--text-faint,#9a9b9f)}
.agent-onboard-link{font-size:12px;color:#6ca8ff;text-decoration:none}
.agent-secret-input{flex:1;min-width:170px;background:#15161a;border:1px solid var(--border,#34353a);border-radius:7px;color:var(--text,#e6e7ea);font:inherit;font-size:12px;padding:6px 9px;outline:none}
.agent-secret-input:focus{border-color:#4f8ff7}
.agent-secret-env{font-family:var(--font-mono,monospace);font-size:11px;color:#cfe3ff;background:#15161a;border:1px solid var(--border,#34353a);border-radius:5px;padding:1px 5px}
.agent-secret-ok{font-size:11.5px;color:#73c991;font-weight:600}
/* Premium spinner — dual conic arc with a soft glow */
.agent-spinner{--sp:#57c7ff;display:inline-block;border-radius:50%;background:conic-gradient(from 0deg,transparent 0 25%,var(--sp) 80% 100%);mask:radial-gradient(closest-side,transparent 62%,#000 64%);-webkit-mask:radial-gradient(closest-side,transparent 62%,#000 64%);animation:agsp .85s cubic-bezier(.5,.1,.5,.9) infinite;filter:drop-shadow(0 0 3px color-mix(in srgb,var(--sp) 55%,transparent))}
@keyframes agsp{to{transform:rotate(360deg)}}
.agent-statedot{display:inline-block;width:8px;height:8px;border-radius:50%;box-shadow:0 0 5px currentColor}
.agent-statedot{background:currentColor}
/* Copy buttons */
.agent-copy{position:absolute;top:6px;right:6px;opacity:0;border:0;background:rgba(20,21,26,.7);color:var(--text-muted,#b3b4b9);border-radius:6px;padding:3px 5px;cursor:pointer;display:flex;align-items:center;transition:opacity .12s}
.agent-msg{position:relative}
.agent-msg:hover .agent-copy{opacity:1}
.agent-copied{font-size:10.5px;font-weight:600}
.agent-codewrap{position:relative}
.agent-codecopy{position:absolute;top:5px;right:5px;opacity:0;border:0;background:rgba(20,21,26,.8);color:var(--text-muted,#b3b4b9);border-radius:6px;padding:3px 5px;cursor:pointer;transition:opacity .12s}
.agent-codewrap:hover .agent-codecopy{opacity:1}
.agent-md code{cursor:pointer}
.agent-md code:hover{outline:1px solid #3f6fb0}
/* Tool-call group fold */
.agent-tg-summary{display:flex;align-items:center;gap:8px;max-width:760px;width:max-content;border:1px solid var(--border-subtle,#2c2d31);background:#1b1c20;border-radius:9px;padding:6px 12px;color:var(--text-muted,#aab0b6);font-size:12px;cursor:pointer}
.agent-tg-summary:hover{background:#232429;border-color:#3a3b41}
.agent-tg-caret{color:var(--text-faint,#83848a);font-size:10px}
.agent-tg-names{color:var(--text-faint,#73747a);font-family:var(--font-mono,monospace);font-size:11px}
.agent-tg{display:flex;flex-direction:column;gap:6px;max-width:760px}
.agent-tg-head{display:flex;align-items:center;gap:8px;border:0;background:transparent;color:var(--text-faint,#9a9b9f);font:inherit;font-size:12px;cursor:pointer;padding:2px 0;text-align:left}
/* Composer extras */
.agent-toggle{border:1px solid var(--border,#313238);background:var(--bg-raised,#232327);color:var(--text-faint,#9a9b9f);font:inherit;font-size:11.5px;font-weight:600;padding:5px 10px;border-radius:8px;cursor:pointer}
.agent-toggle.on{background:#27405f;border-color:#3a6fb5;color:#cfe3ff}
.agent-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:26px;border:1px solid var(--border,#313238);background:var(--bg-raised,#232327);color:var(--text-muted,#b3b4b9);border-radius:8px;cursor:pointer;font-weight:700}
.agent-iconbtn:hover{border-color:#4279c4}
.agent-slashwrap{position:relative}
.agent-slashmenu{position:absolute;bottom:calc(100% + 6px);left:0;z-index:30;width:230px;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:10px;box-shadow:0 14px 34px rgba(0,0,0,.5);padding:5px}
.agent-slashmenu button{display:flex;flex-direction:column;width:100%;text-align:left;border:0;background:transparent;color:var(--text);font:inherit;padding:6px 9px;border-radius:6px;cursor:pointer}
.agent-slashmenu button:hover{background:#2f5b97;color:#fff}
.agent-slash-cmd{font-family:var(--font-mono,monospace);font-size:12px;font-weight:600}
.agent-slash-desc{font-size:10.5px;color:var(--text-faint,#9a9b9f)}
.agent-slashmenu button:hover .agent-slash-desc{color:#cfe0ff}
.agent-attachments{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.agent-attach{position:relative;width:54px;height:54px;border-radius:8px;overflow:hidden;border:1px solid var(--border,#34353a)}
.agent-attach img{width:100%;height:100%;object-fit:cover}
.agent-attach button{position:absolute;top:2px;right:2px;width:16px;height:16px;border:0;border-radius:50%;background:rgba(0,0,0,.65);color:#fff;cursor:pointer;font-size:11px;line-height:1;display:flex;align-items:center;justify-content:center}
`;
