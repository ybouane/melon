/**
 * Agents pane (PLAN.md §7, §13): a coding-agent conversation in the spirit of T3 Code. The tab IS the session.
 *
 * - A new session opens on a centered composer that asks what to build, with recent sessions underneath. The provider,
 *   model, effort, permission mode and branch sit on the composer, so starting is one step.
 * - The conversation reads as turns: your prompt, then the agent's words, a compact work log ("Read harvest.ts",
 *   "Ran npm test", "Edited harvest.ts +3 −1") and inline approval cards. Each turn ends with the files it changed.
 * - A Changes panel beside the conversation shows the diffs, using the Git tool's diff view.
 *
 * Claude is driven by the Claude Agent SDK as one long-lived multi-turn session; the model and permission mode can
 * change mid-session, the provider can't. The tab title and favicon follow the session's state.
 */
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { useClient, useConnected, useCoreEvent } from "@melon/client";
import type {
  AgentEvent,
  AgentFailure,
  AgentImage,
  AgentQuestion,
  AgentRun,
  AgentRunId,
  AgentState,
  ModelInfo,
  NativeSessionInfo,
  GitFileDiff,
  GitFileStatus,
  PlatformInfo,
  SpaceId,
} from "@melon/types";
import { paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";
import { EffortSlider, isEffort, type Effort } from "../components/EffortSlider.js";
import { fileIconName, LineIcon } from "./gitIcons.js";
import { FileDiffPanel, type DiffData, type DiffView } from "./gitDiffView.js";
import { GIT_CSS } from "./gitStyles.js";
import {
  baseName,
  buildItems,
  buildTurns,
  describeTool,
  duration,
  headlineWindows,
  mentionAt,
  planWindows,
  agentTabTitle,
  mergeSessionPages,
  relTime,
  rowAction,
  rowFolder,
  runFolderNote,
  sessionKey,
  shortPath,
  splitMarkdownBlocks,
  thoughtPreview,
  type Block,
  type FileChange,
  type Item,
  type PlanStep,
  type StepIcon,
  type ThoughtItem,
  type ToolItem,
  type Turn,
  type PlanWindow,
  type SessionScope,
  type Usage,
} from "./agentModel.js";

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
const kfmt = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);

marked.setOptions({ gfm: true, breaks: true });

// Syntax highlighting loads on first use (it's large); prose re-renders once it's ready.
type Hljs = typeof import("highlight.js").default;
let hljs: Hljs | null = null;
let hljsLoad: Promise<Hljs> | null = null;
const loadHljs = (): Promise<Hljs> =>
  (hljsLoad ??= import("highlight.js/lib/common").then((m) => (hljs = m.default as unknown as Hljs)));
function useHljs(): boolean {
  const [ready, setReady] = useState(hljs != null);
  useEffect(() => {
    if (!ready) void loadHljs().then(() => setReady(true));
  }, [ready]);
  return ready;
}
const escapeHtml = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

marked.use({
  renderer: {
    code({ text, lang }) {
      const l = (lang ?? "").trim().split(/\s+/)[0]!.toLowerCase();
      // Diagrams are drawn after render (see AssistantText); the source stays as the fallback text.
      if (l === "mermaid") return `<div class="ag-mermaid"><pre><code>${escapeHtml(text)}</code></pre></div>`;
      const known = l && hljs?.getLanguage(l);
      const body = hljs ? (known ? hljs.highlight(text, { language: l, ignoreIllegals: true }).value : escapeHtml(text)) : escapeHtml(text);
      return `<div class="ag-pre"><button type="button" class="ag-codecopy" aria-label="Copy code">Copy</button><pre><code class="hljs${l ? ` language-${escapeHtml(l)}` : ""}">${body}</code></pre></div>`;
    },
  },
  hooks: {
    // Wide tables scroll inside their own box instead of widening the conversation.
    postprocess: (html) => html.replace(/<table>/g, '<div class="ag-table"><table>').replace(/<\/table>/g, "</table></div>"),
  },
});

/** Where prose resolves relative images and file links: the run's Space + working directory. */
const ProseCtx = createContext<{
  spaceId?: string;
  cwd?: string;
  readImage?: (path: string) => Promise<string | null>;
  /** An image a tool returned, stored by the Core (`AgentImage.ref`). */
  readMedia?: (ref: string) => Promise<string | null>;
  /** Open images full size, as a gallery starting at `index`. */
  showImages?: (srcs: string[], index: number) => void;
}>({});

/** Attachments: the formats every provider accepts, downscaled like T3 (2000px longest edge) to keep context small. */
const ATTACH_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const ATTACH_MAX_EDGE = 2000;
const ATTACH_MAX_BYTES = 10 * 1024 * 1024;
const ATTACH_MAX_COUNT = 20;
const readAsDataUrl = (b: Blob): Promise<string> =>
  new Promise((r, j) => {
    const fr = new FileReader();
    fr.onload = () => r(String(fr.result));
    fr.onerror = () => j(fr.error);
    fr.readAsDataURL(b);
  });
const guessImageType = (f: File): string =>
  f.type || ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[(/\.([a-z0-9]+)$/i.exec(f.name)?.[1] ?? "").toLowerCase()] ?? "");
async function prepareAttachment(f: File): Promise<{ name: string; dataUrl: string } | { error: string }> {
  const type = guessImageType(f);
  const name = f.name || "image.png";
  if (!ATTACH_TYPES.test(type)) return { error: `${name} isn't a PNG, JPEG, GIF or WebP image.` };
  if (type !== "image/gif") {
    try {
      const bmp = await createImageBitmap(f);
      const scale = Math.min(1, ATTACH_MAX_EDGE / Math.max(bmp.width, bmp.height));
      if (scale < 1 || f.size > 1.5 * 1024 * 1024) {
        const c = document.createElement("canvas");
        c.width = Math.round(bmp.width * scale);
        c.height = Math.round(bmp.height * scale);
        c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
        for (const q of [0.92, 0.84, 0.76, 0.68]) {
          const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/webp", q));
          if (blob && blob.size <= ATTACH_MAX_BYTES) return { name: name.replace(/\.[a-z0-9]+$/i, "") + ".webp", dataUrl: await readAsDataUrl(blob) };
        }
      }
    } catch {
      /* not decodable here: send the original if it fits */
    }
  }
  if (f.size > ATTACH_MAX_BYTES) return { error: `${name} is over 10 MB.` };
  return { name, dataUrl: await readAsDataUrl(f) };
}

// ── Platform brand logos (official SVG marks, simple-icons) ──────────────────────────────────────
const PLATFORM_LOGOS: Record<string, { d: string; color: string }> = {
  claude: {
    color: "#D97757",
    d: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
  },
  codex: {
    // OpenAI's and Cursor's marks are monochrome: drawn in the text color so they read on light and dark.
    color: "currentColor",
    d: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
  },
  cursor: {
    color: "currentColor",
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
      className={`agent-logo agent-logo--${id}`}
      dangerouslySetInnerHTML={{
        __html: `<svg viewBox="0 0 24 24" width="${size}" height="${size}"><path ${fillMode} d="${l.d}"/></svg>`,
      }}
    />
  );
}

/**
 * A menu anchored to its `.ag-menuwrap`, kept inside the window: it opens on the side with more room (above the
 * composer unless that's short), its height is capped to that room (the list scrolls inside), and it's fixed-positioned
 * so no scrolling ancestor clips it. `align` picks the edge it lines up with.
 */
function FitPop(props: { className?: string; align?: "start" | "end"; prefer?: "up" | "down"; children: ReactNode; label?: string }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<React.CSSProperties>({ visibility: "hidden" });
  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current;
      const anchor = el?.parentElement;
      if (!el || !anchor) return;
      const a = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const M = 8; // margin to the window edge
      const GAP = 6;
      const natural = el.scrollHeight;
      const above = a.top - GAP - M;
      const below = vh - a.bottom - GAP - M;
      // The preferred side when the whole menu fits there, else the other side if it fits, else the roomier one.
      const first = props.prefer === "down" ? below : above;
      const second = props.prefer === "down" ? above : below;
      const keep = first >= natural || (second < natural && first >= second);
      const up = props.prefer === "down" ? !keep : keep;
      const room = Math.max(120, up ? above : below);
      const w = el.offsetWidth;
      let left = props.align === "end" ? a.right - w : a.left;
      left = Math.max(M, Math.min(left, vw - w - M));
      setPos({
        position: "fixed",
        left,
        maxHeight: room,
        ...(up ? { bottom: vh - a.top + GAP } : { top: a.bottom + GAP }),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [props.align, props.prefer]);
  return (
    <div ref={ref} className={`ag-pop mln-pop ${props.className ?? ""}`} style={pos} role="menu" aria-label={props.label} onClick={(e) => e.stopPropagation()}>
      {props.children}
    </div>
  );
}

/** A provider's product name as people know it. */
const PLATFORM_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", opencode: "OpenCode" };
const platformName = (id: string): string => PLATFORM_NAMES[id] ?? id;

/** Premium animated indicator — a dual-arc conic ring with a soft glow (not the overused spinner glyph). */
function Spinner({ size = 14, color }: { size?: number; color?: string }): ReactNode {
  return <span className="agent-spinner" style={{ width: size, height: size, ...(color ? { color } : {}) }} />;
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

const SLASH_COMMANDS = [
  { cmd: "/compact", desc: "Summarise to free up context" },
  { cmd: "/clear", desc: "Start fresh (clears history)" },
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
/** Permission-mode icons (16px line set). */
const PERM_ICON_PATHS: Record<string, string> = {
  hand: "M5.5 8V3.75a1 1 0 0 1 2 0V7.5M7.5 7V2.75a1 1 0 0 1 2 0V7.5M9.5 7.25V3.75a1 1 0 0 1 2 0v5.5c0 2.6-1.7 4.5-4.25 4.5-1.6 0-2.6-.7-3.4-1.9L2.6 9.5a1 1 0 0 1 1.6-1.2L5.5 9.6",
  lock: "M4.25 7.25h7.5v6h-7.5ZM5.75 7.25V5.5a2.25 2.25 0 0 1 4.5 0v1.75",
  pen: "M3 13l.75-3L10.5 3.25l2.25 2.25L6 12.25ZM9.25 4.5l2.25 2.25M9 13h4",
  shieldCheck: "M8 2 13 4v3.5c0 3-2 5.2-5 6.5-3-1.3-5-3.5-5-6.5V4ZM5.75 8l1.6 1.6L10.5 6.5",
  shieldOff: "M8 2 13 4v3.5c0 3-2 5.2-5 6.5-3-1.3-5-3.5-5-6.5V4ZM3 3l10 10",
  plan: "M4 3.25h8v9.5H4ZM6 6h4M6 8.25h4M6 10.5h2.5",
};
function PermIcon({ name, size = 14 }: { name: string; size?: number }): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PERM_ICON_PATHS[name] ?? PERM_ICON_PATHS.shieldCheck} />
    </svg>
  );
}
type PermMode = { id: string; label: string; desc: string; icon: string };
/**
 * Each provider's own modes. Claude Code's are its permission modes (Agent SDK `permissionMode`); Codex's are its
 * approval + sandbox presets, as T3 Code presents them (codexPolicyFor maps them). Ids are shared where they mean
 * the same thing, so a choice carries across providers when it can.
 */
const PERM_MODES_BY: Record<string, PermMode[]> = {
  claude: [
    { id: "auto", label: "Auto", desc: "Claude's safety check approves routine steps and asks about risky ones", icon: "shieldCheck" },
    { id: "default", label: "Manual", desc: "Asks before every edit and command", icon: "hand" },
    { id: "acceptEdits", label: "Accept edits", desc: "Edits files without asking, asks before commands", icon: "pen" },
    { id: "plan", label: "Plan", desc: "Reads and plans; changes nothing until you approve the plan", icon: "plan" },
  ],
  codex: [
    { id: "default", label: "Supervised", desc: "Reads freely, asks before commands and file changes", icon: "lock" },
    { id: "acceptEdits", label: "Auto-accept edits", desc: "Edits in the project without asking, asks before other actions", icon: "pen" },
    { id: "auto", label: "Auto", desc: "Works in the project; Codex's reviewer approves routine requests, risky ones ask", icon: "shieldCheck" },
    { id: "bypassPermissions", label: "Full access", desc: "Commands and edits anywhere, never asks. Use with care", icon: "shieldOff" },
  ],
};
const PERM_DEFAULT_MODES = PERM_MODES_BY.claude!;
const permModesFor = (platform?: string | null): PermMode[] => PERM_MODES_BY[platform ?? ""] ?? PERM_DEFAULT_MODES;
/** A mode the run already has, even one its provider's menu no longer offers (a Claude run left on Full access). */
const permInfo = (platform: string | null | undefined, id: string): PermMode =>
  permModesFor(platform).find((m) => m.id === id) ??
  Object.values(PERM_MODES_BY).flat().find((m) => m.id === id) ??
  (id === "bypassPermissions" ? { id, label: "Full access", desc: "", icon: "shieldOff" } : { id, label: id, desc: "", icon: "shieldCheck" });

/**
 * Per-harness reasoning capabilities, so the effort/thinking controls match the selected model:
 *  • Claude — a discrete effort scale (low…max, mapped to a thinking-token budget) PLUS a separate
 *    "extended thinking" on/off toggle.
 *  • Codex / OpenAI o-series — inherent reasoning effort (low/medium/high; no "max", no toggle).
 *  • Others (Cursor/OpenCode) — a basic low/medium/high effort, no extended-thinking toggle.
 */
function modelCaps(harness?: string, model?: ModelInfo): { efforts: Effort[]; thinking: boolean } {
  // The harness reports each model's own levels (Opus 4.6 stops at max, GPT-6 adds ultra): prefer those.
  const own = (model?.efforts ?? []).filter(isEffort);
  if (own.length > 1) return { efforts: own, thinking: harness === "claude" };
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
  return DOMPurify.sanitize(marked.parse(text, { async: false }) as string, { ADD_ATTR: ["target"] });
}

/** A link target in agent prose that names a local file (relative, absolute or file://), with an optional line. */
function fileTarget(href: string): { path: string; line?: number } | null {
  if (!href || /^(https?|mailto|tel|melon|data|blob|javascript):/i.test(href) || href.startsWith("#")) return null;
  let p = href.replace(/^file:\/\//i, "");
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep as typed */
  }
  const m = /^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)$/.exec(p);
  const path = m ? m[1]! : p;
  const line = m ? Number(m[2] ?? m[3]) : undefined;
  return path ? { path, ...(line ? { line } : {}) } : null;
}

// Mermaid's own prebuilt browser bundle (loaded on first diagram): its ESM build split by our bundler loses the diagram
// detectors ("No diagram type detected").
import mermaidBundleUrl from "mermaid/dist/mermaid.min.js?url";
type Mermaid = typeof import("mermaid").default;
let mermaidLoad: Promise<Mermaid> | null = null;
const loadMermaidScript = (): Promise<Mermaid> =>
  new Promise((resolve, reject) => {
    const w = window as unknown as { mermaid?: Mermaid };
    if (w.mermaid) return resolve(w.mermaid);
    const el = document.createElement("script");
    el.src = mermaidBundleUrl as string;
    el.onload = () => (w.mermaid ? resolve(w.mermaid) : reject(new Error("mermaid didn't load")));
    el.onerror = () => reject(new Error("mermaid didn't load"));
    document.head.appendChild(el);
  });
let mermaidSeq = 0;
async function drawMermaid(root: HTMLElement): Promise<void> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(".ag-mermaid:not([data-drawn])"));
  if (!blocks.length) return;
  for (const el of blocks) el.dataset.drawn = "1";
  // A diagram that can't be drawn keeps its source, with the reason underneath.
  const broken = (el: HTMLElement, e: unknown): void => {
    el.classList.add("is-broken");
    const note = document.createElement("div");
    note.className = "ag-mermaid__err";
    note.textContent = `Diagram not drawn: ${String((e as Error)?.message ?? e).split("\n")[0]}`;
    el.appendChild(note);
  };
  let mermaid: Mermaid;
  try {
    mermaid = await (mermaidLoad ??= loadMermaidScript().then((m) => {
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      // Plain SVG text labels (not HTML in foreignObject), so the sanitized SVG keeps them.
      m.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "neutral", fontFamily: "inherit", htmlLabels: false, flowchart: { htmlLabels: false } });
      return m;
    }));
  } catch (e) {
    mermaidLoad = null;
    for (const el of blocks) broken(el, e);
    return;
  }
  for (const el of blocks) {
    try {
      // The source is the block's own code text (the fallback that stays visible if drawing fails).
      const src = el.querySelector("code")?.textContent ?? "";
      const { svg } = await mermaid.render(`ag-mmd-${++mermaidSeq}`, src);
      el.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true, html: true }, ADD_TAGS: ["foreignObject", "style"] });
      el.classList.add("is-drawn");
    } catch (e) {
      broken(el, e);
    }
  }
}

/** Line icons the work log needs on top of the Git tool's set (16px grid, 1.6 stroke). */
const STEP_PATHS: Record<StepIcon, string> = {
  file: "M4 2.25h5l3.25 3.25v8.25H4ZM9 2.25V5.5h3.25",
  edit: "M3 13l.75-3L10.5 3.25l2.25 2.25L6 12.25ZM9.25 4.5l2.25 2.25",
  terminal: "M2.5 3.25h11v9.5h-11ZM5 6.25 7 8l-2 1.75M8.5 10h2.5",
  search: "M7 2.75a4.25 4.25 0 1 0 0 8.5 4.25 4.25 0 0 0 0-8.5ZM10.25 10.25 13.5 13.5",
  globe:
    "M8 2.25a5.75 5.75 0 1 0 0 11.5 5.75 5.75 0 0 0 0-11.5ZM2.25 8h11.5M8 2.25c1.6 1.6 2.4 3.5 2.4 5.75S9.6 12.15 8 13.75M8 2.25C6.4 3.85 5.6 5.75 5.6 8s.8 4.15 2.4 5.75",
  agent:
    "M8 2.5l1.3 3.2L12.5 7 9.3 8.3 8 11.5 6.7 8.3 3.5 7l3.2-1.3ZM12.5 11l.55 1.45L14.5 13l-1.45.55L12.5 15l-.55-1.45L10.5 13l1.45-.55Z",
  list: "M6 4h7M6 8h7M6 12h7M3 4h.01M3 8h.01M3 12h.01",
  tool: "M10.75 2.75a3 3 0 0 0-2.9 3.8L3 11.4 4.6 13l4.85-4.85a3 3 0 0 0 3.8-2.9l-1.7 1.7-1.75-.25-.25-1.75Z",
};
function StepGlyph({ icon, size = 14 }: { icon: StepIcon; size?: number }): ReactNode {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={STEP_PATHS[icon]} />
    </svg>
  );
}

const SEND_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25"/></svg>';
const STOP_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12"><rect x="3" y="3" width="10" height="10" rx="2.25" fill="currentColor"/></svg>';
const PAPERCLIP_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13 7.5 8.1 12.4a3 3 0 0 1-4.25-4.25l5.3-5.3a2 2 0 0 1 2.85 2.85l-5.3 5.3a1 1 0 0 1-1.4-1.4L10.2 4.7"/></svg>';
const SHIELD_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M8 2 13 4v3.5c0 3-2 5.2-5 6.5-3-1.3-5-3.5-5-6.5V4Z"/></svg>';

const SESSION_PAGE = 20;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * "Earlier sessions" on the start screen: Claude Code / Codex sessions started outside Melon, from this Space's folder
 * (the default) or every folder on the Space's machine, searchable and paged by the Core. Picking one carries it on
 * here in the folder it ran in; a row outside the Space's folder names that folder. Looked up again when the start
 * screen shows or the tab comes back to the front.
 */
function EarlierSessions(props: { spaceId: SpaceId | undefined; active: boolean; onOpened: (runId: AgentRunId) => Promise<void> | void }): ReactNode {
  const client = useClient();
  const { spaceId, active } = props;
  const [scope, setScope] = useState<SessionScope>("space");
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<NativeSessionInfo[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** A Core from before search (an older Melon Server): this folder's list only, filtered here. */
  const [legacy, setLegacy] = useState(false);
  /** Other folders have sessions: offer them even when this folder has none. */
  const [elsewhere, setElsewhere] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ key: string; text: string } | null>(null);
  const seq = useRef(0);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 180);
    return () => clearTimeout(t);
  }, [query]);

  const load = useCallback(
    async (mode: "reset" | "more" | "refresh" = "reset") => {
      if (!spaceId) return;
      const my = ++seq.current;
      setLoading(true);
      setError(null);
      try {
        if (legacy) {
          const words = q.toLowerCase().split(/\s+/).filter(Boolean);
          const list = (await client.call("agents.nativeSessions", { spaceId })).filter(
            (n) => !n.runId && words.every((w) => `${n.title}\n${n.cwd}\n${n.provider}`.toLowerCase().includes(w)),
          );
          if (my !== seq.current) return;
          setRows(list);
          setHasMore(false);
          return;
        }
        const offset = mode === "more" ? rowsRef.current.length : 0;
        const limit = mode === "refresh" ? Math.min(100, Math.max(SESSION_PAGE, rowsRef.current.length)) : SESSION_PAGE;
        const page = await client.call("agents.searchSessions", { spaceId, scope, ...(q ? { query: q } : {}), offset, limit });
        if (my !== seq.current) return;
        setRows((prev) => (mode === "more" ? mergeSessionPages(prev, page.sessions) : page.sessions));
        setHasMore(page.hasMore);
        if (scope === "space" && !q && !page.sessions.length && mode !== "more")
          client
            .call("agents.searchSessions", { spaceId, scope: "all", limit: 1 })
            .then((p) => my === seq.current && setElsewhere(p.sessions.length > 0))
            .catch(() => {});
      } catch (e) {
        if (my !== seq.current) return;
        if (!legacy && /no handler for method/.test(errText(e))) setLegacy(true);
        else setError(errText(e));
      } finally {
        if (my === seq.current) setLoading(false);
      }
    },
    [client, spaceId, scope, q, legacy],
  );

  useEffect(() => {
    if (active) void load("reset");
  }, [active, load]);
  useEffect(() => {
    if (!active) return;
    const onFront = () => document.visibilityState === "visible" && void load("refresh");
    window.addEventListener("focus", onFront);
    document.addEventListener("visibilitychange", onFront);
    return () => {
      window.removeEventListener("focus", onFront);
      document.removeEventListener("visibilitychange", onFront);
    };
  }, [active, load]);

  const pick = (n: NativeSessionInfo, inSpaceFolder = false) => {
    if (!spaceId || picking) return;
    const key = sessionKey(n);
    setPicking(key);
    setRowError(null);
    client
      .call("agents.importSession", { spaceId, provider: n.provider, sessionId: n.sessionId, ...(scope === "all" ? { scope } : {}), ...(inSpaceFolder ? { inSpaceFolder } : {}) })
      .then(async ({ runId }) => {
        setConfirm(null);
        await props.onOpened(runId);
        void load("refresh");
      })
      .catch((e: unknown) => setRowError({ key, text: errText(e) }))
      .finally(() => setPicking(null));
  };

  // Arrow keys move between the search field and the rows; Escape clears the search.
  const onListKey = (e: React.KeyboardEvent) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[Math.min(items.length - 1, at + 1)]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (at <= 0) searchRef.current?.focus();
      else items[at - 1]?.focus();
    } else if (e.key === "Escape" && confirm) {
      e.preventDefault();
      setConfirm(null);
    }
  };

  const filtering = scope === "all" || q.length > 0 || query.length > 0;
  // Nothing to offer at all: no section (most new users have no terminal sessions).
  if (!filtering && !rows.length && !elsewhere && !error && !legacy) return null;
  if (legacy && !rows.length && !query) return null;

  return (
    <section className="ag-recent ag-native" aria-label="Earlier sessions">
      <div className="ag-native__head">
        <div className="ag-recent__label" title="Claude Code and Codex sessions started outside Melon. Pick one to carry on here.">
          Earlier sessions
        </div>
        {!legacy && (
          <div className="mln-segmented ag-native__scope" role="tablist" aria-label="Which folders">
            {(
              [
                ["space", "This folder"],
                ["all", "All folders"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                role="tab"
                aria-selected={scope === v}
                className={scope === v ? "is-on" : ""}
                onClick={() => {
                  if (scope === v) return;
                  setRows([]);
                  setHasMore(false);
                  setConfirm(null);
                  setRowError(null);
                  setScope(v);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      <label className="ag-native__search">
        <LineIcon name="search" size={13} />
        <input
          ref={searchRef}
          value={query}
          placeholder={scope === "all" ? "Search all sessions: title, folder, date, Claude or Codex" : "Search this folder's sessions"}
          aria-label="Search earlier sessions"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              listRef.current?.querySelector<HTMLElement>("[data-row]")?.focus();
            } else if (e.key === "Enter") {
              const first = rowsRef.current.find((n) => rowAction(n).kind === "pick");
              if (first && rowsRef.current[0] === first) pick(first);
            }
          }}
        />
        {query && (
          <button className="ag-native__clear" aria-label="Clear search" onClick={() => setQuery("")}>
            <LineIcon name="close" size={10} />
          </button>
        )}
      </label>
      <div className="ag-native__list" ref={listRef} onKeyDown={onListKey}>
        {rows.map((n) => {
          const key = sessionKey(n);
          const act = rowAction(n);
          const folder = rowFolder(n);
          const meta =
            act.kind === "blocked" ? act.short : act.kind === "moveToSpace" ? "Folder gone" : null;
          return (
            <div key={key} className="ag-native__item">
              <button
                data-row
                className={`mln-listrow ag-recent__row${act.kind === "blocked" ? " is-blocked" : ""}`}
                aria-disabled={act.kind === "blocked" || undefined}
                disabled={picking !== null}
                title={act.kind === "blocked" ? act.reason : `${n.sourceLabel ?? platformName(n.provider)} session in ${n.cwd}${n.firstPrompt && n.firstPrompt !== n.title ? `\n${n.firstPrompt}` : ""}`}
                onClick={() => {
                  if (act.kind === "blocked") setRowError({ key, text: act.reason });
                  else if (act.kind === "moveToSpace") setConfirm(confirm === key ? null : key);
                  else pick(n);
                }}
              >
                <span className="ag-recent__logo">
                  <PlatformLogo id={n.provider} size={14} />
                </span>
                <span className="ag-native__main">
                  <span className="ag-recent__title">{n.title}</span>
                  {folder && (
                    <span className={`ag-native__folder${n.missing ? " is-gone" : ""}`}>
                      <LineIcon name="folder" size={11} />
                      <span className="ag-native__path">{folder}</span>
                    </span>
                  )}
                </span>
                <span className="ag-recent__meta">
                  {picking === key ? (
                    <Spinner size={10} />
                  ) : meta ? (
                    <span className={act.kind === "blocked" ? "ag-native__warn" : "ag-native__warn is-soft"}>{meta}</span>
                  ) : (
                    <>
                      {n.sourceLabel ?? platformName(n.provider)}
                      <span className="ag-recent__sep" aria-hidden>
                        ·
                      </span>
                      {n.messageCount}
                      {n.partial ? "+" : ""} message{n.messageCount === 1 && !n.partial ? "" : "s"}
                    </>
                  )}
                </span>
                <span className="ag-recent__time" title={new Date(n.updatedAt).toLocaleString()}>
                  {relTime(n.updatedAt)}
                </span>
              </button>
              {confirm === key && act.kind === "moveToSpace" && (
                <div className="ag-native__confirm" role="group" aria-label="Carry on in this Space's folder">
                  <span>{act.folder} no longer exists. Codex can carry this session on in this Space's folder instead.</span>
                  <button className="mln-btn mln-btn--primary ag-native__go" disabled={picking !== null} onClick={() => pick(n, true)}>
                    Carry on here
                  </button>
                  <button className="mln-btn ag-native__go" onClick={() => setConfirm(null)}>
                    Cancel
                  </button>
                </div>
              )}
              {rowError?.key === key && (
                <div className="ag-native__err" role="alert">
                  {rowError.text}
                </div>
              )}
            </div>
          );
        })}
        {loading && !rows.length && (
          <>
            {[0, 1, 2].map((i) => (
              <div key={i} className="ag-native__skel">
                <span className="mln-skeleton" style={{ width: 22, height: 22 }} />
                <span className="mln-skeleton" style={{ flex: 1, height: 12 }} />
              </div>
            ))}
          </>
        )}
        {!loading && !error && !rows.length && (
          <div className="ag-native__empty">
            {q
              ? `No session matches "${q}"${scope === "space" ? " in this folder" : ""}.`
              : scope === "space"
                ? "No earlier sessions in this folder."
                : "No Claude Code or Codex sessions on this machine yet."}
            {scope === "space" && !legacy && (
              <button className="ag-link" onClick={() => { setRows([]); setScope("all"); }}>
                Look in all folders
              </button>
            )}
          </div>
        )}
        {error && (
          <div className="ag-native__empty" role="alert">
            Couldn't list earlier sessions: {error}
            <button className="ag-link" onClick={() => void load("reset")}>
              Try again
            </button>
          </div>
        )}
        {hasMore && (
          <button className="mln-listrow ag-recent__row ag-native__more" disabled={loading} onClick={() => void load("more")}>
            {loading ? <Spinner size={10} /> : "Show more"}
          </button>
        )}
      </div>
    </section>
  );
}

export function AgentsPane(props: IDockviewPanelProps): ReactNode {
  const client = useClient();
  const { spaceId } = paneParams(props);

  const [platforms, setPlatforms] = useState<PlatformInfo[]>([]);
  /** The providers list has come back from the Core (until then the model picker shows a loader, not an empty list). */
  const [platformsLoaded, setPlatformsLoaded] = useState(false);
  /** Providers whose models are being detected right now. */
  const [detecting, setDetecting] = useState<Set<string>>(new Set());
  const [runs, setRuns] = useState<AgentRun[]>([]);
  // The open session lives in the URL too, so a reload (or a restored tab) reopens it.
  const [activeRun, setActiveRun] = useState<AgentRunId | null>(() => (new URLSearchParams(location.search).get("run") as AgentRunId | null) ?? null);
  const [eventsByRun, setEventsByRun] = useState<Record<string, AgentEvent[]>>({});
  const [resolved, setResolved] = useState<Set<string>>(new Set());
  const [composer, setComposer] = useState("");
  const [creating, setCreating] = useState(() => !new URLSearchParams(location.search).get("run")); // new-session flow unless reopening one
  // Defaults persist across sessions — the last platform/model/effort becomes the new default.
  const [draftPlatform, setDraftPlatform] = useState<string | null>(() => lsGet("melon.agent.platform"));
  const [draftModel, setDraftModel] = useState<string>(() => lsGet("melon.agent.model") ?? "");
  // Auto by default. "Ask" saved before Auto existed was only ever the old default, so it moves to Auto once.
  const [permMode, setPermMode] = useState<string>(() => {
    const saved = lsGet("melon.agent.perm");
    if (saved === "default" && !lsGet("melon.agent.perm.auto")) return "auto";
    return saved ?? "auto";
  });
  const [effort, setEffort] = useState<Effort>(() => (lsGet("melon.agent.effort") as Effort) ?? "high");
  const [thinking, setThinking] = useState(true);
  const [slashSel, setSlashSel] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [menuOpen, setMenuOpen] = useState<"perm" | "model" | "more" | "usage" | null>(null);
  const [attachments, setAttachments] = useState<{ name: string; dataUrl: string }[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ srcs: string[]; index: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string; hits: string[]; sel: number } | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesFocus, setChangesFocus] = useState<string | null>(null);
  const [git, setGit] = useState<{ branch: string; ahead?: number; files: GitFileStatus[] } | null>(null);
  const [now, setNow] = useState(Date.now());
  const imgInput = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<string[]>([]);
  const histIdxRef = useRef(-1);

  useEffect(() => {
    if (draftPlatform) lsSet("melon.agent.platform", draftPlatform);
  }, [draftPlatform]);
  useEffect(() => {
    if (draftModel) lsSet("melon.agent.model", draftModel);
  }, [draftModel]);
  useEffect(() => lsSet("melon.agent.effort", effort), [effort]);
  useEffect(() => {
    lsSet("melon.agent.perm", permMode);
    lsSet("melon.agent.perm.auto", "1"); // from now on a saved "Ask" is the user's own choice
  }, [permMode]);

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

  const refreshRuns = useCallback(() => {
    if (!spaceId) return;
    client
      .call("agents.list", { spaceId })
      .then(setRuns)
      .catch(() => {});
  }, [client, spaceId]);

  const refreshGit = useCallback(() => {
    if (!spaceId) return;
    client
      .call("git.status", { spaceId })
      .then((s) => setGit({ branch: s.branch, ahead: s.ahead, files: s.files }))
      .catch(() => setGit(null));
  }, [client, spaceId]);

  useEffect(() => {
    client
      .call("agents.platforms", spaceId ? { spaceId } : {})
      .then((p) => {
        setPlatforms(p);
        const firstAvail = p.find((x) => x.available) ?? p[0];
        if (firstAvail) {
          setDraftPlatform((cur) => cur ?? firstAvail.id);
          const m = firstAvail.models.find((x) => x.available) ?? firstAvail.models[0];
          if (m) setDraftModel((cur) => cur || m.id);
        }
      })
      .catch(() => {})
      .finally(() => setPlatformsLoaded(true));
    refreshRuns();
    refreshGit();
  }, [client, refreshRuns, refreshGit, spaceId]);

  // Dynamic model detection (PLAN.md §7): once a platform is authenticated, ask the Core for the models the user
  // actually has. The ref guards against re-running on platform-state churn; `force` re-detects after a key change.
  const detectedRef = useRef<Set<string>>(new Set());
  const detectFor = useCallback(
    (platformId: string | null, force = false) => {
      if (!platformId) return;
      if (!force && detectedRef.current.has(platformId)) return;
      detectedRef.current.add(platformId);
      setDetecting((d) => new Set(d).add(platformId));
      client
        // On the machine the agent runs on: the server, in a remote Space.
        .call("agents.detectModels", { platform: platformId, ...(spaceId ? { spaceId } : {}) })
        .then((models) => {
          if (models && models.length)
            setPlatforms((prev) => prev.map((x) => (x.id === platformId ? { ...x, models } : x)));
        })
        .catch(() => {
          detectedRef.current.delete(platformId);
        })
        .finally(() =>
          setDetecting((d) => {
            const n = new Set(d);
            n.delete(platformId);
            return n;
          }),
        );
    },
    [client, spaceId],
  );
  useEffect(() => {
    detectFor(draftPlatform);
  }, [draftPlatform, detectFor]);
  const recheck = useCallback(() => {
    client
      .call("agents.platforms", { force: true, ...(spaceId ? { spaceId } : {}) })
      .then((p) => {
        setPlatforms(p);
        detectFor(draftPlatform, true);
      })
      .catch(() => {});
  }, [client, draftPlatform, detectFor, spaceId]);

  useCoreEvent("agent.updated", (p) => {
    refreshRuns();
    // A run changed state (a turn started or ended): also fetch the log past what this view holds, so live events lost
    // on the way (a remote server's link swapped routes or restarted mid-turn) still show up. Duplicates are dropped by
    // sequence number.
    const id = p.run?.id as AgentRunId | undefined;
    if (id && id === activeRunRef.current) catchUp(id);
  });
  // Every view resyncs from the Core's sequenced log (T3's afterSequence model): a run's history is fetched once, and
  // live events are applied only past the newest sequence number already held — none lost, none shown twice, even
  // when a tab opens a session mid-reply. Events for a run whose history hasn't loaded wait in `pending`.
  const headRef = useRef<Record<string, number>>({});
  const pendingRef = useRef<Record<string, { seq?: number; event: AgentEvent }[]>>({});
  const applyLive = (runId: string, batch: { seq?: number; event: AgentEvent }[]) => {
    const fresh = batch.filter((x) => !x.seq || x.seq > (headRef.current[runId] ?? 0));
    if (!fresh.length) return;
    for (const x of fresh) if (x.seq) headRef.current[runId] = Math.max(headRef.current[runId] ?? 0, x.seq);
    setEventsByRun((m) => ({ ...m, [runId]: [...(m[runId] ?? []), ...fresh.map((x) => x.event)] }));
  };
  useCoreEvent("agent.event", (p) => {
    if (headRef.current[p.runId] === undefined) {
      (pendingRef.current[p.runId] ??= []).push({ seq: p.seq, event: p.event });
      // The open session's history never loaded (the call failed, e.g. while its server was reconnecting): load it now
      // instead of parking its live events forever.
      if (p.runId === activeRunRef.current && !loadingRef.current.has(p.runId)) void loadHistory(p.runId as AgentRunId);
    } else applyLive(p.runId, [{ seq: p.seq, event: p.event }]);
    if (
      p.event.t === "tool_result" ||
      p.event.t === "file_changed" ||
      (p.event.t === "status" && p.event.state === "done")
    )
      refreshGit();
  });

  const loadingRef = useRef<Set<string>>(new Set());
  const loadHistory = useCallback(
    async (runId: AgentRunId, afterSeq = 0) => {
      if (loadingRef.current.has(runId)) return;
      loadingRef.current.add(runId);
      try {
        const { events: evs, headSeq } = await client.call("agents.events", { runId, afterSeq });
        if (headSeq === 0 && afterSeq === 0) {
          // No durable log on this Core: fall back to the transcript file.
          const plain = await client.call("agents.history", { runId });
          headRef.current[runId] = 0;
          setEventsByRun((m) => ({ ...m, [runId]: plain }));
        } else if (afterSeq === 0) {
          headRef.current[runId] = headSeq;
          setEventsByRun((m) => ({ ...m, [runId]: evs.map((x) => ({ ...x.event, at: x.event.at ?? x.ts })) }));
        } else {
          headRef.current[runId] ??= afterSeq;
          applyLive(runId, evs.map((x) => ({ seq: x.seq, event: { ...x.event, at: x.event.at ?? x.ts } })));
        }
        const waiting = pendingRef.current[runId];
        delete pendingRef.current[runId];
        if (waiting?.length) applyLive(runId, waiting);
      } catch {
        /* the next switch, event or state change retries */
      } finally {
        loadingRef.current.delete(runId);
      }
    },
    [client], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const activeRunRef = useRef(activeRun);
  activeRunRef.current = activeRun;
  /** Fetch what happened past the newest event this view holds (a no-op when nothing was missed). */
  const catchUp = (runId: AgentRunId) => {
    const head = headRef.current[runId];
    if (head === undefined) void loadHistory(runId);
    else if (head > 0) void loadHistory(runId, head);
  };
  // Coming back to this tab: pick up anything missed meanwhile.
  useEffect(() => {
    const onFront = () => {
      if (document.visibilityState === "visible" && activeRunRef.current) catchUp(activeRunRef.current);
    };
    document.addEventListener("visibilitychange", onFront);
    return () => document.removeEventListener("visibilitychange", onFront);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!activeRun || headRef.current[activeRun] !== undefined) return;
    void loadHistory(activeRun);
  }, [activeRun, loadHistory]);
  // The connection to the Core came back: fetch whatever happened while it was down.
  const connected = useConnected();
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current && activeRun && headRef.current[activeRun] !== undefined)
      void loadHistory(activeRun, headRef.current[activeRun]);
    wasConnected.current = connected;
  }, [connected, activeRun, loadHistory]);
  // Keep the open session in the URL.
  useEffect(() => {
    const u = new URL(location.href);
    if (activeRun && !creating) u.searchParams.set("run", activeRun);
    else u.searchParams.delete("run");
    if (u.href !== location.href) history.replaceState(history.state, "", u.href);
  }, [activeRun, creating]);

  const current = activeRun ? (runs.find((r) => r.id === activeRun) ?? null) : null;
  const events = activeRun ? (eventsByRun[activeRun] ?? []) : [];
  const { items, usage } = useMemo(() => buildItems(events, resolved), [events, resolved]);
  const turns = useMemo(() => buildTurns(items), [items]);
  const state: AgentState = current?.state ?? "done";
  const busy = state === "thinking" || state === "running";
  const sessionFiles = useMemo(() => {
    const m = new Map<string, FileChange>();
    for (const t of turns) for (const f of t.files) m.set(f.path, f);
    return [...m.values()];
  }, [turns]);

  // A live clock for "Working for 12s", only while something is running.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [busy]);

  // Follow the conversation while it grows, unless you've scrolled up to read.
  useLayoutEffect(() => {
    const el = logRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [items, activeRun]);
  const onLogScroll = () => {
    const el = logRef.current;
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  // The tab title is the session's; Melon draws the working / needs-you / has-updates badge on the tab icon itself.
  useEffect(() => {
    if (creating || !current) {
      document.title = "Agent";
      return;
    }
    document.title = agentTabTitle(current);
    let link = document.querySelector<HTMLLinkElement>("link#agent-favicon");
    if (!link) {
      link = document.createElement("link");
      link.id = "agent-favicon";
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = faviconFor(state);
  }, [creating, current, state]);

  // Upload any attached images into the project and return [text + image-path references] (every harness can then
  // Read the image by path — works local + remote without a per-adapter content model).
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
    let run: AgentRun;
    try {
      const prompt = await withAttachments(firstPrompt || "(see attached image)");
      run = await client.call("agents.start", {
        spaceId,
        model: draftModel,
        request: { cwd: ".", prompt, extra: { permissionMode: shownPerm, effort, thinking, ...(forkFrom ? { forkFromRunId: forkFrom } : {}) } },
      });
    } catch (e) {
      // Keep the draft so nothing typed is lost; say why the session didn't start.
      setAttachError(`Couldn't start the session: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    setForkFrom(null);
    historyRef.current = [firstPrompt];
    histIdxRef.current = -1;
    stickToBottom.current = true;
    setActiveRun(run.id);
    setCreating(false);
    setComposer("");
    refreshRuns();
    // The composer moves from the welcome screen into the conversation (a new element): keep typing in it.
    setTimeout(() => taRef.current?.focus(), 0);
  };

  const send = (mode: "queue" | "steer" = "queue") => {
    const text = composer.trim();
    if (!text && !attachments.length) return;
    if (creating || !activeRun) {
      void startSession(text);
      return;
    }
    historyRef.current.unshift(text);
    histIdxRef.current = -1;
    stickToBottom.current = true;
    setComposer("");
    if (text === "/compact" && !attachments.length && !busy) {
      void client.call("agents.compact", { runId: activeRun }).catch((e: unknown) => setAttachError(e instanceof Error ? e.message : String(e)));
      return;
    }
    void withAttachments(text)
      .then((msg) => client.call("agents.sendMessage", { runId: activeRun, text: msg, mode }))
      .catch(() => {});
  };

  // Claude Code runs its own slash commands; Codex's app-server doesn't, so only /compact (an RPC there) is offered.
  const activePlatformId = current?.adapter ?? draftPlatform;
  // The open session's own mode; for a new one the saved choice, or Auto where this provider doesn't have it.
  const runPerm = !creating && current ? (current.permissionMode ?? "auto") : permMode;
  const shownPerm = !creating && current ? runPerm : permModesFor(activePlatformId).some((m) => m.id === runPerm) ? runPerm : "auto";
  // Inline slash autocomplete: derived from the composer text when it starts with "/" and has no space yet.
  const slashMatch = /^\/(\S*)$/.exec(composer);
  const slashItems = slashMatch
    ? (activePlatformId === "claude" ? SLASH_COMMANDS : SLASH_COMMANDS.filter((s) => s.cmd === "/compact")).filter((s) =>
        s.cmd.slice(1).toLowerCase().startsWith(slashMatch[1]!.toLowerCase()),
      )
    : [];
  const showSlash = slashItems.length > 0 && !slashDismissed;
  const slashIdx = Math.min(slashSel, Math.max(0, slashItems.length - 1));
  const selectSlash = (cmd: string) => {
    setComposer(cmd + " ");
    setSlashDismissed(true);
    setSlashSel(0);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  // "@" mentions a project file: search as you type, insert the path.
  const mentionSeq = useRef(0);
  const updateMention = (text: string, caret: number) => {
    const m = mentionAt(text, caret);
    if (!m || !spaceId) {
      setMention(null);
      return;
    }
    const seq = ++mentionSeq.current;
    setMention((cur) => ({ start: m.start, query: m.query, hits: cur?.hits ?? [], sel: 0 }));
    if (m.query.length < 1) return;
    client
      .call("search.files", { spaceId, query: m.query, limit: 8 })
      .then((hits) => {
        if (seq === mentionSeq.current) setMention({ start: m.start, query: m.query, hits, sel: 0 });
      })
      .catch(() => {});
  };
  const pickMention = (path: string) => {
    if (!mention) return;
    const end = mention.start + 1 + mention.query.length;
    const next = composer.slice(0, mention.start) + "@" + path + " " + composer.slice(end);
    setComposer(next);
    setMention(null);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      const pos = mention.start + path.length + 2;
      ta.setSelectionRange(pos, pos);
    });
  };

  const attachImages = async (files: FileList | File[]) => {
    const add: { name: string; dataUrl: string }[] = [];
    const errors: string[] = [];
    for (const f of Array.from(files)) {
      if (attachments.length + add.length >= ATTACH_MAX_COUNT) {
        errors.push(`Up to ${ATTACH_MAX_COUNT} images per message.`);
        break;
      }
      const r = await prepareAttachment(f);
      if ("error" in r) errors.push(r.error);
      else add.push(r);
    }
    if (add.length) setAttachments((a) => [...a, ...add]);
    setAttachError(errors[0] ?? null);
  };
  useEffect(() => {
    if (!attachError) return;
    const t = setTimeout(() => setAttachError(null), 5000);
    return () => clearTimeout(t);
  }, [attachError]);

  const stop = () => {
    if (activeRun) void client.call("agents.interrupt", { runId: activeRun }).catch(() => {});
  };
  // Open a file referenced in agent output as a native editor tab.
  const openFile = useCallback(
    (path: string, line?: number) => {
      const params: Record<string, string> = { path };
      if (spaceId) params.spaceId = spaceId;
      if (line) params.line = String(line);
      window.open(toolURL("editor", params), "_blank");
    },
    [spaceId],
  );

  const respond = (id: string, allow: boolean, remember = false, answers?: Record<string, string[]>, reason?: string) => {
    if (!activeRun) return;
    void client
      .call("agents.permission", {
        runId: activeRun,
        requestId: id,
        decision: allow ? { decision: "allow", ...(remember ? { remember: true } : {}), ...(answers ? { answers } : {}) } : { decision: "deny", ...(reason ? { reason } : {}) },
      })
      .catch(() => {});
    // Approving a plan leaves plan mode: mirror the mode the adapter switched to.
    if (allow && answers?.["mode"]?.[0]) setPermMode(answers["mode"][0]);
    setResolved((s) => new Set(s).add(id));
  };

  const [moreModels, setMoreModels] = useState(false);
  const [revertedFrom, setRevertedFrom] = useState<number | null>(null);
  useEffect(() => setRevertedFrom(null), [activeRun]);
  const revertTurn = (index: number, checkpoint?: string) => {
    if (!activeRun || !checkpoint) return;
    void client
      .call("agents.revert", { runId: activeRun, checkpoint })
      .then(() => setRevertedFrom((cur) => (cur == null ? index : Math.min(cur, index))))
      .catch(() => {});
  };

  /** A session's model as just picked, shown at once while the Core applies it. */
  const [runModel, setRunModel] = useState<Record<string, string>>({});
  const changeModel = (model: string) => {
    setDraftModel(model);
    if (activeRun && !creating) {
      const run = activeRun;
      setRunModel((m) => ({ ...m, [run]: model }));
      void client.call("agents.setModel", { runId: run, model }).catch(() =>
        setRunModel((m) => {
          const n = { ...m };
          delete n[run];
          return n;
        }),
      );
    }
    setMenuOpen(null);
  };
  /** Effort: the default for new sessions, and for an open session from its next turn on. */
  const changeEffort = (e: Effort) => {
    setEffort(e);
    if (activeRun && !creating) void client.call("agents.setEffort", { runId: activeRun, effort: e }).catch(() => {});
  };
  const changePerm = (mode: string) => {
    setPermMode(mode);
    if (activeRun && !creating) void client.call("agents.setPermission", { runId: activeRun, mode }).catch(() => {});
  };
  const [forkFrom, setForkFrom] = useState<string | null>(null);
  const newSession = () => {
    setForkFrom(null);
    setCreating(true);
    setActiveRun(null);
    setChangesOpen(false);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const onComposerKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && mention.hits.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMention({ ...mention, sel: (mention.sel + d + mention.hits.length) % mention.hits.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickMention(mention.hits[mention.sel]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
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
    if (e.key === "Escape" && busy) {
      e.preventDefault();
      stop();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      // While the agent works: Enter queues the message for after this turn, ⌘Enter steers the turn with it now.
      send(busy && (e.metaKey || e.ctrlKey) ? "steer" : "queue");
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

  // Autogrow the textarea from one row up to a cap, before paint so it never flashes.
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const sh = ta.scrollHeight;
    if (sh > 0) ta.style.height = Math.min(Math.max(sh, 24), 220) + "px";
  }, [composer, creating]);

  // Focus the composer on mount and whenever this tab becomes visible, so you can type immediately.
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

  // Close the footer popovers on any outside click or Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(null);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setMenuOpen(null);
    window.addEventListener("click", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", key);
    };
  }, [menuOpen]);

  // Images named in prose / attachments: read them from the Space (local or remote) as data URLs, once each.
  const imageCache = useRef(new Map<string, Promise<string | null>>());
  const prose = useMemo(
    () => ({
      spaceId: spaceId ?? undefined,
      readImage: (path: string): Promise<string | null> => {
        if (!spaceId) return Promise.resolve(null);
        const rel = current?.cwd && path.startsWith(current.cwd + "/") ? path.slice(current.cwd.length + 1) : path;
        let hit = imageCache.current.get(rel);
        if (!hit) {
          const ext = (/\.([a-z0-9]+)$/i.exec(rel)?.[1] ?? "png").toLowerCase();
          const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}`;
          // Inside the Space first; an image elsewhere (a screenshot in /tmp) through the run, image types only.
          hit = client
            .call("fs.readBase64", { spaceId, path: rel })
            .then((r) => `data:${mime};base64,${r.dataBase64}`)
            .catch(() =>
              activeRun
                ? client
                    .call("agents.readImage", { runId: activeRun, path })
                    .then((r) => r.dataUrl)
                    .catch(() => null)
                : null,
            );
          imageCache.current.set(rel, hit);
        }
        return hit;
      },
      readMedia: (ref: string): Promise<string | null> => {
        if (!activeRun) return Promise.resolve(null);
        const key = `media:${activeRun}/${ref}`;
        let hit = imageCache.current.get(key);
        if (!hit) {
          hit = client
            .call("agents.media", { runId: activeRun, ref })
            .then((r) => r.dataUrl)
            .catch(() => null);
          imageCache.current.set(key, hit);
        }
        return hit;
      },
      showImages: (srcs: string[], index: number) => setLightbox({ srcs, index }),
    }),
    [client, spaceId, current?.cwd, activeRun],
  );

  // Keep the effort valid for the selected model, once the platforms have loaded (before that every model looks like
  // one with no reasoning controls, which used to switch thinking off for good). Thinking stays as chosen: harnesses
  // without the toggle ignore it.
  useEffect(() => {
    const ap = platforms.find((p) => p.id === (current?.adapter ?? draftPlatform));
    if (!ap) return;
    const mid = creating ? draftModel : (current?.model ?? draftModel);
    const mi = ap.models.find((m) => m.id === mid);
    const caps = modelCaps(mi?.harness ?? ap.id, mi);
    if (!caps.efforts.includes(effort)) setEffort(caps.efforts[caps.efforts.length - 1]!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftModel, draftPlatform, current?.model, current?.adapter, creating, platforms]);

  if (!spaceId)
    return (
      <div className="ag">
        <div className="mln-empty">
          <div className="mln-empty__icon">
            <StepGlyph icon="agent" size={20} />
          </div>
          <div className="mln-empty__title">Agents need a project</div>
          <div className="mln-empty__hint">
            Open this from a Space that has a folder, so the agent knows where to work.
          </div>
        </div>
        <style>{CSS}</style>
      </div>
    );

  const activePlatform = platforms.find((p) => p.id === (current?.adapter ?? draftPlatform));
  const models = activePlatform?.models ?? [];
  const curModelId = creating ? draftModel : ((activeRun ? runModel[activeRun] : undefined) ?? current?.model ?? draftModel);
  const modelShort = (models.find((m) => m.id === curModelId)?.label ?? prettyModelId(curModelId)).replace(/^Claude\s+/, "").replace(/\s*\(recommended\)$/i, "");
  const curModel = models.find((m) => m.id === curModelId);
  // Still finding out which providers and models there are: show a loader instead of an empty or changing list.
  const modelsLoading = !platformsLoaded || (!!activePlatform && detecting.has(activePlatform.id));
  const noModelsYet = modelsLoading && !curModel;
  const caps = modelCaps(curModel?.harness ?? activePlatform?.id, curModel);
  const ownEffort = !creating && current?.effort && isEffort(current.effort) ? current.effort : effort;
  const shownEffort = caps.efforts.includes(ownEffort) ? ownEffort : caps.efforts[caps.efforts.length - 1]!;
  const needsSetup = creating && activePlatform && (!activePlatform.available || activePlatform.health?.auth === "unauthenticated");
  // While the setup card waits, notice an install or a sign-in finished elsewhere (the terminal the card opened) without
  // anyone pressing Check again: a cheap status poll, plus a look whenever this tab comes back to the front. A change
  // runs the full re-check, which brings the models and clears the card.
  const waitingOn = needsSetup && activePlatform ? activePlatform.id : null;
  const waitingInstalled = Boolean(activePlatform?.available);
  useEffect(() => {
    if (!waitingOn) return;
    let stopped = false;
    let busy = false;
    const look = async () => {
      if (busy || stopped || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const st = await client.call("agents.authStatus", { platform: waitingOn, ...(spaceId ? { spaceId } : {}) });
        if (stopped) return;
        if ((st.installed && !waitingInstalled) || st.signedIn === true) recheck();
      } catch {
        // the next tick tries again
      } finally {
        busy = false;
      }
    };
    const timer = window.setInterval(look, 2500);
    const onFront = () => void look();
    window.addEventListener("focus", onFront);
    document.addEventListener("visibilitychange", onFront);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFront);
      document.removeEventListener("visibilitychange", onFront);
    };
  }, [waitingOn, waitingInstalled, client, spaceId, recheck]);
  const changedCount = git?.files.length ?? 0;
  const ctxWindow = usage?.win ?? activePlatform?.contextWindow ?? 200_000;
  // The subscription's 5-hour / weekly usage: this session's reports, or the latest any session made on this machine.
  const sessionPlatform = platforms.find((p) => p.id === current?.adapter);
  const plan = useMemo(() => planWindows(usage?.limits, sessionPlatform?.planLimits), [usage?.limits, sessionPlatform?.planLimits]);
  // Pick up what other sessions reported: when a turn here ends and when this tab comes to the front (at most every 30s).
  // Only the plan windows are merged in, so detected model lists stay as they are.
  const planFetchedAt = useRef(0);
  const refreshPlan = useCallback(() => {
    if (Date.now() - planFetchedAt.current < 30_000) return;
    planFetchedAt.current = Date.now();
    client
      .call("agents.platforms", spaceId ? { spaceId } : {})
      .then((fresh) => setPlatforms((prev) => prev.map((x) => ({ ...x, planLimits: fresh.find((f) => f.id === x.id)?.planLimits }))))
      .catch(() => {});
  }, [client, spaceId]);
  useEffect(() => {
    if (state === "done") refreshPlan();
  }, [state, refreshPlan]);
  useEffect(() => {
    const onFront = () => {
      if (document.visibilityState === "visible") refreshPlan();
    };
    document.addEventListener("visibilitychange", onFront);
    return () => document.removeEventListener("visibilitychange", onFront);
  }, [refreshPlan]);
  // Claude Code compacts with its own /compact; Codex with thread/compact/start. Others can't.
  const canCompact = current?.adapter === "claude" || current?.adapter === "codex";
  const compact = () => {
    if (activeRun) void client.call("agents.compact", { runId: activeRun }).catch((e: unknown) => setAttachError(e instanceof Error ? e.message : String(e)));
  };
  const runningFor = current && busy ? duration(now - (current.turnStartedAt ?? current.startedAt)) : null;

  const composerCard = (
    <div
      className={`ag-composer ${busy ? "is-busy" : ""} ${dragOver ? "is-drop" : ""}`}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.items).some((i) => i.type.startsWith("image/"))) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        if (e.dataTransfer.files.length) {
          e.preventDefault();
          void attachImages(e.dataTransfer.files);
        }
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) taRef.current?.focus();
      }}
    >
      {attachments.length > 0 && (
        <div className="ag-attachments">
          {attachments.map((a, i) => (
            <div key={i} className="ag-attach" title={a.name}>
              <img
                src={a.dataUrl}
                alt={a.name}
                onClick={() => setLightbox({ srcs: attachments.map((x) => x.dataUrl), index: i })}
              />
              <button
                aria-label={`Remove ${a.name}`}
                onClick={() => setAttachments((arr) => arr.filter((_, j) => j !== i))}
              >
                <LineIcon name="close" size={10} />
              </button>
            </div>
          ))}
        </div>
      )}
      {attachError && (
        <div className="ag-attach-err" role="alert">
          {attachError}
        </div>
      )}
      {showSlash && (
        <div className="ag-suggest mln-pop">
          {slashItems.map((s, i) => (
            <button
              key={s.cmd}
              className={`mln-pop__item ${i === slashIdx ? "is-active" : ""}`}
              onMouseEnter={() => setSlashSel(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                selectSlash(s.cmd);
              }}
            >
              <span className="ag-suggest__cmd">{s.cmd}</span>
              <span className="ag-suggest__desc">{s.desc}</span>
            </button>
          ))}
        </div>
      )}
      {mention && mention.hits.length > 0 && (
        <div className="ag-suggest mln-pop">
          <div className="mln-pop__label">Files</div>
          {mention.hits.map((h, i) => (
            <button
              key={h}
              className={`mln-pop__item ${i === mention.sel ? "is-active" : ""}`}
              onMouseEnter={() => setMention({ ...mention, sel: i })}
              onMouseDown={(e) => {
                e.preventDefault();
                pickMention(h);
              }}
            >
              <LineIcon name={fileIconName(h)} size={14} />
              <span className="ag-suggest__cmd">{baseName(h)}</span>
              <span className="ag-suggest__desc">{h}</span>
            </button>
          ))}
        </div>
      )}
      {!creating && current?.queued?.length ? (
        <ul className="ag-queue" aria-label="Queued messages">
          {current.queued.map((q) => (
            <li key={q.id} className="ag-queue__item">
              <span className="ag-queue__label">Queued</span>
              <span className="ag-queue__text">{q.text}</span>
              <button
                className="ag-link"
                title="Send it into the running turn now"
                onClick={() => activeRun && void client.call("agents.queued", { runId: activeRun, id: q.id, action: "steer" }).catch(() => {})}
              >
                Steer now
              </button>
              <button
                className="ag-icon ag-queue__x"
                title="Remove from the queue"
                aria-label="Remove queued message"
                onClick={() => activeRun && void client.call("agents.queued", { runId: activeRun, id: q.id, action: "remove" }).catch(() => {})}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        ref={taRef}
        value={composer}
        rows={1}
        aria-label="Message"
        onChange={(e) => {
          setComposer(e.target.value);
          setSlashDismissed(false);
          updateMention(e.target.value, e.target.selectionStart);
        }}
        onKeyDown={onComposerKey}
        onPaste={(e) => {
          // Attach pasted images. Some sources expose them as files, others only as clipboard items.
          const dt = e.clipboardData;
          const files = Array.from(dt.files).filter((f) => f.type.startsWith("image/"));
          const fromItems = files.length
            ? []
            : Array.from(dt.items)
                .filter((it) => it.type.startsWith("image/"))
                .map((it) => it.getAsFile())
                .filter((f): f is File => !!f);
          const imgs = files.length ? files : fromItems;
          if (imgs.length) {
            e.preventDefault();
            void attachImages(imgs);
          }
        }}
        placeholder={
          creating
            ? `Ask ${activePlatform?.label ?? "the agent"} to build, fix or explain something`
            : busy
              ? "Queue a follow-up (⌘↩ to steer this turn instead)"
              : "Reply"
        }
      />
      <div className="ag-controls">
        <button
          className="ag-icon"
          title="Attach images"
          aria-label="Attach images"
          onClick={() => imgInput.current?.click()}
        >
          <span dangerouslySetInnerHTML={{ __html: PAPERCLIP_SVG }} />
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
        <div className="ag-menuwrap">
          <button
            className={`ag-chip ${shownPerm === "bypassPermissions" ? "is-warn" : ""} ${shownPerm === "plan" ? "is-plan" : ""}`}
            title={`Permissions: ${permInfo(activePlatformId, shownPerm).label}. ${permInfo(activePlatformId, shownPerm).desc}`}
            aria-haspopup="menu"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen(menuOpen === "perm" ? null : "perm");
            }}
          >
            <span className="ag-chip__ic">
              <PermIcon name={permInfo(activePlatformId, shownPerm).icon} size={13} />
            </span>
            <span className="ag-chip__label">{permInfo(activePlatformId, shownPerm).label}</span>
            <LineIcon name="down" size={11} />
          </button>
          {menuOpen === "perm" && (
            <FitPop label="Permissions">
              <div className="mln-pop__label">Permissions</div>
              {permModesFor(activePlatformId).map((m) => (
                <button
                  key={m.id}
                  role="menuitemradio"
                  aria-checked={shownPerm === m.id}
                  className={`mln-pop__item ag-pop__row ag-perm ${shownPerm === m.id ? "is-active" : ""} ${m.id === "bypassPermissions" ? "is-warn" : ""}`}
                  onClick={() => {
                    changePerm(m.id);
                    setMenuOpen(null);
                  }}
                >
                  <span className="ag-perm__ic">
                    <PermIcon name={m.icon} size={15} />
                  </span>
                  <span className="ag-pop__text">
                    <span className="ag-pop__title">{m.label}</span>
                    <span className="ag-pop__desc">{m.desc}</span>
                  </span>
                  {permMode === m.id && <LineIcon name="check" size={13} />}
                </button>
              ))}
            </FitPop>
          )}
        </div>
        <div className="ag-menuwrap">
          <button
            className="ag-chip"
            aria-haspopup="menu"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen(menuOpen === "model" ? null : "model");
            }}
          >
            {noModelsYet ? <Spinner size={11} /> : activePlatform && <PlatformLogo id={activePlatform.id} size={13} />}
            <span className="ag-chip__strong">{noModelsYet ? "Loading models…" : modelShort}</span>
            <span className="ag-chip__dim">{shownEffort[0]!.toUpperCase() + shownEffort.slice(1)}</span>
            <LineIcon name="down" size={11} />
          </button>
          {menuOpen === "model" && (
            <FitPop className="ag-pop--wide" label="Model">
              {platforms.length > 1 && (
                <div className="ag-tabs" role="tablist" aria-label="Provider">
                  {platforms.map((p) => (
                    <button
                      key={p.id}
                      role="tab"
                      aria-selected={(creating ? draftPlatform : (current?.adapter ?? draftPlatform)) === p.id}
                      className={`ag-tab ${(creating ? draftPlatform : (current?.adapter ?? draftPlatform)) === p.id ? "is-on" : ""} ${p.available ? "" : "is-off"}`}
                      title={
                        p.available
                          ? creating || current?.adapter === p.id
                            ? p.label
                            : `New session with ${p.label}`
                          : `${p.label} isn't installed yet: pick it to install and sign in`
                      }
                      onClick={() => {
                        // A session keeps its provider: picking another one starts a new session with it.
                        if (!creating && current && current.adapter !== p.id) newSession();
                        setDraftPlatform(p.id);
                        const m = p.models.find((x) => x.available) ?? p.models[0];
                        if (m) setDraftModel(m.id);
                      }}
                    >
                      <PlatformLogo id={p.id} size={14} />
                      {p.label}
                    </button>
                  ))}
                </div>
              )}
              <div className="mln-pop__label ag-pop__labelrow">
                Model
                {modelsLoading && models.length > 0 && <Spinner size={10} />}
              </div>
              {modelsLoading && models.length === 0 && (
                <div className="ag-pop__loading" role="status">
                  <Spinner size={13} />
                  <span>{platformsLoaded ? `Finding your ${activePlatform ? platformName(activePlatform.id) : ""} models…` : "Looking for agents…"}</span>
                </div>
              )}
              {(moreModels ? models : models.filter((m) => !m.hidden || m.id === curModelId)).map((m) => (
                <button
                  key={m.id}
                  role="menuitemradio"
                  aria-checked={curModelId === m.id}
                  className={`mln-pop__item ag-pop__row ag-fadein ${curModelId === m.id ? "is-active" : ""}`}
                  disabled={!m.available && !creating}
                  onClick={() => changeModel(m.id)}
                >
                  <span className="ag-pop__title">{m.label}</span>
                  {!m.available ? (
                    <span className="ag-pop__desc">Not installed</span>
                  ) : (
                    curModelId === m.id && <LineIcon name="check" size={13} />
                  )}
                </button>
              ))}
              {models.some((m) => m.hidden && m.id !== curModelId) && (
                <button className="mln-pop__item ag-pop__row" onClick={() => setMoreModels((x) => !x)}>
                  <span className="ag-pop__desc">{moreModels ? "Fewer models" : "More models…"}</span>
                </button>
              )}
              <div className="mln-pop__label">Reasoning effort</div>
              <div className="ag-effort">
                <EffortSlider value={shownEffort} levels={caps.efforts} onChange={changeEffort} />
              </div>
              {caps.thinking && (
                <button
                  className="mln-pop__item ag-pop__row"
                  role="menuitemcheckbox"
                  aria-checked={thinking}
                  onClick={() => setThinking((t) => !t)}
                >
                  <span className="ag-pop__title">Extended thinking</span>
                  <span className={`ag-switch ${thinking ? "is-on" : ""}`} aria-hidden />
                </button>
              )}
            </FitPop>
          )}
        </div>
        <span className="ag-spacer" />
        {busy && (composer.trim() || attachments.length) ? (
          <button
            className="ag-send ag-send--queue"
            title="Queue for after this turn (Return) · Steer now (⌘Return)"
            aria-label="Queue message"
            onClick={(e) => send(e.metaKey || e.ctrlKey ? "steer" : "queue")}
          >
            <span dangerouslySetInnerHTML={{ __html: SEND_SVG }} />
          </button>
        ) : null}
        {busy ? (
          <button className="ag-send is-stop" title="Stop (Esc)" aria-label="Stop" onClick={stop}>
            <span dangerouslySetInnerHTML={{ __html: STOP_SVG }} />
          </button>
        ) : (
          <button
            className="ag-send"
            title={creating ? "Start (Return)" : "Send (Return)"}
            aria-label={creating ? "Start session" : "Send"}
            onClick={() => send()}
            disabled={(!composer.trim() && !attachments.length) || !!needsSetup}
          >
            <span dangerouslySetInnerHTML={{ __html: SEND_SVG }} />
          </button>
        )}
      </div>
    </div>
  );

  const contextBar = git && (
    <div className="ag-context">
      <span className="ag-context__item" title="The agent works in the Space's folder, on this branch">
        <LineIcon name="branch" size={13} />
        {git.branch}
      </span>
      <button
        className="ag-context__item ag-context__btn"
        disabled={!changedCount}
        onClick={() => {
          setChangesFocus(null);
          setChangesOpen(true);
        }}
      >
        <LineIcon name="diff" size={13} />
        {changedCount ? `${changedCount} changed file${changedCount === 1 ? "" : "s"}` : "No changes"}
      </button>
      <span className="ag-spacer" />
      <span className="ag-context__hint">
        <kbd className="mln-kbd">/</kbd> commands <kbd className="mln-kbd">@</kbd> files
      </span>
    </div>
  );

  return (
    <ProseCtx.Provider value={prose}>
    <div className="ag">
      <main className="ag-main">
        {!creating && current && (
          <header className="mln-bar ag-head">
            {/* The tab's own header already names the session, so this bar is about its state. */}
            <PlatformLogo id={current.adapter} size={16} />
            <span className="ag-head__title">{activePlatform?.label ?? "Agent"}</span>
            <span className={`ag-state is-${state}`}>
              {busy ? <Spinner size={11} /> : <span className="ag-state__dot" />}
              {STATE_META[state].label}
              {runningFor && <span className="ag-state__time">{runningFor}</span>}
            </span>
            {runFolderNote(current) && (
              <span className="ag-where" title={`This session runs in ${current.cwd}, the folder it was started in, not this Space's folder.`}>
                <LineIcon name="folder" size={12} />
                <span className="ag-where__text">{runFolderNote(current)}</span>
              </span>
            )}
            <span className="mln-bar__spacer" />
            <div className="ag-menuwrap">
              <button
                className={`ag-headbtn ag-ctxbtn ${menuOpen === "usage" ? "is-on" : ""}`}
                title="Usage: context window, tokens and plan limits"
                aria-haspopup="dialog"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(menuOpen === "usage" ? null : "usage");
                }}
              >
                <ContextMeter usage={usage} window={ctxWindow} />
                <PlanMeter plan={plan} />
              </button>
              {menuOpen === "usage" && (
                <FitPop className="ag-pop--down ag-pop--usage" align="end" prefer="down" label="Usage">
                  <UsagePanel
                    usage={usage}
                    plan={plan}
                    window={ctxWindow}
                    platform={current.adapter}
                    apiKey={activePlatform?.auth === "apikey"}
                    canCompact={canCompact && !busy}
                    onCompact={() => {
                      setMenuOpen(null);
                      compact();
                    }}
                  />
                </FitPop>
              )}
            </div>
            <button
              className={`ag-headbtn ${changesOpen ? "is-on" : ""}`}
              title="Changes in the project"
              onClick={() => {
                setChangesFocus(null);
                setChangesOpen((o) => !o);
              }}
            >
              <LineIcon name="diff" size={14} />
              Changes
              {changedCount > 0 && <span className="ag-count">{changedCount}</span>}
            </button>
            <div className="ag-menuwrap">
              <button
                className="mln-icon-btn ag-iconbtn"
                aria-label="More"
                title="More"
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(menuOpen === "more" ? null : "more");
                }}
              >
                <LineIcon name="more" />
              </button>
              {menuOpen === "more" && (
                <FitPop className="ag-pop--down" align="end" prefer="down" label="More">
                  <button
                    className="mln-pop__item"
                    onClick={() => {
                      setMenuOpen(null);
                      newSession();
                    }}
                  >
                    New session
                  </button>
                  <button
                    className="mln-pop__item"
                    disabled={busy}
                    title="Continue from this conversation in a new session; the original stays as it is"
                    onClick={() => {
                      setMenuOpen(null);
                      if (!activeRun) return;
                      const from = activeRun;
                      newSession();
                      setForkFrom(from);
                    }}
                  >
                    Fork this session
                  </button>
                  {canCompact && (
                    <button
                      className="mln-pop__item"
                      disabled={busy}
                      onClick={() => {
                        setMenuOpen(null);
                        compact();
                      }}
                    >
                      Compact the conversation
                    </button>
                  )}
                  <button
                    className="mln-pop__item"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuOpen("usage");
                    }}
                  >
                    Usage
                  </button>
                  <button
                    className="mln-pop__item"
                    onClick={() => {
                      setMenuOpen(null);
                      window.open(toolURL("git", { spaceId }), "_blank");
                    }}
                  >
                    Open Source Control
                  </button>
                </FitPop>
              )}
            </div>
          </header>
        )}

        {creating ? (
          <div className="ag-welcome">
            <div className="ag-welcome__inner">
              <h1 className="ag-welcome__title">{forkFrom ? "Continue in a fork" : "What should we work on?"}</h1>
              {needsSetup && activePlatform && (
                <SetupCard
                  platform={activePlatform}
                  spaceId={spaceId}
                  onRecheck={recheck}
                  onKeyChanged={() => detectFor(draftPlatform, true)}
                />
              )}
              {!needsSetup && activePlatform?.apiKeyEnv && activePlatform.auth === "apikey" && (
                <SetupCard
                  platform={activePlatform}
                  spaceId={spaceId}
                  onRecheck={recheck}
                  onKeyChanged={() => detectFor(draftPlatform, true)}
                />
              )}
              {composerCard}
              {contextBar}
              {runs.length > 0 && (
                <section className="ag-recent" aria-label="Recent sessions">
                  <div className="ag-recent__label">Recent</div>
                  {runs
                    .slice()
                    .sort((a, b) => b.startedAt - a.startedAt)
                    .slice(0, 6)
                    .map((r) => (
                      <button
                        key={r.id}
                        className="mln-listrow ag-recent__row"
                        onClick={() => {
                          setActiveRun(r.id);
                          setCreating(false);
                          stickToBottom.current = true;
                          requestAnimationFrame(() => taRef.current?.focus());
                        }}
                      >
                        <span className="ag-recent__logo">
                          <PlatformLogo id={r.adapter} size={14} />
                        </span>
                        <span className="ag-recent__title">{r.title || "Untitled session"}</span>
                        {r.state !== "done" && (
                          <span className={`ag-state is-${r.state}`}>
                            {r.state === "thinking" || r.state === "running" ? (
                              <Spinner size={10} />
                            ) : (
                              <span className="ag-state__dot" />
                            )}
                            {STATE_META[r.state].label}
                          </span>
                        )}
                        <span className="ag-recent__meta">{platformName(r.adapter)}</span>
                        <span className="ag-recent__time">{relTime(r.endedAt ?? r.startedAt)}</span>
                      </button>
                    ))}
                </section>
              )}
              <EarlierSessions
                spaceId={spaceId}
                active={creating}
                onOpened={async (runId) => {
                  setRuns(await client.call("agents.list", { spaceId: spaceId! }));
                  setActiveRun(runId);
                  setCreating(false);
                  stickToBottom.current = true;
                  requestAnimationFrame(() => taRef.current?.focus());
                }}
              />
            </div>
          </div>
        ) : (
          <>
            <FixContext.Provider value={{ platform: activePlatform, spaceId, recheck }}>
            <div className="ag-log" ref={logRef} onScroll={onLogScroll}>
              <div className="ag-column">
                {turns.length === 0 && !busy && (
                  <div className="ag-quiet">Send a message to {activePlatform?.label ?? "the agent"}.</div>
                )}
                {turns.map((t, i) => (
                  <TurnView
                    key={i}
                    turn={t}
                    live={busy && i === turns.length - 1}
                    cwd={current?.cwd}
                    onRespond={respond}
                    onOpen={openFile}
                    canRevert={!busy && (revertedFrom == null || i < revertedFrom)}
                    reverted={revertedFrom != null && i >= revertedFrom}
                    onRevert={() => revertTurn(i, t.checkpoint)}
                    onReview={(p) => {
                      setChangesFocus(p);
                      setChangesOpen(true);
                    }}
                  />
                ))}
                {busy && (
                  <div className="ag-working" aria-live="polite">
                    <span className="ag-shimmer">{state === "thinking" ? "Thinking" : "Working"}</span>
                    {runningFor && <span className="ag-working__time">{runningFor}</span>}
                    <span className="ag-working__hint">
                      <kbd className="mln-kbd">esc</kbd> to stop
                    </span>
                  </div>
                )}
              </div>
            </div>
            </FixContext.Provider>
            <div className="ag-dock">
              <div className="ag-column">
                {composerCard}
                {contextBar}
              </div>
            </div>
          </>
        )}
      </main>
      {changesOpen && (
        <ChangesPanel
          spaceId={spaceId}
          files={git?.files ?? []}
          session={sessionFiles}
          cwd={current?.cwd}
          focus={changesFocus}
          onFocus={setChangesFocus}
          onClose={() => setChangesOpen(false)}
          onOpen={openFile}
          onRefresh={refreshGit}
          status={git ?? undefined}
        />
      )}
      {lightbox && <Lightbox srcs={lightbox.srcs} index={lightbox.index} onClose={() => setLightbox(null)} />}
      <style>{GIT_CSS}</style>
      <style>{CSS}</style>
    </div>
    </ProseCtx.Provider>
  );
}

/** One turn: the prompt, then what the agent said and did, then the files it changed. */
function TurnView(props: {
  turn: Turn;
  live: boolean;
  cwd?: string;
  onRespond: (id: string, allow: boolean, remember?: boolean, answers?: Record<string, string[]>, reason?: string) => void;
  onOpen: (p: string, line?: number) => void;
  onReview: (path: string | null) => void;
  canRevert: boolean;
  reverted: boolean;
  onRevert: () => void;
}): ReactNode {
  const { turn } = props;
  const [showDiff, setShowDiff] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const lastWork = turn.blocks.reduce((n, b, i) => (b.kind === "work" ? i : n), -1);
  // Once the turn is over, all its work (tool calls and reasoning) folds into one row: "Worked for 2m 05s", as in T3.
  const workAt = turn.blocks.flatMap((b, i) => (b.kind === "work" ? [i] : []));
  const fold = !props.live && turn.blocks.some((b) => b.kind === "work" && b.steps.some((st) => st.kind === "tool"));
  const allSteps = fold ? workAt.flatMap((i) => (turn.blocks[i] as Extract<Block, { kind: "work" }>).steps) : [];
  const took = turn.startedAt && turn.endedAt && turn.endedAt > turn.startedAt ? turn.endedAt - turn.startedAt : undefined;
  return (
    <div className="ag-turn">
      {turn.prompt != null && <UserMessage text={turn.prompt} />}
      {turn.blocks.map((b, i) =>
        fold && b.kind === "work" ? (
          i === workAt[0] ? <WorkLog key={i} steps={allSteps} live={false} took={took} cwd={props.cwd} onOpen={props.onOpen} /> : null
        ) : (
          <BlockView
            key={i}
            block={b}
            live={props.live && i === lastWork}
            cwd={props.cwd}
            onRespond={props.onRespond}
            onOpen={props.onOpen}
          />
        ),
      )}
      {!props.live && turn.files.length > 0 && (
        <div className="ag-files">
          <div className="ag-files__head">
            <span>
              {turn.files.length} file{turn.files.length === 1 ? "" : "s"} changed
            </span>
            <Counts add={turn.files.reduce((n, f) => n + f.add, 0)} del={turn.files.reduce((n, f) => n + f.del, 0)} />
            <span className="ag-spacer" />
            {turn.diff && (
              <button className="ag-link" onClick={() => setShowDiff((x) => !x)}>
                {showDiff ? "Hide diff" : "Show diff"}
              </button>
            )}
            <button className="ag-link" onClick={() => props.onReview(null)}>
              Review changes
            </button>
            {turn.checkpoint &&
              (props.reverted ? (
                <span className="ag-quiet">Reverted</span>
              ) : confirmRevert ? (
                <>
                  <button
                    className="ag-link ag-link--danger"
                    onClick={() => {
                      setConfirmRevert(false);
                      props.onRevert();
                    }}
                  >
                    Undo this and later turns?
                  </button>
                  <button className="ag-link" onClick={() => setConfirmRevert(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  className="ag-link"
                  disabled={!props.canRevert}
                  title="Put the files back the way they were before this turn"
                  onClick={() => setConfirmRevert(true)}
                >
                  Revert
                </button>
              ))}
          </div>
          {showDiff && turn.diff && <DiffText diff={turn.diff} />}
          {turn.files.map((f) => (
            <button
              key={f.path}
              className="mln-listrow ag-files__row"
              onClick={() => props.onReview(shortPath(f.path, props.cwd))}
            >
              <LineIcon name={fileIconName(f.path)} size={14} />
              <span className="ag-files__name">{baseName(f.path)}</span>
              <span className="ag-files__dir">{dirOf(shortPath(f.path, props.cwd))}</span>
              {f.created && <span className="ag-tag">New</span>}
              <span className="ag-spacer" />
              <Counts add={f.add} del={f.del} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const dirOf = (p: string): string => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

function DiffText({ diff }: { diff: string }): ReactNode {
  const lines = diff.split("\n");
  const shown = lines.slice(0, 800);
  return (
    <pre className="ag-diff" aria-label="Changes made in this turn">
      {shown.map((l, i) => (
        <div
          key={i}
          className={
            l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ")
              ? "is-meta"
              : l.startsWith("@@")
                ? "is-hunk"
                : l.startsWith("+")
                  ? "is-add"
                  : l.startsWith("-")
                    ? "is-del"
                    : ""
          }
        >
          {l || " "}
        </div>
      ))}
      {lines.length > shown.length && <div className="is-meta">… {lines.length - shown.length} more lines. Use Review changes.</div>}
    </pre>
  );
}

function Counts({ add, del }: { add: number; del: number }): ReactNode {
  if (!add && !del) return null;
  return (
    <span className="ag-counts">
      {add > 0 && <span className="gd-add">+{add}</span>}
      {del > 0 && <span className="gd-del">−{del}</span>}
    </span>
  );
}

const ATTACHED_RE = /^\[Attached image: (.+)\]$/;
function UserMessage({ text }: { text: string }): ReactNode {
  // Attached images travel as `[Attached image: path]` lines (every harness can Read a path); show them as images.
  const prose = useContext(ProseCtx);
  const lines = text.split("\n");
  const images = lines.map((l) => ATTACHED_RE.exec(l.trim())?.[1]).filter((x): x is string => !!x);
  const body = lines.filter((l) => !ATTACHED_RE.test(l.trim())).join("\n").trim();
  const sources = useMemo(
    () => images.map((p) => ({ label: baseName(p), title: p, load: () => prose.readImage?.(p) ?? Promise.resolve(null) })),
    [images.join("\n"), prose], // eslint-disable-line react-hooks/exhaustive-deps
  );
  return (
    <div className="ag-user">
      {images.length > 0 && <ImageStrip sources={sources} className="ag-user__images" />}
      {body && <div className="ag-user__bubble">{body}</div>}
      <CopyButton text={text} className="ag-copy ag-copy--user" />
    </div>
  );
}

/** A row of images that open full size (as one gallery) on click; one that can't be read shows its name instead. */
function ImageStrip(props: { sources: Array<{ label: string; title?: string; load: () => Promise<string | null> }>; className: string }): ReactNode {
  const prose = useContext(ProseCtx);
  const [urls, setUrls] = useState<Array<string | null | undefined>>([]);
  useEffect(() => {
    let live = true;
    setUrls(props.sources.map(() => undefined));
    props.sources.forEach((src, i) =>
      void src.load().then((u) => live && setUrls((cur) => Object.assign([...cur], { [i]: u }))),
    );
    return () => {
      live = false;
    };
  }, [props.sources]);
  const loaded = urls.filter((u): u is string => !!u);
  return (
    <div className={`ag-imgs ${props.className}`}>
      {props.sources.map((src, i) => {
        const u = urls[i];
        if (u === undefined) return <span key={i} className="ag-img ag-img--wait" />;
        if (u === null)
          return (
            <span key={i} className="ag-img ag-img--missing" title={src.title}>
              <StepGlyph icon="file" size={13} />
              {src.label}
            </span>
          );
        return (
          <button key={i} className="ag-img" title={src.title} onClick={() => prose.showImages?.(loaded, loaded.indexOf(u))}>
            <img src={u} alt={src.label} />
          </button>
        );
      })}
    </div>
  );
}

/** The images a tool step returned or looked at. */
function StepImages(props: { images?: AgentImage[]; path?: string }): ReactNode {
  const prose = useContext(ProseCtx);
  const sources = useMemo(() => {
    const out: Array<{ label: string; title?: string; load: () => Promise<string | null> }> = [];
    for (const img of props.images ?? []) {
      if (img.data) out.push({ label: "image", load: () => Promise.resolve(`data:${img.mime};base64,${img.data}`) });
      else if (img.ref) out.push({ label: "image", load: () => prose.readMedia?.(img.ref!) ?? Promise.resolve(null) });
      else if (img.path) out.push({ label: baseName(img.path), title: img.path, load: () => prose.readImage?.(img.path!) ?? Promise.resolve(null) });
    }
    if (!out.length && props.path) out.push({ label: baseName(props.path), title: props.path, load: () => prose.readImage?.(props.path!) ?? Promise.resolve(null) });
    return out;
  }, [props.images, props.path, prose]);
  return sources.length ? <ImageStrip sources={sources} className="ag-step__images" /> : null;
}

/** Full-size images over the pane: ←/→ through a gallery, click to zoom to actual size, Esc or the backdrop closes. */
function Lightbox(props: { srcs: string[]; index: number; onClose: () => void }): ReactNode {
  const [i, setI] = useState(props.index);
  const [zoom, setZoom] = useState(false);
  const { srcs, onClose } = props;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (e.key !== "Escape" && !step) return;
      // Captured before the pane's own keys, so Esc closes the image instead of stopping the agent.
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") onClose();
      else setI((x) => Math.min(srcs.length - 1, Math.max(0, x + step)));
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [srcs.length, onClose]);
  useEffect(() => setZoom(false), [i]);
  return (
    <div className="ag-lightbox" role="dialog" aria-modal="true" aria-label="Image" onClick={onClose}>
      <div className={`ag-lightbox__stage ${zoom ? "is-zoom" : ""}`} onClick={(e) => e.stopPropagation()}>
        <img src={srcs[i]} alt="" onClick={() => setZoom((z) => !z)} title={zoom ? "Fit to window" : "Actual size"} />
      </div>
      {srcs.length > 1 && (
        <>
          <button className="ag-lightbox__nav is-prev" aria-label="Previous image" disabled={i === 0} onClick={(e) => (e.stopPropagation(), setI(i - 1))}>
            <LineIcon name="right" size={16} />
          </button>
          <button className="ag-lightbox__nav is-next" aria-label="Next image" disabled={i === srcs.length - 1} onClick={(e) => (e.stopPropagation(), setI(i + 1))}>
            <LineIcon name="right" size={16} />
          </button>
          <span className="ag-lightbox__count">
            {i + 1} / {srcs.length}
          </span>
        </>
      )}
      <button className="ag-lightbox__close" aria-label="Close" onClick={onClose}>
        <LineIcon name="close" size={14} />
      </button>
    </div>
  );
}

function BlockView(props: {
  block: Block;
  live: boolean;
  cwd?: string;
  onRespond: (id: string, allow: boolean, remember?: boolean, answers?: Record<string, string[]>, reason?: string) => void;
  onOpen: (p: string, line?: number) => void;
}): ReactNode {
  const b = props.block;
  if (b.kind === "text") return <AssistantText text={b.text} streaming={b.streaming} onOpen={props.onOpen} />;
  if (b.kind === "system") return b.failure ? <FailureCard text={b.text} failure={b.failure} /> : <div className="ag-notice">{b.text}</div>;
  if (b.kind === "perm" && b.question === "ExitPlanMode")
    return <PlanReview id={b.id} plan={String((b.args as { plan?: unknown } | null)?.plan ?? "")} onRespond={props.onRespond} onOpen={props.onOpen} />;
  if (b.kind === "perm") return <Approval id={b.id} tool={b.question} args={b.args} reason={b.reason} onRespond={props.onRespond} />;
  if (b.kind === "ask") return <QuestionCard id={b.id} questions={b.questions} onRespond={props.onRespond} />;
  if (b.kind === "plan") return <PlanList steps={b.steps} explanation={b.explanation} />;
  return <WorkLog steps={b.steps} live={props.live} cwd={props.cwd} onOpen={props.onOpen} />;
}

/** One top-level markdown block. Memoised, so while a reply streams only its last block re-renders (T3). */
const ProseBlock = memo(function ProseBlock(props: { text: string; streaming?: boolean }): ReactNode {
  const ready = useHljs();
  // An unclosed fence is still being written: highlight it once it's complete.
  const html = useMemo(() => renderMarkdown(props.text), [props.text, ready]); // eslint-disable-line react-hooks/exhaustive-deps
  const prose = useContext(ProseCtx);
  const ref = useRef<HTMLDivElement>(null);
  // After each render: draw diagrams (once the block is complete) and load local images.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!props.streaming) void drawMermaid(el);
    for (const img of Array.from(el.querySelectorAll<HTMLImageElement>("img"))) {
      img.loading = "lazy";
      const src = img.getAttribute("src") ?? "";
      const t = fileTarget(src);
      if (!t || img.dataset.local || !prose.readImage) continue;
      img.dataset.local = "1";
      img.removeAttribute("src");
      void prose.readImage(t.path).then((url) => {
        if (url) img.src = url;
        else {
          // Missing: say which file instead of leaving a gap.
          const note = document.createElement("span");
          note.className = "ag-img ag-img--missing";
          note.textContent = baseName(t.path);
          note.title = t.path;
          img.replaceWith(note);
        }
      });
    }
  }, [html, props.streaming, prose]);
  return <div ref={ref} className="ag-prose__block" dangerouslySetInnerHTML={{ __html: html }} />;
});

// A token that looks like a project file path (optionally with :line) — clicked inline-code opens it.
function AssistantText(props: {
  text: string;
  streaming?: boolean;
  onOpen: (p: string, line?: number) => void;
  /** Whole-message copy button (off for reasoning). */
  copy?: boolean;
}): ReactNode {
  const prose = useContext(ProseCtx);
  const blocks = useMemo(() => splitMarkdownBlocks(props.text), [props.text]);
  const onClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest<HTMLButtonElement>(".ag-codecopy");
    if (copyBtn) {
      const code = copyBtn.parentElement?.querySelector("pre")?.textContent ?? "";
      void navigator.clipboard.writeText(code).then(() => {
        copyBtn.textContent = "Copied";
        setTimeout(() => (copyBtn.textContent = "Copy"), 1200);
      });
      return;
    }
    // Images open full size, with every image in the message as one gallery.
    const img = target.closest("img");
    if (img && img.src && !img.closest(".ag-mermaid")) {
      const all = Array.from(e.currentTarget.querySelectorAll<HTMLImageElement>(".ag-prose__block img")).map((x) => x.src).filter(Boolean);
      prose.showImages?.(all, Math.max(0, all.indexOf(img.src)));
      return;
    }
    // Links never navigate the agent tab: web links open a new tab, file links open the file in the editor.
    const a = target.closest("a");
    if (a) {
      e.preventDefault();
      const href = a.getAttribute("href") ?? "";
      const t = fileTarget(href);
      if (t) props.onOpen(t.path, t.line);
      else if (/^https?:/i.test(href)) window.open(href, "_blank");
      return;
    }
    const code = target.closest("code");
    const t = code?.textContent?.trim();
    if (t && FILE_TOKEN.test(t) && !code?.closest("pre")) {
      e.preventDefault();
      const [p, line] = t.split(":");
      props.onOpen(p!, line ? Number(line) : undefined);
    }
  };
  return (
    <div className="ag-say">
      <div className="ag-prose" onClick={onClick}>
        {blocks.map((b, i) => (
          <ProseBlock key={i} text={b} streaming={props.streaming && i === blocks.length - 1} />
        ))}
      </div>
      {props.streaming && <span className="ag-caret" aria-hidden />}
      {!props.streaming && props.copy !== false && <CopyButton text={props.text} className="ag-copy" />}
    </div>
  );
}

/** A stretch of work (tool calls and the reasoning between them) as one compact log: open while the agent works,
 *  folded to a summary once it's done ("Worked for 2m 05s" when the whole turn is folded into it). */
function WorkLog(props: {
  steps: Array<ToolItem | ThoughtItem>;
  live: boolean;
  /** How long the turn took, when this log holds all of a finished turn's work. */
  took?: number;
  cwd?: string;
  onOpen: (p: string, line?: number) => void;
}): ReactNode {
  const [open, setOpen] = useState(props.live);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched) setOpen(props.live);
  }, [props.live, touched]);
  const tools = props.steps.filter((s): s is ToolItem => s.kind === "tool");
  // Reasoning with no tool call around it reads as its own row.
  if (!tools.length)
    return (
      <>
        {props.steps.map((s, i) => (
          <ThoughtStep key={i} thought={s as ThoughtItem} onOpen={props.onOpen} />
        ))}
      </>
    );
  const failed = tools.filter((s) => s.isError).length;
  const verbs = Array.from(new Set(tools.map((s) => describeTool(s.tool, s.args).verb))).slice(0, 3);
  const count = `${tools.length} step${tools.length === 1 ? "" : "s"}`;
  return (
    <div className={`ag-work ${open ? "is-open" : ""}`}>
      <button
        className="ag-work__head"
        aria-expanded={open}
        onClick={() => {
          setTouched(true);
          setOpen((o) => !o);
        }}
      >
        <span className={`ag-work__chev ${open ? "is-open" : ""}`}>
          <LineIcon name="right" size={12} />
        </span>
        <span className="ag-work__summary">
          {props.live ? "Working" : props.took != null ? `Worked for ${duration(props.took)}` : count}
          <span className="ag-work__verbs">{props.took != null && !props.live ? `${count} · ${verbs.join(", ")}` : verbs.join(", ")}</span>
        </span>
        {failed > 0 && <span className="ag-work__failed">{failed} failed</span>}
      </button>
      {open && (
        <div className="ag-work__list">
          {props.steps.map((s, i) =>
            s.kind === "thought" ? (
              <ThoughtStep key={`t${i}`} thought={s} onOpen={props.onOpen} />
            ) : (
              <Step key={s.id || i} step={s} cwd={props.cwd} onOpen={props.onOpen} />
            ),
          )}
        </div>
      )}
    </div>
  );
}

// A lightbulb: the model's reasoning.
const THOUGHT_PATH = "M8 2.25a4 4 0 0 0-2.4 7.2c.5.4.8.9.8 1.5v.3h3.2v-.3c0-.6.3-1.1.8-1.5A4 4 0 0 0 8 2.25ZM6.6 13.5h2.8";

/** The model's reasoning as a work step: "Thought for 12s" with its opening line as a preview, the full text one
 *  click away; "Thinking" with the latest line while it streams. */
function ThoughtStep(props: { thought: ThoughtItem; onOpen: (p: string, line?: number) => void }): ReactNode {
  const t = props.thought;
  const [open, setOpen] = useState(false);
  const live = !!t.streaming;
  const took = t.at && t.endAt ? t.endAt - t.at : 0;
  const label = live ? "Thinking" : took >= 1000 ? `Thought for ${duration(took)}` : "Thought";
  const preview = thoughtPreview(live ? (t.text.split("\n").filter((l) => l.trim()).pop() ?? "") : t.text);
  return (
    <div className="ag-step ag-thoughtstep">
      <button className="ag-step__row" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="ag-step__ic">
          <svg viewBox="0 0 16 16" width={13} height={13} fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
            <path d={THOUGHT_PATH} />
          </svg>
        </span>
        <span className={`ag-step__verb ${live ? "ag-shimmer" : ""}`}>{label}</span>
        {preview && !open && <span className="ag-step__target ag-thoughtstep__preview">{preview}</span>}
      </button>
      {open && (
        <div className="ag-step__body ag-thoughtstep__body">
          <AssistantText text={t.text} streaming={live} onOpen={props.onOpen} copy={false} />
        </div>
      )}
    </div>
  );
}

function Step(props: {
  step: Extract<Item, { kind: "tool" }>;
  cwd?: string;
  onOpen: (p: string, line?: number) => void;
}): ReactNode {
  const s = props.step;
  const d = describeTool(s.tool, s.args);
  const [open, setOpen] = useState(false);
  const resultText =
    s.result == null
      ? ""
      : typeof s.result === "string"
        ? s.result
        : (() => {
            try {
              return JSON.stringify(s.result, null, 2);
            } catch {
              return String(s.result);
            }
          })();
  const argsText = s.args == null ? "" : typeof s.args === "string" ? s.args : JSON.stringify(s.args, null, 2);
  const editArgs = (s.args ?? {}) as { old_string?: string; new_string?: string; content?: string; file_path?: string };
  // Looking at an image file (Claude's Read, Codex's image view) shows the picture.
  const readsImage = s.tool === "Read" && !s.isError && /\.(png|jpe?g|gif|webp)$/i.test(editArgs.file_path ?? "");
  const showImages = s.done && (!!s.images?.length || readsImage);
  return (
    <div className={`ag-step ${s.isError ? "is-error" : ""}`}>
      <button className="ag-step__row" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="ag-step__ic">{!s.done ? <Spinner size={11} /> : <StepGlyph icon={d.icon} size={13} />}</span>
        <span className="ag-step__verb">{d.verb}</span>
        {d.target && <span className={`ag-step__target ${d.icon === "terminal" ? "is-mono" : ""}`}>{d.target}</span>}
        {d.edit && <Counts add={d.edit.add} del={d.edit.del} />}
        {s.isError && <span className="ag-step__err">Failed</span>}
      </button>
      {showImages && <StepImages images={s.images} path={readsImage ? editArgs.file_path : undefined} />}
      {open && (
        <div className="ag-step__body">
          {d.edit && (editArgs.old_string != null || editArgs.content != null) ? (
            <pre className="ag-code ag-code--diff">
              {(editArgs.old_string ?? "")
                .split("\n")
                .filter(Boolean)
                .map((l, i) => (
                  <span key={`d${i}`} className="ag-dl">
                    {"− " + l + "\n"}
                  </span>
                ))}
              {(editArgs.new_string ?? editArgs.content ?? "").split("\n").map((l, i) => (
                <span key={`a${i}`} className="ag-al">
                  {"+ " + l + "\n"}
                </span>
              ))}
            </pre>
          ) : (
            argsText && (
              <div className="ag-codewrap">
                <pre className="ag-code">{argsText}</pre>
                <CopyButton className="ag-copy ag-copy--code" text={argsText} />
              </div>
            )
          )}
          {s.done && resultText && !readsImage && (
            <div className="ag-codewrap">
              <pre className="ag-code ag-code--result">{resultText.slice(0, 4000)}</pre>
              <CopyButton className="ag-copy ag-copy--code" text={resultText} />
            </div>
          )}
          {d.edit && (
            <button className="ag-link" onClick={() => props.onOpen(shortPath(d.edit!.path, props.cwd))}>
              Open {baseName(d.edit.path)}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** An inline approval: what the agent wants to do, in words, with the detail one click away. */
function PlanList(props: { steps: PlanStep[]; explanation?: string }): ReactNode {
  const done = props.steps.filter((s) => s.status === "completed").length;
  return (
    <div className="ag-plan" aria-label="Plan">
      <div className="ag-plan__head">
        Plan <span className="ag-plan__count">{done}/{props.steps.length}</span>
      </div>
      {props.explanation && <div className="ag-plan__why">{props.explanation}</div>}
      <ol className="ag-plan__list">
        {props.steps.map((s, i) => (
          <li key={i} className={`ag-plan__step is-${s.status}`}>
            <span className="ag-plan__dot" aria-hidden />
            {s.text}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Approval(props: {
  id: string;
  tool: string;
  args: unknown;
  reason?: string;
  onRespond: (id: string, allow: boolean, remember?: boolean, answers?: Record<string, string[]>, reason?: string) => void;
}): ReactNode {
  const d = describeTool(props.tool, props.args);
  const [detail, setDetail] = useState(false);
  const argsText =
    props.args == null ? "" : typeof props.args === "string" ? props.args : JSON.stringify(props.args, null, 2);
  const allowRef = useRef<HTMLButtonElement>(null);
  useEffect(() => allowRef.current?.focus(), []);
  return (
    <div className="ag-approve" role="alertdialog" aria-label="Permission needed">
      <div className="ag-approve__head">
        <span className="ag-approve__ic" dangerouslySetInnerHTML={{ __html: SHIELD_SVG }} />
        <span className="ag-approve__q">
          Allow the agent to <strong>{d.ask}</strong>
          {d.target && <span className="ag-approve__target"> {d.target}</span>}?
        </span>
      </div>
      {props.reason && <div className="ag-approve__reason">{props.reason}</div>}
      {argsText && (
        <button className="ag-link ag-approve__more" onClick={() => setDetail((x) => !x)}>
          {detail ? "Hide details" : "Show details"}
        </button>
      )}
      {detail && <pre className="ag-code">{argsText}</pre>}
      <div className="ag-approve__actions">
        <button className="mln-btn mln-btn--ghost" onClick={() => props.onRespond(props.id, false)}>
          Deny
        </button>
        <button className="mln-btn mln-btn--ghost" title="Don't ask again for this kind of action this session" onClick={() => props.onRespond(props.id, true, true)}>
          Always allow
        </button>
        <button ref={allowRef} className="mln-btn mln-btn--primary" onClick={() => props.onRespond(props.id, true)}>
          Allow
        </button>
      </div>
    </div>
  );
}

/** Plan mode's hand-off: read the plan, then start building, build with edits auto-accepted, or ask for changes. */
function PlanReview(props: {
  id: string;
  plan: string;
  onRespond: (id: string, allow: boolean, remember?: boolean, answers?: Record<string, string[]>, reason?: string) => void;
  onOpen: (p: string, line?: number) => void;
}): ReactNode {
  const [revising, setRevising] = useState(false);
  const [note, setNote] = useState("");
  return (
    <div className="ag-approve ag-planreview" role="group" aria-label="Review the plan">
      <div className="ag-ask__h">Plan</div>
      <div className="ag-planreview__body">
        <AssistantText text={props.plan} onOpen={props.onOpen} />
      </div>
      {revising && (
        <input
          className="ag-ask__other"
          autoFocus
          placeholder="What should change?"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && props.onRespond(props.id, false, false, undefined, note.trim() || undefined)}
        />
      )}
      <div className="ag-approve__actions">
        <button
          className="mln-btn mln-btn--ghost"
          onClick={() => (revising ? props.onRespond(props.id, false, false, undefined, note.trim() || undefined) : setRevising(true))}
        >
          {revising ? "Send feedback" : "Keep planning"}
        </button>
        <button className="mln-btn mln-btn--ghost" title="Start building; keep asking before edits" onClick={() => props.onRespond(props.id, true, false, { mode: ["default"] })}>
          Build, ask first
        </button>
        <button className="mln-btn mln-btn--primary" title="Start building and accept file edits automatically" onClick={() => props.onRespond(props.id, true, true, { mode: ["acceptEdits"] })}>
          Build
        </button>
      </div>
    </div>
  );
}

/** The agent's question(s): pick an option (or type one), then the turn carries on with the answer. */
function QuestionCard(props: {
  id: string;
  questions: AgentQuestion[];
  onRespond: (id: string, allow: boolean, remember?: boolean, answers?: Record<string, string[]>, reason?: string) => void;
}): ReactNode {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const answerFor = (q: AgentQuestion): string[] => {
    const typed = (other[q.id] ?? "").trim();
    return [...(picked[q.id] ?? []), ...(typed ? [typed] : [])];
  };
  const ready = props.questions.every((q) => answerFor(q).length > 0);
  const toggle = (q: AgentQuestion, label: string) =>
    setPicked((p) => {
      const cur = p[q.id] ?? [];
      return { ...p, [q.id]: q.multiSelect ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label] };
    });
  const submit = () => props.onRespond(props.id, true, false, Object.fromEntries(props.questions.map((q) => [q.id, answerFor(q)])));
  return (
    <div className="ag-ask" role="group" aria-label="The agent has a question">
      {props.questions.map((q) => (
        <div key={q.id} className="ag-ask__q">
          {q.header && <div className="ag-ask__h">{q.header}</div>}
          <div className="ag-ask__t">{q.question}</div>
          <div className="ag-ask__opts">
            {q.options.map((o) => {
              const on = (picked[q.id] ?? []).includes(o.label);
              return (
                <button
                  key={o.label}
                  className={`ag-ask__opt${on ? " is-on" : ""}`}
                  aria-pressed={on}
                  onClick={() => {
                    toggle(q, o.label);
                    if (!q.multiSelect) setOther((x) => ({ ...x, [q.id]: "" }));
                  }}
                >
                  <span className="ag-ask__l">{o.label}</span>
                  {o.description && <span className="ag-ask__d">{o.description}</span>}
                </button>
              );
            })}
          </div>
          {q.allowOther !== false && (
            <input
              className="ag-ask__other"
              type={q.secret ? "password" : "text"}
              placeholder="Or type your own answer"
              value={other[q.id] ?? ""}
              onChange={(e) => {
                setOther((x) => ({ ...x, [q.id]: e.target.value }));
                if (!q.multiSelect && e.target.value) setPicked((p) => ({ ...p, [q.id]: [] }));
              }}
              onKeyDown={(e) => e.key === "Enter" && ready && submit()}
            />
          )}
        </div>
      ))}
      <div className="ag-approve__actions">
        <button className="mln-btn mln-btn--ghost" title="Let the agent decide" onClick={() => props.onRespond(props.id, false)}>
          Skip
        </button>
        <button className="mln-btn mln-btn--primary" disabled={!ready} onClick={submit}>
          Send answer
        </button>
      </div>
    </div>
  );
}

/** The project's changes beside the conversation: files this session touched first, then everything else. */
function ChangesPanel(props: {
  spaceId: string;
  files: GitFileStatus[];
  session: FileChange[];
  cwd?: string;
  focus: string | null;
  onFocus: (p: string | null) => void;
  onClose: () => void;
  onOpen: (p: string, line?: number) => void;
  onRefresh: () => void;
  status?: { branch: string; ahead?: number };
}): ReactNode {
  const client = useClient();
  const [data, setData] = useState<DiffData>({ kind: "idle" });
  const [view, setView] = useState<DiffView>(() => (lsGet("melon.agent.diffView") as DiffView) ?? "unified");
  const sessionPaths = new Set(props.session.map((f) => shortPath(f.path, props.cwd)));
  const ordered = [...props.files].sort((a, b) => Number(sessionPaths.has(b.path)) - Number(sessionPaths.has(a.path)));
  const focused = props.focus ? props.files.find((f) => f.path === props.focus) : undefined;

  useEffect(() => {
    if (!props.focus) return;
    setData({ kind: "loading" });
    const f = props.files.find((x) => x.path === props.focus);
    const untracked = f?.worktree === "untracked";
    (client as unknown as { call(m: string, p: unknown): Promise<GitFileDiff[]> })
      .call("git.diffDetail", { spaceId: props.spaceId, path: props.focus, untracked })
      .then((files) => setData({ kind: "ready", files }))
      .catch((e: unknown) => setData({ kind: "error", message: e instanceof Error ? e.message : String(e) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, props.focus, props.spaceId]);

  return (
    <aside className="ag-changes" aria-label="Changes">
      {props.focus ? (
        <FileDiffPanel
          path={props.focus}
          deleted={focused?.worktree === "deleted" || focused?.index === "deleted"}
          conflict={focused?.worktree === "conflicted" || focused?.index === "conflicted"}
          data={data}
          view={view}
          onView={(v) => {
            setView(v);
            lsSet("melon.agent.diffView", v);
          }}
          onOpen={props.onOpen}
          onBack={() => props.onFocus(null)}
          onRetry={() => props.onFocus(props.focus)}
        />
      ) : (
        <>
          <div className="mln-bar">
            <span className="ag-changes__title">Changes</span>
            <span className="ag-count">{props.files.length}</span>
            <span className="mln-bar__spacer" />
            <button className="mln-icon-btn ag-iconbtn" title="Refresh" aria-label="Refresh" onClick={props.onRefresh}>
              <LineIcon name="sync" />
            </button>
            <button
              className="mln-icon-btn ag-iconbtn"
              title="Close"
              aria-label="Close changes"
              onClick={props.onClose}
            >
              <LineIcon name="close" />
            </button>
          </div>
          <div className="ag-changes__list mln-scroll">
            {ordered.length === 0 ? (
              <div className="mln-empty">
                <div className="mln-empty__icon">
                  <LineIcon name="check" size={20} />
                </div>
                <div className="mln-empty__title">No changes</div>
                <div className="mln-empty__hint">The working tree matches the last commit.</div>
              </div>
            ) : (
              ordered.map((f, i) => {
                const mine = sessionPaths.has(f.path);
                const prevMine = i > 0 && sessionPaths.has(ordered[i - 1]!.path);
                const state = f.worktree !== "clean" ? f.worktree : f.index;
                return (
                  <div key={f.path}>
                    {(i === 0 || prevMine !== mine) && (
                      <div className="ag-changes__group">{mine ? "This session" : "Other changes"}</div>
                    )}
                    <button className="mln-listrow ag-changes__row" onClick={() => props.onFocus(f.path)}>
                      <LineIcon name={fileIconName(f.path)} size={14} />
                      <span className="ag-files__name">{baseName(f.path)}</span>
                      <span className="ag-files__dir">{dirOf(f.path)}</span>
                      <span className="ag-spacer" />
                      <span className={`ag-letter is-${state}`}>
                        {state === "untracked" ? "U" : state[0]!.toUpperCase()}
                      </span>
                    </button>
                  </div>
                );
              })
            )}
          </div>
          <CommitBar
            spaceId={props.spaceId}
            files={props.files}
            sessionPaths={sessionPaths}
            status={props.status}
            onDone={props.onRefresh}
          />
        </>
      )}
    </aside>
  );
}

/** Commit what the agent changed (or everything), then push and open a pull request: the T3 Code git flow. */
function CommitBar(props: {
  spaceId: string;
  files: GitFileStatus[];
  sessionPaths: Set<string>;
  status?: { branch: string; ahead?: number };
  onDone: () => void;
}): ReactNode {
  const client = useClient() as unknown as { call(m: string, p: unknown): Promise<unknown> };
  const [message, setMessage] = useState("");
  const [scopeAll, setScopeAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; url?: string; error?: boolean } | null>(null);
  const mine = props.files.filter((f) => props.sessionPaths.has(f.path));
  const scope = scopeAll || mine.length === 0 ? props.files : mine;
  const names = scope.slice(0, 2).map((f) => baseName(f.path));
  const suggestion = scope.length ? `Update ${names.join(", ")}${scope.length > 2 ? ` and ${scope.length - 2} more` : ""}` : "";
  const ahead = props.status?.ahead ?? 0;
  const branch = props.status?.branch;
  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setNote({ text: String((e as Error).message ?? e).split("\n")[0]!.slice(0, 160), error: true });
    } finally {
      setBusy(null);
      props.onDone();
    }
  };
  if (!scope.length && !ahead && !note) return null;
  return (
    <div className="ag-commit">
      {scope.length > 0 && (
        <>
          <input
            className="ag-ask__other"
            placeholder={suggestion}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            aria-label="Commit message"
          />
          <div className="ag-commit__row">
            {mine.length > 0 && mine.length < props.files.length && (
              <button className="ag-link" onClick={() => setScopeAll((x) => !x)}>
                {scopeAll ? "Only this session" : `Include all ${props.files.length}`}
              </button>
            )}
            <span className="ag-spacer" />
            <button
              className="mln-btn mln-btn--primary"
              disabled={busy != null}
              onClick={() =>
                void act("commit", async () => {
                  await client.call("git.commit", { spaceId: props.spaceId, message: message.trim() || suggestion, paths: scope.map((f) => f.path), ...(branch ? { expectBranch: branch } : {}) });
                  setMessage("");
                  setNote({ text: "Committed." });
                })
              }
            >
              {busy === "commit" ? "Committing…" : `Commit ${scope.length} file${scope.length === 1 ? "" : "s"}`}
            </button>
          </div>
        </>
      )}
      {ahead > 0 && (
        <div className="ag-commit__row">
          <span className="ag-quiet">
            {ahead} commit{ahead === 1 ? "" : "s"} ahead{branch ? ` on ${branch}` : ""}
          </span>
          <span className="ag-spacer" />
          <button
            className="mln-btn mln-btn--ghost"
            disabled={busy != null}
            onClick={() => void act("push", async () => {
              await client.call("git.push", { spaceId: props.spaceId });
              setNote({ text: "Pushed." });
            })}
          >
            {busy === "push" ? "Pushing…" : "Push"}
          </button>
          <button
            className="mln-btn mln-btn--ghost"
            disabled={busy != null}
            title="Push, then open a pull request with GitHub's gh"
            onClick={() =>
              void act("pr", async () => {
                await client.call("git.push", { spaceId: props.spaceId });
                const log = (await client.call("git.log", { spaceId: props.spaceId, limit: 1 })) as Array<{ subject: string }>;
                const pr = (await client.call("git.prCreate", { spaceId: props.spaceId, title: log[0]?.subject ?? branch ?? "Changes" })) as { url: string; number: number };
                setNote({ text: `Opened PR #${pr.number}`, url: pr.url });
              })
            }
          >
            {busy === "pr" ? "Opening…" : "Open PR"}
          </button>
        </div>
      )}
      {note && (
        <div className={`ag-commit__note${note.error ? " is-error" : ""}`}>
          {note.text}
          {note.url && (
            <>
              {" "}
              <a href={note.url} target="_blank" rel="noreferrer">
                View
              </a>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** What a failure card needs to offer its fix: the session's provider and Space (a remote Space's terminal runs on
 *  its host, so Sign In / Install / Update happen where the agent runs). */
const FixContext = createContext<{ platform?: PlatformInfo; spaceId?: string; recheck?: () => void }>({});

/** A turn that ended for a known reason: the plain explanation, the provider's own words, and the one-click fix. */
function FailureCard({ text, failure }: { text: string; failure: AgentFailure }): ReactNode {
  const { platform: pl, spaceId, recheck } = useContext(FixContext);
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const runInTerminal = (command: string) => {
    window.open(toolURL("terminal", spaceId ? { spaceId, command } : { command }), "_blank");
    recheck?.();
  };
  let fix: { label: string; run: () => void; title?: string } | null = null;
  if (failure.action === "signin" && pl?.authHint) fix = { label: "Sign In", title: `Runs ${pl.authHint}`, run: () => runInTerminal(pl.authHint!) };
  else if (failure.action === "install" && pl?.installHint)
    fix = { label: pl.auth === "oauth" && pl.authHint ? "Install and Sign In" : "Install", title: `Runs ${pl.installHint}`, run: () => runInTerminal(installAndSignIn(pl)) };
  else if (failure.action === "update" && pl?.updateHint) fix = { label: `Update ${pl.label}`, title: `Runs ${pl.updateHint}`, run: () => runInTerminal(pl.updateHint!) };
  else if (failure.action === "reconnect" && spaceId)
    fix = {
      label: "Reconnect",
      run: () => {
        setBusy(true);
        void client
          .call("remote.connectSpace", { spaceId })
          .catch(() => {})
          .finally(() => setBusy(false));
      },
    };
  const detail = failure.detail && !text.includes(failure.detail) ? failure.detail : null;
  return (
    <div className="ag-fail" role="alert">
      <div className="ag-fail__body">
        <div className="ag-fail__text">{text}</div>
        {detail && <div className="ag-fail__detail">{detail}</div>}
      </div>
      {fix && (
        <button className="mln-btn mln-btn--primary ag-fail__btn" title={fix.title} disabled={busy} onClick={fix.run}>
          {busy ? "Connecting…" : fix.label}
        </button>
      )}
    </div>
  );
}

/** The account a provider's sign-in uses (its subscription). */
const SUBSCRIPTION: Record<string, string> = { claude: "Claude", codex: "ChatGPT", cursor: "Cursor" };

/** Install a provider's CLI, then sign in, in one terminal (npm's absence is explained instead of failing silently). */
function installAndSignIn(pl: PlatformInfo): string {
  let cmd = pl.installHint!;
  if (/^npm /.test(cmd))
    cmd = `if command -v npm >/dev/null 2>&1; then ${cmd}; else echo "Installing ${pl.label} needs Node.js (npm): get it from https://nodejs.org, then try again."; false; fi`;
  return pl.authHint && pl.auth === "oauth" ? `${cmd} && ${pl.authHint}` : cmd;
}

/** A model id the list doesn't name, made readable ("claude-opus-5-5" → "Opus 5.5"). */
function prettyModelId(id: string | undefined): string {
  if (!id) return "Model";
  if (id === "default") return "Default";
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/i.exec(id);
  if (m) return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}`;
  return id;
}

/** Shown on the welcome screen when the chosen provider needs installing, signing in, or a key. */
function SetupCard(props: {
  platform: PlatformInfo;
  spaceId?: string;
  onRecheck: () => void;
  onKeyChanged: () => void;
}): ReactNode {
  const pl = props.platform;
  const runInTerminal = (command: string) => {
    window.open(toolURL("terminal", props.spaceId ? { spaceId: props.spaceId, command } : { command }), "_blank");
  };
  return (
    <div className="ag-setup">
      {!pl.available ? (
        <div className="ag-setup__row">
          <PlatformLogo id={pl.id} size={20} />
          <div className="ag-setup__text">
            <div className="ag-setup__title">{pl.label} isn't installed</div>
            {pl.installHint && <code className="ag-setup__cmd">{pl.installHint}</code>}
          </div>
          {pl.installHint && (
            <button
              className="mln-btn mln-btn--primary"
              title={pl.authHint ? `Runs ${pl.installHint}, then ${pl.authHint}` : `Runs ${pl.installHint}`}
              onClick={() => runInTerminal(installAndSignIn(pl))}
            >
              {pl.auth === "oauth" && pl.authHint ? "Install and Sign In" : "Install in Terminal"}
            </button>
          )}
          <button className="mln-btn mln-btn--ghost" onClick={props.onRecheck}>
            Check again
          </button>
        </div>
      ) : (
        <div className="ag-setup__row">
          <PlatformLogo id={pl.id} size={20} />
          <div className="ag-setup__text">
            <div className="ag-setup__title">{pl.label} needs a sign-in</div>
            <div className="ag-setup__hint">
              {pl.auth === "oauth"
                ? `Sign in with your ${SUBSCRIPTION[pl.id] ?? pl.label} account (a subscription works), or paste an API key below.`
                : "Paste an API key below, or sign in from the terminal."}
            </div>
          </div>
          {pl.authHint && (
            <button className="mln-btn mln-btn--primary" onClick={() => runInTerminal(pl.authHint!)}>
              Sign In
            </button>
          )}
          {pl.docsUrl && (
            <a className="ag-link" href={pl.docsUrl} target="_blank" rel="noreferrer">
              Docs
            </a>
          )}
        </div>
      )}
      {pl.apiKeyEnv && (
        <SecretField envName={pl.apiKeyEnv} label="Stored in your Keychain as" onChanged={props.onKeyChanged} />
      )}
    </div>
  );
}

/** Latest-turn input tokens ≈ current context size, as a small ring that turns amber past 80%. */
function ContextMeter({ usage, window: win }: { usage?: { i: number; o: number; ctx?: number }; window: number }): ReactNode {
  const used = usage?.ctx ?? 0;
  if (!usage || !used) return <span className="ag-ctx">Usage</span>;
  const pct = Math.min(100, Math.round((used / win) * 100));
  const r = 6.5;
  const c = 2 * Math.PI * r;
  return (
    <span
      className={`ag-ctx ${pct >= 80 ? "is-warn" : ""}`}
    >
      <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden>
        <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity=".2" strokeWidth="2" />
        <circle
          cx="8"
          cy="8"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${(pct / 100) * c} ${c}`}
          transform="rotate(-90 8 8)"
        />
      </svg>
      {pct}%
    </span>
  );
}

const LIMIT_NAMES: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "Weekly limit",
  seven_day_opus: "Weekly · Opus",
  seven_day_sonnet: "Weekly · Sonnet",
  monthly: "Monthly limit",
  primary: "Usage limit",
  secondary: "Usage limit",
};
const resetIn = (at: number): string => {
  const d = at - Date.now();
  if (d <= 0) return "Resets now";
  if (d < 3_600_000) return `Resets in ${Math.max(1, Math.round(d / 60_000))} min`;
  if (d < 86_400_000) return `Resets at ${new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  return `Resets ${new Date(at).toLocaleDateString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
};
const SHORT_NAMES: Record<string, string> = { five_hour: "5h", primary: "5h", seven_day: "Week", secondary: "Week", monthly: "Month" };
/**
 * The plan's 5-hour and weekly usage beside the context ring, as two small bars ("5h 42%", "Week 18%"). Only windows
 * the provider reported; nothing at all when it reported none (API keys, providers without plans, before a session).
 */
function PlanMeter({ plan }: { plan: PlanWindow[] }): ReactNode {
  const head = headlineWindows(plan);
  if (!head.length) return null;
  const tip = head
    .map((w) => `${LIMIT_NAMES[w.window] ?? w.window}: ${Math.round(w.used * 100)}% used${w.resetsAt ? ` · ${resetIn(w.resetsAt).toLowerCase()}` : ""}`)
    .join("\n");
  return (
    <span className="ag-plan" title={tip}>
      {head.map((w) => {
        const pct = Math.round(w.used * 100);
        return (
          <span key={w.window} className={`ag-plan__w ${pct >= 90 ? "is-danger" : pct >= 80 ? "is-warn" : ""}`}>
            <span className="ag-plan__name">{SHORT_NAMES[w.window] ?? w.window}</span>
            <span className="ag-plan__bar" aria-hidden>
              <span style={{ width: `${Math.max(4, Math.min(100, pct))}%` }} />
            </span>
            {pct}%
          </span>
        );
      })}
    </span>
  );
}
function UsageBar({ pct }: { pct: number }): ReactNode {
  const tone = pct >= 90 ? "is-danger" : pct >= 80 ? "is-warn" : "";
  return (
    <span className={`ag-ubar ${tone}`} aria-hidden>
      <span style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
    </span>
  );
}
/**
 * What this session has used, from the token counts the provider already reports (no slash command): the context
 * window, the session's tokens, the plan's usage windows, and for Claude on an API key its own price estimate.
 * Each provider shows only what it reports.
 */
function UsagePanel(props: {
  usage?: Usage;
  plan: PlanWindow[];
  window: number;
  platform: string;
  apiKey: boolean;
  canCompact: boolean;
  onCompact: () => void;
}): ReactNode {
  const u = props.usage;
  const ctxPct = u?.ctx ? Math.min(100, Math.round((u.ctx / props.window) * 100)) : null;
  return (
    <div className="ag-usagep">
      <div className="mln-pop__label">Context window</div>
      {ctxPct == null ? (
        <div className="ag-usagep__row ag-usagep__muted">Shows after the first reply.</div>
      ) : (
        <div className="ag-usagep__row" title={`${u!.ctx!.toLocaleString()} of ${props.window.toLocaleString()} tokens`}>
          <span className="ag-usagep__main">
            <span>
              {kfmt(u!.ctx!)} / {kfmt(props.window)}
            </span>
            <span className="ag-usagep__dim">{ctxPct}% used</span>
          </span>
          <UsageBar pct={ctxPct} />
        </div>
      )}
      {u && (u.i > 0 || u.o > 0) && (
        <>
          <div className="mln-pop__label">This session</div>
          <div className="ag-usagep__grid">
            <span>Input</span>
            <span>{kfmt(u.i)}</span>
            {u.cached ? (
              <>
                <span className="ag-usagep__dim">from cache</span>
                <span className="ag-usagep__dim">{kfmt(u.cached)}</span>
              </>
            ) : null}
            <span>Output</span>
            <span>{kfmt(u.o)}</span>
            {u.reasoning ? (
              <>
                <span className="ag-usagep__dim">reasoning</span>
                <span className="ag-usagep__dim">{kfmt(u.reasoning)}</span>
              </>
            ) : null}
            {props.platform === "claude" && props.apiKey && u.cost != null && (
              <>
                <span>Cost</span>
                <span>${u.cost.toFixed(2)}</span>
              </>
            )}
          </div>
        </>
      )}
      {props.plan.length > 0 && (
        <>
          <div className="mln-pop__label">{props.platform === "codex" ? "ChatGPT plan" : "Claude plan"}</div>
          {props.plan.map((l) => {
            const w = l.window;
            const pct = Math.round(l.used * 100);
            return (
              <div key={w} className="ag-usagep__row" title={l.at ? `Reported ${new Date(l.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : undefined}>
                <span className="ag-usagep__main">
                  <span>{LIMIT_NAMES[w] ?? w.replace(/_/g, " ")}</span>
                  <span className="ag-usagep__dim">{pct}% used</span>
                </span>
                <UsageBar pct={pct} />
                {l.resetsAt ? <span className="ag-usagep__dim ag-usagep__sub">{resetIn(l.resetsAt)}</span> : null}
              </div>
            );
          })}
        </>
      )}
      {props.canCompact && (
        <button className="mln-pop__item ag-usagep__compact" onClick={props.onCompact}>
          Compact the conversation
          <span className="ag-pop__desc">Summarise it to free up context</span>
        </button>
      )}
    </div>
  );
}

/**
 * Stores an API key in the encrypted secret store (macOS Keychain-backed master key, PLAN.md §7.4) under
 * its env-var name — the agent layer injects it into the agent process (local + remote). Values are write-
 * only here: we only learn whether one is SAVED (via secrets.list), never read it back into the field.
 */
/// Where to GET an API key for a given secret env var, so onboarding links straight to the provider's
/// key page instead of leaving the user to hunt for it. (The Claude path uses the Agent SDK, which
/// reuses your existing `claude` CLI login — no key needed there; this is for the API-key platforms.)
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
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    client
      .call("secrets.list", {})
      .then((r) => setSaved(r.names.includes(envName)))
      .catch(() => {});
  }, [client, envName]);
  const save = async () => {
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    // Saving a key authenticates the platform → re-detect its real models.
    try {
      await client.call("secrets.set", { name: envName, value: value.trim() });
      setSaved(true);
      setValue("");
      onChanged?.();
    } catch (e) {
      setError(`Couldn't save the key: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await client.call("secrets.delete", { name: envName });
      setSaved(false);
      onChanged?.();
    } catch (e) {
      setError(`Couldn't remove the key: ${(e as Error).message}`);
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
              Get your key
            </a>
          </>
        )}
      </span>
      <input
        className="agent-secret-input"
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder={saved ? "Saved. Paste a new key to replace it" : "Paste API key"}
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
      {error ? (
        <span className="agent-secret-err" role="alert">
          {error}
        </span>
      ) : (
        saved && !value && <span className="agent-secret-ok">Saved</span>
      )}
    </div>
  );
}

const COPY_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>';
function CopyButton({ text, className = "ag-copy" }: { text: string; className?: string }): ReactNode {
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
      {done ? <span className="ag-copied">Copied</span> : <span dangerouslySetInnerHTML={{ __html: COPY_SVG }} />}
    </button>
  );
}

// A token that looks like a project file path (optionally with :line) — clicked inline-code opens it.
const FILE_TOKEN = /^[~]?[\w./@-]+\.[A-Za-z0-9]{1,8}(:\d+)?$/;

const CSS = `
.ag{display:flex;height:100%;width:100%;background:var(--bg);color:var(--text);font:13px/1.5 var(--font-ui);overflow:hidden}
.ag-main{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
.ag-spacer{flex:1;min-width:0}
.ag-column{width:100%;max-width:760px;margin:0 auto;padding:0 24px;box-sizing:border-box}

/* header */
.ag-head{gap:9px;padding:0 10px 0 14px}
.ag-head__title{font-weight:600;font-size:13px;min-width:0;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-state{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500;color:var(--text-muted);white-space:nowrap}
.ag-state__dot{width:7px;height:7px;border-radius:50%;background:currentColor}
.ag-state.is-thinking,.ag-state.is-running{color:var(--accent-text)}
.ag-state.is-waiting{color:var(--warning)}
.ag-state.is-done{color:var(--text-muted)}
.ag-state.is-done .ag-state__dot{background:var(--success)}
.ag-state.is-error{color:var(--danger)}
.ag-state__time{color:var(--text-faint);font-variant-numeric:tabular-nums}
.ag-headbtn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:var(--text-muted);font:500 12.5px/1 var(--font-ui);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.ag-headbtn:hover,.ag-headbtn.is-on{background:var(--bg-hover);color:var(--text)}
.ag-headbtn:focus-visible,.ag-chip:focus-visible,.ag-icon:focus-visible,.ag-send:focus-visible,.ag-link:focus-visible,.ag-work__head:focus-visible,.ag-step__row:focus-visible{outline:none;box-shadow:0 0 0 2px var(--accent-line)}
.ag-iconbtn{width:28px;height:28px}
.ag-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--accent-soft);color:var(--accent-text);font:600 11px/1 var(--font-ui);font-variant-numeric:tabular-nums}
.ag-ctx{display:inline-flex;align-items:center;gap:5px;font:500 11.5px/1 var(--font-ui);color:var(--text-muted);font-variant-numeric:tabular-nums}
.ag-ctx svg{color:var(--accent-text)}
.ag-ctx.is-warn,.ag-ctx.is-warn svg{color:var(--warning)}
.ag-ctxbtn{padding:0 8px;gap:10px}
.ag-plan{display:inline-flex;align-items:center;gap:8px;padding-left:10px;border-left:1px solid var(--border-subtle);font:500 11.5px/1 var(--font-ui);color:var(--text-muted);font-variant-numeric:tabular-nums}
.ag-plan__w{display:inline-flex;align-items:center;gap:4px}
.ag-plan__name{color:var(--text-faint)}
.ag-plan__bar{display:block;width:22px;height:4px;border-radius:2px;background:var(--bg-active);overflow:hidden}
.ag-plan__bar>span{display:block;height:100%;border-radius:2px;background:var(--accent);transition:width var(--dur) var(--ease)}
.ag-plan__w.is-warn,.ag-plan__w.is-warn .ag-plan__name{color:var(--warning)}
.ag-plan__w.is-warn .ag-plan__bar>span{background:var(--warning)}
.ag-plan__w.is-danger,.ag-plan__w.is-danger .ag-plan__name{color:var(--danger)}
.ag-plan__w.is-danger .ag-plan__bar>span{background:var(--danger)}
@media (max-width:520px){.ag-plan__bar{display:none}}
.ag-pop--usage{min-width:264px;padding-bottom:6px}
.ag-usagep{display:flex;flex-direction:column;gap:2px}
.ag-usagep__row{display:flex;flex-direction:column;gap:5px;padding:4px 9px 6px}
.ag-usagep__main{display:flex;justify-content:space-between;gap:12px;font-variant-numeric:tabular-nums}
.ag-usagep__dim{color:var(--text-faint)}
.ag-usagep__muted{color:var(--text-faint);font-size:12px}
.ag-usagep__sub{font-size:11.5px}
.ag-usagep__grid{display:grid;grid-template-columns:1fr auto;gap:3px 12px;padding:2px 9px 6px;font-variant-numeric:tabular-nums}
.ag-usagep__grid>span:nth-child(even){text-align:right}
.ag-usagep__compact{flex-direction:column;align-items:flex-start;gap:2px;margin-top:4px;border-top:1px solid var(--border-subtle);border-radius:0 0 8px 8px;padding-top:8px}
.ag-ubar{display:block;height:4px;border-radius:2px;background:var(--bg-active);overflow:hidden}
.ag-ubar>span{display:block;height:100%;border-radius:2px;background:var(--accent);transition:width var(--dur) var(--ease)}
.ag-ubar.is-warn>span{background:var(--warning)}
.ag-ubar.is-danger>span{background:var(--danger)}

/* conversation */
.ag-log{flex:1;min-height:0;overflow-y:auto;padding:28px 0 12px;scroll-behavior:auto}
.ag-turn{display:flex;flex-direction:column;gap:14px;padding-bottom:26px}
.ag-quiet{color:var(--text-faint);text-align:center;padding:48px 0}
.ag-user{position:relative;display:flex;flex-direction:column;align-items:flex-end;gap:6px;padding-left:48px}
.ag-user__images{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.ag-imgs{display:flex;flex-wrap:wrap;gap:6px}
.ag-img{display:inline-flex;padding:0;border:0;background:none;border-radius:10px;overflow:hidden;cursor:zoom-in;box-shadow:inset 0 0 0 .5px var(--border),var(--shadow-sm)}
.ag-img img{display:block;max-height:192px;min-width:96px;max-width:min(100%,360px);object-fit:cover}
.ag-img--wait{width:120px;height:96px;background:var(--bg-raised);cursor:default}
.ag-img--missing{align-items:center;gap:6px;font-size:12px;color:var(--text-faint);padding:6px 10px;background:var(--bg-raised);cursor:default}
.ag-step__images{padding:4px 0 6px 26px}
.ag-step__images .ag-img img{max-height:240px;max-width:min(100%,420px)}
.ag-attach img{cursor:zoom-in}
.ag-attach-err{font-size:12px;color:var(--danger,#e5534b);padding:0 2px}
.ag-lightbox{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(8,9,11,.82);backdrop-filter:blur(6px)}
.ag-lightbox__stage{max-width:92vw;max-height:88vh;overflow:auto;border-radius:10px}
.ag-lightbox__stage img{display:block;max-width:92vw;max-height:88vh;object-fit:contain;cursor:zoom-in}
.ag-lightbox__stage.is-zoom img{max-width:none;max-height:none;cursor:zoom-out}
.ag-lightbox__nav,.ag-lightbox__close{position:absolute;display:grid;place-items:center;width:34px;height:34px;border:0;border-radius:50%;background:rgba(255,255,255,.12);color:#fff;cursor:default}
.ag-lightbox__nav:hover:not(:disabled),.ag-lightbox__close:hover{background:rgba(255,255,255,.22)}
.ag-lightbox__nav:disabled{opacity:.3}
.ag-lightbox__nav.is-prev{left:18px;top:50%;transform:translateY(-50%) rotate(180deg)}
.ag-lightbox__nav.is-next{right:18px;top:50%;transform:translateY(-50%)}
.ag-lightbox__close{top:16px;right:16px}
.ag-lightbox__count{position:absolute;bottom:18px;left:50%;transform:translateX(-50%);font-size:12px;color:rgba(255,255,255,.75);font-variant-numeric:tabular-nums}
.ag-user__bubble{max-width:100%;background:var(--bg-raised);border-radius:16px 16px 5px 16px;padding:9px 14px;white-space:pre-wrap;overflow-wrap:anywhere;box-shadow:inset 0 0 0 .5px var(--border)}
.ag-say{position:relative}
.ag-prose{line-height:1.62;overflow-wrap:anywhere}
.ag-prose>:first-child{margin-top:0}.ag-prose>:last-child{margin-bottom:0}
.ag-prose p{margin:.5em 0}
.ag-prose h1,.ag-prose h2,.ag-prose h3{font-size:14px;font-weight:650;margin:1.1em 0 .4em}
.ag-prose ul,.ag-prose ol{margin:.4em 0;padding-left:1.4em}
.ag-prose li{margin:.15em 0}
.ag-prose a{color:var(--accent-text);text-decoration:none}
.ag-prose a:hover{text-decoration:underline}
.ag-prose code{font:12px var(--font-mono);background:var(--bg-raised);padding:.12em .38em;border-radius:5px}
.ag-prose :not(pre)>code{cursor:pointer}
.ag-prose :not(pre)>code:hover{box-shadow:inset 0 0 0 1px var(--accent-line)}
.ag-prose pre{background:var(--bg-sunken);border-radius:10px;padding:11px 13px;overflow:auto;box-shadow:inset 0 0 0 .5px var(--border-subtle)}
.ag-prose pre code{background:none;padding:0;cursor:text}
.ag-prose blockquote{margin:.5em 0;padding-left:12px;border-left:2px solid var(--border-strong);color:var(--text-muted)}
.ag-prose table{border-collapse:collapse;margin:0}
.ag-prose .ag-table{max-width:100%;overflow-x:auto;margin:.5em 0}
.ag-prose img{max-width:min(100%,30rem);max-height:30rem;border-radius:8px;cursor:zoom-in}
.ag-prose .ag-img--missing{display:inline-flex}
.ag-pre{position:relative}
.ag-codecopy{position:absolute;top:6px;right:6px;padding:2px 8px;border:0;border-radius:6px;font:500 11px var(--font-ui,inherit);color:var(--text-muted);background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border);opacity:0;transition:opacity .12s;cursor:default}
.ag-pre:hover .ag-codecopy,.ag-codecopy:focus-visible{opacity:1}
.ag-mermaid.is-drawn{display:flex;justify-content:center;padding:10px;border-radius:10px;background:var(--bg-sunken);overflow-x:auto}
.ag-mermaid.is-drawn svg{max-width:100%;height:auto}
.ag-mermaid__err{font-size:11.5px;color:var(--text-faint);margin-top:4px}
.hljs-keyword,.hljs-selector-tag,.hljs-built_in,.hljs-type,.hljs-meta .hljs-keyword{color:var(--accent-text)}
.hljs-string,.hljs-regexp,.hljs-addition,.hljs-attribute,.hljs-template-tag{color:var(--diff-add-fg)}
.hljs-number,.hljs-literal,.hljs-symbol,.hljs-bullet,.hljs-variable.constant_{color:var(--warning)}
.hljs-comment,.hljs-quote,.hljs-meta{color:var(--text-faint);font-style:italic}
.hljs-title,.hljs-title.function_,.hljs-section,.hljs-name{color:var(--status-running)}
.hljs-attr,.hljs-property,.hljs-params,.hljs-selector-class,.hljs-selector-id{color:var(--text-muted)}
.hljs-deletion{color:var(--diff-del-fg)}
.ag-prose th,.ag-prose td{border:1px solid var(--border);padding:4px 9px}
.ag-caret{display:inline-block;width:7px;height:15px;margin-left:2px;vertical-align:text-bottom;border-radius:2px;background:var(--accent);animation:ag-blink 1s steps(2) infinite}
@keyframes ag-blink{50%{opacity:0}}
.ag-fail{align-self:stretch;display:flex;align-items:center;gap:12px;background:var(--bg-raised);border:1px solid color-mix(in srgb,var(--danger) 35%,transparent);border-radius:10px;padding:10px 12px;font-size:12.5px}
.ag-fail__body{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.ag-fail__text{color:var(--text)}
.ag-fail__detail{color:var(--text-muted);font-size:11.5px;font-family:var(--font-mono);overflow-wrap:anywhere}
.ag-fail__btn{flex:none}
.ag-notice{align-self:center;color:var(--text-muted);font-size:12px;background:var(--bg-raised);border-radius:8px;padding:5px 11px}
.ag-copy{position:absolute;top:-4px;right:-30px;width:24px;height:24px;display:grid;place-items:center;border:0;border-radius:6px;background:transparent;color:var(--text-faint);opacity:0;cursor:default;transition:opacity var(--dur) var(--ease),background var(--dur) var(--ease)}
.ag-copy:hover{background:var(--bg-hover);color:var(--text)}
.ag-say:hover .ag-copy,.ag-user:hover .ag-copy,.ag-codewrap:hover .ag-copy,.ag-copy:focus-visible{opacity:1}
/* Under the bubble at its right edge, like T3 and ChatGPT: space kept so nothing shifts when it appears. */
.ag-copy--user{position:static;align-self:flex-end;width:22px;height:22px;margin:-2px 2px 0 0}
.ag-copy--code{top:6px;right:6px;background:var(--bg-raised)}
.ag-copied{font-size:10.5px;font-weight:600;color:var(--success)}

/* work log */
.ag-work{display:flex;flex-direction:column;align-self:stretch}
.ag-work__head{display:inline-flex;align-items:center;gap:7px;align-self:flex-start;max-width:100%;height:26px;padding:0 8px 0 4px;margin-left:-4px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:500 12.5px/1 var(--font-ui);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.ag-work__head:hover{background:var(--bg-hover);color:var(--text)}
.ag-work__chev{display:inline-flex;transition:transform .16s var(--ease)}
.ag-work__chev.is-open{transform:rotate(90deg)}
.ag-work__summary{display:inline-flex;gap:8px;align-items:baseline;min-width:0;overflow:hidden;white-space:nowrap}
.ag-work__verbs{color:var(--text-faint);font-weight:400;overflow:hidden;text-overflow:ellipsis}
.ag-work__failed{color:var(--danger);font-weight:500}
.ag-work__list{display:flex;flex-direction:column;margin:4px 0 0 9px;padding-left:12px;border-left:1px solid var(--border-subtle);animation:ag-in .16s var(--ease)}
@keyframes ag-in{from{opacity:0;transform:translateY(-2px)}}
.ag-step__row{display:flex;align-items:center;gap:8px;width:100%;min-height:26px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--text);font:12.5px/1.3 var(--font-ui);text-align:left;cursor:default}
.ag-step__row:hover{background:var(--bg-hover)}
.ag-step__ic{display:inline-flex;width:14px;justify-content:center;color:var(--text-muted);flex:none}
.ag-step.is-error .ag-step__ic{color:var(--danger)}
.ag-step__verb{font-weight:500;flex:none}
.ag-step__target{color:var(--text-muted);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-step__target.is-mono{font:11.5px var(--font-mono)}
.ag-step__err{color:var(--danger);font-size:11.5px;margin-left:auto}
.ag-step__body{display:flex;flex-direction:column;gap:6px;padding:4px 6px 8px 28px}
.ag-codewrap{position:relative}
.ag-code{margin:0;background:var(--bg-sunken);border-radius:8px;padding:8px 11px;overflow:auto;max-height:260px;font:11.5px/1.55 var(--font-mono);color:var(--text);white-space:pre}
.ag-code--result{color:var(--text-muted)}
.ag-code--diff .ag-dl{display:block;background:var(--diff-del-bg);color:var(--diff-del-fg)}
.ag-code--diff .ag-al{display:block;background:var(--diff-add-bg);color:var(--diff-add-fg)}
.ag-counts{display:inline-flex;gap:5px;font:500 11.5px/1 var(--font-mono);flex:none}

/* approvals */
.ag-approve{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;background:color-mix(in srgb,var(--warning) 8%,var(--bg-raised));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--warning) 35%,transparent);animation:ag-in .18s var(--ease)}
.ag-approve__head{display:flex;gap:9px;align-items:flex-start}
.ag-approve__ic{color:var(--warning);display:inline-flex;margin-top:2px}
.ag-approve__q{line-height:1.45}
.ag-approve__target{font:12px var(--font-mono);color:var(--text-muted);overflow-wrap:anywhere}
.ag-approve__more{align-self:flex-start;margin-left:22px}
.ag-link--danger{color:var(--danger,#d33)}
.ag-commit{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-top:1px solid var(--border)}
.ag-commit__row{display:flex;align-items:center;gap:8px}
.ag-commit__note{font-size:12px;color:var(--text-muted)}
.ag-commit__note.is-error{color:var(--danger,#d33)}
.ag-planreview__body{max-height:46vh;overflow:auto}
.ag-ask{display:flex;flex-direction:column;gap:12px;padding:12px 14px;border-radius:12px;background:color-mix(in srgb,var(--accent) 7%,var(--bg-raised));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 30%,transparent);animation:ag-in .18s var(--ease)}
.ag-ask__q{display:flex;flex-direction:column;gap:6px}
.ag-ask__h{font-size:12px;font-weight:600;color:var(--text-muted)}
.ag-ask__t{font-weight:600}
.ag-ask__opts{display:flex;flex-direction:column;gap:6px}
.ag-ask__opt{display:flex;flex-direction:column;gap:2px;text-align:left;padding:8px 10px;border-radius:9px;border:0;background:var(--bg-sunken);color:var(--text);box-shadow:inset 0 0 0 1px var(--border);cursor:pointer}
.ag-ask__opt:hover{background:color-mix(in srgb,var(--accent) 8%,var(--bg-sunken))}
.ag-ask__opt.is-on{box-shadow:inset 0 0 0 1.5px var(--accent);background:color-mix(in srgb,var(--accent) 12%,var(--bg-sunken))}
.ag-ask__d{font-size:12px;color:var(--text-muted)}
.ag-ask__other{padding:7px 10px;border-radius:9px;border:0;background:var(--bg-sunken);color:var(--text);box-shadow:inset 0 0 0 1px var(--border);font:inherit}
.ag-ask__other:focus{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent)}
.ag-thoughtstep .ag-step__ic{color:var(--text-faint)}
.ag-thoughtstep__preview{font-style:italic}
.ag-thoughtstep__body{padding:2px 0 6px 26px;color:var(--text-muted);font-size:12.5px}
.ag-approve__actions{display:flex;justify-content:flex-end;gap:8px}

/* files changed in a turn */
.ag-files{border-radius:12px;box-shadow:inset 0 0 0 1px var(--border-subtle);padding:4px}
.ag-files__head{display:flex;align-items:center;gap:8px;padding:6px 8px 6px 10px;font-size:12.5px;font-weight:500;color:var(--text-muted)}
.ag-files__row{gap:8px;font-size:12.5px}
.ag-files__name{font-weight:500;white-space:nowrap}
.ag-files__dir{color:var(--text-faint);font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left}
.ag-tag{font:600 10.5px/1 var(--font-ui);color:var(--success);background:color-mix(in srgb,var(--success) 14%,transparent);border-radius:4px;padding:3px 5px}
.ag-link{border:0;background:transparent;color:var(--accent-text);font:500 12.5px/1 var(--font-ui);padding:4px 6px;border-radius:6px;cursor:default;text-decoration:none}
.ag-link:hover{background:var(--accent-soft)}

/* working indicator */
.ag-working{display:flex;align-items:center;gap:10px;padding:2px 0 24px;font-size:12.5px}
.ag-shimmer{font-weight:500;background:linear-gradient(90deg,var(--text-faint) 0%,var(--text) 45%,var(--text-faint) 90%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:ag-shimmer 1.8s linear infinite}
@keyframes ag-shimmer{from{background-position:100% 0}to{background-position:-100% 0}}
.ag-working__time{color:var(--text-faint);font-variant-numeric:tabular-nums}
.ag-working__hint{margin-left:auto;color:var(--text-faint);display:inline-flex;gap:6px;align-items:center}

/* composer */
.ag-dock{flex:none;padding:6px 0 14px;background:linear-gradient(to bottom,transparent,var(--bg) 18px)}
.ag-composer{position:relative;display:flex;flex-direction:column;gap:6px;padding:12px 12px 10px 14px;border-radius:18px;background:var(--bg-raised);box-shadow:inset 0 0 0 1px var(--border),var(--shadow-sm);transition:box-shadow var(--dur) var(--ease)}
.ag-composer:focus-within{box-shadow:inset 0 0 0 1px var(--accent-line),0 0 0 3px var(--accent-soft),var(--shadow-sm)}
.ag-composer.is-drop{box-shadow:inset 0 0 0 1.5px var(--accent),0 0 0 4px var(--accent-soft)}
.ag-composer textarea{display:block;width:100%;resize:none;border:0;outline:none;background:transparent;color:var(--text);font:14px/1.55 var(--font-ui);padding:0 2px;min-height:24px;max-height:220px;overflow-y:auto}
.ag-composer textarea::placeholder{color:var(--text-faint)}
.ag-controls{display:flex;align-items:center;gap:4px;margin-left:-4px;min-width:0}
.ag-icon{display:inline-grid;place-items:center;width:30px;height:30px;border:0;border-radius:9px;background:transparent;color:var(--text-muted);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.ag-icon:hover{background:var(--bg-hover);color:var(--text)}
.ag-menuwrap{position:relative;min-width:0}
.ag-chip{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 9px;border:0;border-radius:9px;background:transparent;color:var(--text-muted);font:500 12.5px/1 var(--font-ui);cursor:default;white-space:nowrap;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.ag-chip:hover{background:var(--bg-hover);color:var(--text)}
.ag-chip__ic{display:inline-flex}
.ag-chip__strong{color:var(--text);min-width:0;overflow:hidden;text-overflow:ellipsis}
.ag-chip{max-width:100%}
.ag-chip__dim{color:var(--text-faint)}
.ag-chip.is-warn{color:var(--warning)}
.ag-chip.is-plan{color:var(--accent-text)}
.ag-send{display:inline-grid;place-items:center;width:32px;height:32px;border:0;border-radius:50%;background:var(--accent);color:var(--on-accent);cursor:default;transition:transform var(--dur) var(--ease),opacity var(--dur) var(--ease),background var(--dur) var(--ease)}
.ag-send:hover:not(:disabled){filter:brightness(1.08)}
.ag-send:active:not(:disabled){transform:scale(.92)}
.ag-send:disabled{background:var(--bg-active);color:var(--text-faint)}
.ag-send--queue{margin-right:6px}
.ag-queue{list-style:none;margin:0 0 6px;padding:0;display:flex;flex-direction:column;gap:4px}
.ag-queue__item{display:flex;align-items:center;gap:8px;padding:5px 6px 5px 10px;border-radius:8px;background:var(--bg-hover);font-size:12.5px;min-width:0}
.ag-queue__label{font-size:11.5px;font-weight:600;color:var(--text-faint);flex:none}
.ag-queue__text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text)}
.ag-queue__x{flex:none;width:22px;height:22px;font-size:15px;line-height:1}
.ag-send.is-stop{background:var(--text);color:var(--bg)}
.ag-pop{position:fixed;z-index:30;min-width:240px;width:max-content;max-width:min(380px,calc(100vw - 16px));display:flex;flex-direction:column;gap:1px;overflow-y:auto;overscroll-behavior:contain}
.ag-pop>*{flex:none}
.ag-pop--wide{min-width:280px}
.ag-pop--down{min-width:220px}
.ag-pop__row{justify-content:space-between}
.ag-pop__labelrow{display:flex;align-items:center;gap:6px}
.ag-pop__loading{display:flex;align-items:center;gap:8px;padding:8px 10px;font-size:12.5px;color:var(--text-faint)}
.ag-fadein{animation:ag-fadein .22s ease-out both}
@keyframes ag-fadein{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.ag-fadein{animation:none}}
.ag-perm{justify-content:flex-start;gap:10px}
.ag-perm .ag-pop__text{flex:1;min-width:0}
.ag-perm__ic{display:inline-grid;place-items:center;width:18px;color:var(--text-muted);flex:none;align-self:flex-start;margin-top:1px}
.ag-perm.is-active .ag-perm__ic{color:var(--accent-text)}
.ag-perm.is-warn .ag-perm__ic{color:var(--warning)}
.ag-pop__text{display:flex;flex-direction:column;gap:2px}
.ag-pop__title{font-weight:500}
.ag-pop__desc{font-size:11.5px;color:var(--text-faint)}
.ag-tabs{display:flex;gap:2px;padding:3px;margin:2px 2px 6px;border-radius:9px;background:var(--bg-sunken)}
.ag-tab{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:26px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:500 12px/1 var(--font-ui);cursor:default;white-space:nowrap}
.ag-tab.is-on{background:var(--bg-raised);color:var(--text);box-shadow:var(--shadow-sm)}
.ag-tab.is-off{opacity:.55}
.ag-effort{padding:4px 10px 8px}
.ag-switch{width:28px;height:16px;border-radius:8px;background:var(--bg-active);position:relative;flex:none;transition:background var(--dur) var(--ease)}
.ag-switch::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#fff;box-shadow:var(--shadow-sm);transition:transform .16s var(--ease)}
.ag-switch.is-on{background:var(--accent)}
.ag-switch.is-on::after{transform:translateX(12px)}
.ag-suggest{position:absolute;left:8px;right:8px;bottom:calc(100% + 6px);z-index:25;max-height:260px;overflow:auto}
.ag-suggest__cmd{font:500 12.5px var(--font-mono);min-width:80px}
.ag-suggest__desc{font-size:12px;color:var(--text-faint);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-attachments{display:flex;gap:8px;flex-wrap:wrap}
.ag-attach{position:relative;width:56px;height:56px;border-radius:10px;overflow:hidden;box-shadow:inset 0 0 0 1px var(--border)}
.ag-attach img{width:100%;height:100%;object-fit:cover}
.ag-attach button{position:absolute;top:3px;right:3px;width:18px;height:18px;display:grid;place-items:center;border:0;border-radius:50%;background:rgba(0,0,0,.62);color:#fff;cursor:default}
.ag-context{display:flex;align-items:center;gap:4px;padding:7px 4px 0;color:var(--text-faint);font-size:12px}
.ag-context__item{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 6px;border-radius:6px;border:0;background:transparent;color:inherit;font:inherit;white-space:nowrap}
.ag-context__btn{cursor:default}
.ag-context__btn:hover:not(:disabled){background:var(--bg-hover);color:var(--text)}
.ag-context__btn:disabled{opacity:.8}
.ag-context__hint{display:inline-flex;align-items:center;gap:5px}
.ag-context__hint .mln-kbd{margin-left:6px}

/* welcome */
.ag-welcome{flex:1;min-height:0;overflow:auto;display:flex;justify-content:center;padding:0 24px}
.ag-welcome__inner{width:100%;max-width:700px;display:flex;flex-direction:column;gap:14px;padding:min(22vh,200px) 0 40px}
.ag-welcome__title{margin:0 0 8px;text-align:center;font:600 22px/1.25 var(--font-ui);letter-spacing:-.01em}
.ag-welcome .ag-composer{padding:14px 12px 10px 16px}
.ag-welcome .ag-composer textarea{min-height:48px}
.ag-recent{display:flex;flex-direction:column;gap:1px;margin-top:22px}
.ag-recent__label{font:600 11.5px/1 var(--font-ui);color:var(--text-faint);padding:0 8px 8px}
.ag-recent__row{gap:10px;min-height:34px}
.ag-recent__title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-recent__logo{width:22px;height:22px;flex:none;display:grid;place-items:center;border-radius:6px;background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border)}
.ag-recent__meta{display:inline-flex;align-items:center;gap:5px;color:var(--text-faint);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ag-recent__sep{opacity:.7}
.ag-native__more{color:var(--text-muted);justify-content:flex-start;padding-left:40px}
.ag-native__head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:8px}
.ag-native__head .ag-recent__label{padding-bottom:0}
.ag-native__scope button{height:24px;padding:0 10px}
.ag-native__search{display:flex;align-items:center;gap:7px;height:30px;margin:0 0 6px;padding:0 6px 0 10px;border-radius:8px;background:var(--bg-sunken);box-shadow:inset 0 0 0 1px var(--border-subtle);color:var(--text-faint);transition:box-shadow var(--dur) var(--ease)}
.ag-native__search:focus-within{box-shadow:inset 0 0 0 1px var(--accent-line),0 0 0 2px var(--accent-line)}
.ag-native__search input{flex:1;min-width:0;border:0;outline:none;background:transparent;color:var(--text);font:400 13px/1 var(--font-ui)}
.ag-native__search input::placeholder{color:var(--text-faint)}
.ag-native__clear{display:grid;place-items:center;width:26px;height:26px;border:0;border-radius:6px;background:transparent;color:var(--text-faint);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.ag-native__clear:hover{background:var(--bg-hover);color:var(--text)}
.ag-native__clear:focus-visible{outline:none;box-shadow:0 0 0 2px var(--accent-line)}
.ag-native__list{display:flex;flex-direction:column;gap:1px}
.ag-native__item{display:flex;flex-direction:column}
.ag-native__main{flex:1;min-width:0;display:flex;align-items:baseline;gap:8px}
.ag-native__main .ag-recent__title{flex:0 1 auto}
.ag-native__folder{display:inline-flex;align-items:center;gap:4px;min-width:0;flex:0 1000 auto;color:var(--text-faint);font-size:12px}
.ag-native__folder svg{flex:none;align-self:center}
.ag-native__folder.is-gone .ag-native__path{text-decoration:line-through}
.ag-native__path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left}
.ag-native__warn{color:var(--danger)}
.ag-native__warn.is-soft{color:var(--warning)}
.ag-recent__row.is-blocked .ag-recent__title{color:var(--text-muted)}
.ag-native__confirm{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:2px 0 6px 40px;padding:8px 10px;border-radius:8px;background:var(--bg-raised);box-shadow:inset 0 0 0 1px var(--border-subtle);color:var(--text-muted);font-size:12px}
.ag-native__confirm>span{flex:1 1 220px}
.ag-native__go{height:26px}
.ag-native__err{margin:2px 0 6px 40px;color:var(--danger);font-size:12px}
.ag-native__empty{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 8px 4px;color:var(--text-faint);font-size:12px}
.ag-native__skel{display:flex;align-items:center;gap:10px;height:34px;padding:0 8px}
.ag-where{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:40%;padding:0 8px;height:22px;border-radius:6px;background:var(--bg-sunken);color:var(--text-muted);font-size:12px}
.ag-where svg{flex:none}
.ag-where__text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-recent__time{color:var(--text-faint);font-size:12px;font-variant-numeric:tabular-nums;min-width:56px;text-align:right;white-space:nowrap}
.ag-setup{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border-radius:14px;background:var(--bg-raised);box-shadow:inset 0 0 0 1px var(--border-subtle)}
.ag-setup__row{display:flex;align-items:center;gap:12px}
.ag-setup__text{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px}
.ag-setup__title{font-weight:600}
.ag-setup__hint{color:var(--text-muted);font-size:12.5px}
.ag-setup__cmd{align-self:flex-start;font:11.5px var(--font-mono);background:var(--bg-sunken);border-radius:6px;padding:4px 8px}
.ag-diff{margin:4px 4px 6px;padding:8px 0;max-height:360px;overflow:auto;border-radius:8px;background:var(--bg-sunken);font:11.5px/1.5 var(--font-mono)}
.ag-diff div{padding:0 10px;white-space:pre;min-width:max-content}
.ag-diff .is-add{background:var(--diff-add-bg);color:var(--text)}
.ag-diff .is-del{background:var(--diff-del-bg);color:var(--text)}
.ag-diff .is-hunk{color:var(--accent-text);opacity:.9}
.ag-diff .is-meta{color:var(--text-muted)}
.ag-plan{margin:8px 0;padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:transparent}
.ag-plan__head{font:600 12px var(--font-ui);color:var(--text-muted);display:flex;gap:8px;margin-bottom:6px}
.ag-plan__count{font-weight:500;opacity:.8}
.ag-plan__why{font-size:12.5px;color:var(--text-muted);margin-bottom:6px}
.ag-plan__list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:5px}
.ag-plan__step{display:flex;align-items:flex-start;gap:8px;font-size:13px;color:var(--text)}
.ag-plan__dot{flex:none;width:11px;height:11px;margin-top:3px;border-radius:50%;border:1.5px solid var(--text-muted)}
.ag-plan__step.is-in_progress .ag-plan__dot{border-color:var(--accent);background:radial-gradient(circle,var(--accent) 35%,transparent 40%)}
.ag-plan__step.is-completed{color:var(--text-muted);text-decoration:line-through}
.ag-plan__step.is-completed .ag-plan__dot{border-color:var(--accent);background:var(--accent)}
.ag-approve__reason{font-size:12.5px;color:var(--text-muted);margin:2px 0 4px}
.agent-onboard-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.agent-onboard-note{font-size:12px;color:var(--text-muted)}
.agent-onboard-note a{color:var(--accent-text);text-decoration:none}
.agent-secret-env{font:11px var(--font-mono);background:var(--bg-sunken);border-radius:4px;padding:1px 5px}
.agent-secret-input{flex:1;min-width:180px;height:30px;background:var(--bg-sunken);border:0;box-shadow:inset 0 0 0 1px var(--border);border-radius:8px;color:var(--text);font:12.5px var(--font-ui);padding:0 10px;outline:none}
.agent-secret-input:focus{box-shadow:inset 0 0 0 1px var(--accent-line),0 0 0 3px var(--accent-soft)}
.agent-onboard-btn{height:30px;padding:0 12px;border:0;border-radius:8px;background:var(--accent);color:var(--on-accent);font:600 12.5px var(--font-ui);cursor:default}
.agent-onboard-btn.ghost{background:transparent;color:var(--text-muted)}
.agent-onboard-btn:disabled{opacity:.45}
.agent-secret-ok{font-size:12px;color:var(--success);font-weight:500}
.agent-secret-err{font-size:12px;color:var(--danger)}

/* changes panel */
.ag-changes{flex:0 0 min(46%,620px);min-width:340px;display:flex;flex-direction:column;border-left:1px solid var(--border-subtle);background:var(--bg);animation:ag-slide .2s var(--ease)}
@keyframes ag-slide{from{opacity:0;transform:translateX(12px)}}
.ag-changes__title{font-weight:600}
.ag-changes__list{flex:1;min-height:0;overflow:auto;padding:6px}
.ag-changes__group{font:600 11.5px/1 var(--font-ui);color:var(--text-faint);padding:12px 8px 6px}
.ag-changes__row{gap:8px;font-size:12.5px}
.ag-changes .git-right__body{flex:1;min-height:0;overflow:auto}
.ag-letter{font:600 11px var(--font-mono);width:14px;text-align:center}
.ag-letter.is-modified{color:var(--warning)}
.ag-letter.is-added,.ag-letter.is-untracked{color:var(--success)}
.ag-letter.is-deleted{color:var(--danger)}

/* shared bits */
.agent-logo,.agent-logo svg{display:inline-flex;flex:none}
.agent-logo--codex,.agent-logo--cursor{color:var(--text)}
.agent-logo-fallback{display:inline-grid;place-items:center;width:16px;height:16px;border-radius:4px;background:var(--bg-active);font-size:10px;font-weight:700}
.agent-spinner{display:inline-block;flex:none;border-radius:50%;background:conic-gradient(from 0deg,transparent 0 25%,currentColor 80% 100%);-webkit-mask:radial-gradient(closest-side,transparent 60%,#000 63%);mask:radial-gradient(closest-side,transparent 60%,#000 63%);animation:agsp .85s cubic-bezier(.5,.1,.5,.9) infinite}
@keyframes agsp{to{transform:rotate(360deg)}}
/* Narrow panes (splits): the composer keeps one row — labels shrink to icons before anything overflows. */
@media (max-width:480px){.ag-chip__dim{display:none}.ag-context__hint{display:none}.ag-welcome{padding:0 14px}.ag-welcome__title{font-size:19px}}
@media (max-width:380px){.ag-chip__label{display:none}.ag-chip{padding:0 7px}}
@media (max-width:720px){.ag-changes{position:absolute;inset:0;min-width:0;z-index:40}.ag-context__hint{display:none}.ag-copy{right:-6px;top:-26px}}
`;
