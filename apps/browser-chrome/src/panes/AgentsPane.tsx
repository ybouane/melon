/**
 * Agents pane: a coding-agent conversation in the spirit of T3 Code. The tab IS the session.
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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { useClient, useConnected, useCoreEvent } from "@melon/client";
import type { AgentDefaults, AgentEvent, AgentRun, AgentRunId, AgentState, ModelInfo, NativeSessionInfo, GitFileDiff, GitFileStatus, PlatformInfo, SpaceId } from "@melon/types";
import { paneParams } from "./util.js";
import { keys } from "./keyHints.js";
import { openTerminalRunning, toolURL } from "../toolUrl.js";
import { EffortSlider, isEffort, type Effort } from "../components/EffortSlider.js";
import { fileIconName, LineIcon } from "./gitIcons.js";
import { FolderChoice, folderChoiceCss } from "./agents/folderChoice.js";
import { FileDiffPanel, type DiffData, type DiffView } from "./gitDiffView.js";
import { GIT_CSS } from "./gitStyles.js";
import {
  baseName,
  headlineWindows,
  planWindows,
  agentTabTitle,
  mergeSessionPages,
  heldBadge,
  relTime,
  rowAction,
  rowFolder,
  runFolderNote,
  sessionKey,
  shortPath,
  type FileChange,
  type PlanWindow,
  type SessionScope,
  type Usage,
} from "./agentModel.js";
import { ProseCtx, relativeTo, resolveAgainst } from "./agents/markdown.js";
import { FixContext, SUBSCRIPTION, installAndSignIn, useProviderAction } from "./agents/cards.js";
import { Lightbox, PAPERCLIP_SVG, SEND_SVG, STOP_SVG, Spinner, StepGlyph, dirOf } from "./agents/ui.js";
import { Composer, type ComposerHandle, type SlashCommand } from "./agents/composer/Composer.js";
import {
  PromptHistory,
  clearDraft,
  draftKey,
  loadDraft,
  loadDraftAttachments,
  loadDraftState,
  promptTooLong,
  saveDraft,
  saveDraftAttachments,
  PROMPT_MAX_CHARS,
} from "./agents/composer/drafts.js";
import { DraftSync } from "./agents/composer/draftSync.js";
import { Timeline } from "./agents/timeline/Timeline.js";
import { Elapsed, createThreadStore } from "./agents/timeline/rows.js";
import { tickTextContent } from "./agents/tick.js";
import { TurnChangesPanel, type TurnDiff } from "./agents/TurnChanges.js";
import { attachmentPath, toBase64, uploadAttachment, type UploadProgress } from "./agents/composer/uploads.js";

/** Something attached to the message being written: an image, a big paste, a terminal's output. `path` once uploaded. */
interface Attachment {
  id?: string;
  name: string;
  dataUrl: string;
  size?: number;
  path?: string;
}
const newAttachmentId = (): string => Math.random().toString(36).slice(2, 10);
import { buildTimeline, importStatus, liveSubagents, newTimelineCache, threadNowLine } from "./agents/presentation.js";
import { orderedTurns, type ThreadState } from "./agents/threadClient.js";
import { legacyThread } from "./agents/legacy.js";
import { coreSpeaksV2, useThreadSubscription, v2command } from "./agents/useThread.js";
import { BannerStack, ImportBar, QueueStrip, SubagentBar, ThreadNow, ownershipBanner, retryBanner, usageLimitBanner, type Banner } from "./agents/banners.js";
import { TIMELINE_CSS } from "./agents/styles.js";
import type { DispatchMode, ThreadInfo } from "./agents/threadTypes.js";
import { locale, t as tr, tn } from "@melon/i18n";

/** A v2 thread's usage in the shape the meters read. */
/** The conversation's first page is on its way (shown after a beat, so a quick load doesn't flash), or it failed and
 *  another try is scheduled. */
function ThreadLoading({ error, onRetry }: { error: string | null; onRetry: () => void }): ReactNode {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShown(true), 200);
    return () => clearTimeout(t);
  }, []);
  if (error)
    return (
      <div className="ag-loading is-error" role="alert">
        <span>{tr("Couldn't load this conversation. Trying again…")}</span>
        <span className="ag-loading__why">{error}</span>
        <button className="mln-btn ag-loading__retry" onClick={onRetry}>{tr("Try Now")}</button>
      </div>
    );
  if (!shown) return null;
  return (
    <div className="ag-loading" role="status" aria-live="polite">
      <Spinner size={14} />
      <span>{tr("Loading conversation…")}</span>
    </div>
  );
}

/** A v2 thread in the run list's shape (what the header and composer read from `current`). */
function threadAsRun(t: ThreadInfo, state: AgentState): AgentRun {
  return {
    id: t.threadId as AgentRunId,
    spaceId: (t.spaceId ?? "") as AgentRun["spaceId"],
    adapter: (t.provider ?? "claude") as AgentRun["adapter"],
    ...(t.model ? { model: t.model } : {}),
    ...(t.permissionMode ? { permissionMode: t.permissionMode } : {}),
    ...(t.effort ? { effort: t.effort } : {}),
    cwd: t.cwd ?? "",
    state,
    title: t.title ?? tr("Agent"),
    startedAt: t.createdAt ?? Date.now(),
    ...(t.turnStartedAt ? { turnStartedAt: t.turnStartedAt } : {}),
    transcriptPath: t.transcriptPath ?? "",
    ...(t.imported ? { imported: t.imported as AgentRun["imported"] } : {}),
  };
}

function v2Usage(t: ThreadInfo | null): Usage | undefined {
  if (!t) return undefined;
  const u: NonNullable<ThreadInfo["usage"]> = t.usage ?? { inputTokens: 0, outputTokens: 0 };
  const limits = (t as { limits?: Usage["limits"] }).limits;
  if (!t.usage && !t.context && !limits) return undefined;
  return {
    i: u.inputTokens ?? 0,
    o: u.outputTokens ?? 0,
    ...(u.cachedInputTokens != null ? { cached: u.cachedInputTokens } : {}),
    ...(u.reasoningTokens != null ? { reasoning: u.reasoningTokens } : {}),
    ...(u.costUsd != null ? { cost: u.costUsd } : {}),
    ...(t.context?.tokens != null ? { ctx: t.context.tokens } : {}),
    ...(t.context?.window != null ? { win: t.context.window } : {}),
    ...(limits ? { limits } : {}),
  };
}

/** The badge state a v2 thread is in (tab favicon, header). */
function v2State(s: ThreadState): AgentState {
  const turns = Object.values(s.turns);
  if (Object.values(s.requests).some((r) => r.status === "pending") || turns.some((t) => t.status === "waiting")) return "waiting";
  if (turns.some((t) => t.status === "running" || t.status === "starting" || t.status === "interrupting")) return s.live?.phase === "thinking" ? "thinking" : "running";
  const last = turns.filter((t) => t.status !== "queued").sort((a, b) => b.ordinal - a.ordinal)[0];
  return last?.status === "failed" ? "error" : "done";
}

const NO_EVENTS: AgentEvent[] = [];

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

/** This install's id in shared drafts (`agents.setDraft` deviceId). */
const draftDeviceId = (): string => {
  let id = lsGet("melon.agent.deviceId");
  if (!id || !/^[A-Za-z0-9:_.-]{1,128}$/.test(id)) {
    id = `mac-${(typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2)).slice(0, 12)}`;
    lsSet("melon.agent.deviceId", id);
  }
  return id;
};
const kfmt = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);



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
  if (f.size > ATTACH_MAX_BYTES) return { error: tr("{name} is over 10 MB.", { name }) };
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
const PLATFORM_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", cursor: "Grok Build", antigravity: "Antigravity", opencode: "OpenCode" };
const platformName = (id: string): string => PLATFORM_NAMES[id] ?? id;


// ── State → visual language ──────────────────────────────────────────────────────────────────
const STATE_META: Record<AgentState, { label: string; color: string }> = {
  thinking: { label: tr("Thinking"), color: "#f5b342" },
  running: { label: tr("Working"), color: "#57c7ff" },
  waiting: { label: tr("Needs you"), color: "#ff9f43" },
  done: { label: tr("Ready"), color: "#5af78e" },
  error: { label: tr("Error"), color: "#ff5c57" },
};
// Compact glyphs used only for the tab/window title prefix.

const SLASH_COMMANDS = [
  { cmd: "/compact", desc: tr("Summarise to free up context") },
  { cmd: "/clear", desc: tr("Start fresh (clears history)") },
  { cmd: "/model", desc: tr("Switch the model") },
  { cmd: "/init", desc: tr("Generate an AGENTS/CLAUDE.md") },
  { cmd: "/review", desc: tr("Review the recent changes") },
  { cmd: "/diff", desc: tr("Show the working-tree diff") },
  { cmd: "/test", desc: tr("Run the project's tests") },
  { cmd: "/memory", desc: tr("Edit project memory") },
  { cmd: "/agents", desc: tr("Manage subagents") },
  { cmd: "/mcp", desc: "MCP servers & tools" },
  { cmd: "/help", desc: tr("List every command") },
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
    { id: "auto", label: tr("Auto"), desc: tr("Claude's safety check approves routine steps and asks about risky ones"), icon: "shieldCheck" },
    { id: "default", label: tr("Manual"), desc: tr("Asks before every edit and command"), icon: "hand" },
    { id: "acceptEdits", label: tr("Accept edits"), desc: tr("Edits files without asking, asks before commands"), icon: "pen" },
    { id: "plan", label: tr("Plan"), desc: tr("Reads and plans; changes nothing until you approve the plan"), icon: "plan" },
  ],
  codex: [
    { id: "default", label: tr("Supervised"), desc: tr("Reads freely, asks before commands and file changes"), icon: "lock" },
    { id: "acceptEdits", label: tr("Auto-accept edits"), desc: tr("Edits in the project without asking, asks before other actions"), icon: "pen" },
    { id: "auto", label: tr("Auto"), desc: tr("Works in the project; Codex's reviewer approves routine requests, risky ones ask"), icon: "shieldCheck" },
    { id: "bypassPermissions", label: tr("Full access"), desc: tr("Commands and edits anywhere, never asks. Use with care"), icon: "shieldOff" },
  ],
};
const PERM_DEFAULT_MODES = PERM_MODES_BY.claude!;
const permModesFor = (platform?: string | null): PermMode[] => PERM_MODES_BY[platform ?? ""] ?? PERM_DEFAULT_MODES;
/** A mode the run already has, even one its provider's menu no longer offers (a Claude run left on Full access). */
const permInfo = (platform: string | null | undefined, id: string): PermMode =>
  permModesFor(platform).find((m) => m.id === id) ??
  Object.values(PERM_MODES_BY).flat().find((m) => m.id === id) ??
  (id === "bypassPermissions" ? { id, label: tr("Full access"), desc: "", icon: "shieldOff" } : { id, label: id, desc: "", icon: "shieldCheck" });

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
  // The live index (§9.1): a session started, grew or was renamed outside Melon.
  useEffect(() => {
    if (!active) return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const off = client.on("agent.sessionsChanged", () => {
      if (t) clearTimeout(t);
      t = setTimeout(() => void load("refresh"), 400);
    });
    return () => {
      off();
      if (t) clearTimeout(t);
    };
  }, [active, load, client]);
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

  const pick = (n: NativeSessionInfo, inSpaceFolder = false, moveHere = false) => {
    if (!spaceId || picking) return;
    const key = sessionKey(n);
    setPicking(key);
    setRowError(null);
    client
      .call("agents.importSession", { spaceId, provider: n.provider, sessionId: n.sessionId, ...(scope === "all" ? { scope } : {}), ...(inSpaceFolder ? { inSpaceFolder } : {}), ...(moveHere ? { moveHere } : {}) })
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
    <section className="ag-recent ag-native" aria-label={tr("Earlier sessions")}>
      <div className="ag-native__head">
        <div className="ag-recent__label" title={tr("Claude Code and Codex sessions started outside Melon. Pick one to carry on here.")}>{tr("Earlier sessions")}</div>
        {!legacy && (
          <div className="mln-segmented ag-native__scope" role="tablist" aria-label={tr("Which folders")}>
            {(
              [
                ["space", tr("This folder")],
                ["all", tr("All folders")],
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
          placeholder={scope === "all" ? tr("Search all sessions: title, folder, date, Claude or Codex") : tr("Search this folder's sessions")}
          aria-label={tr("Search earlier sessions")}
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
          <button className="ag-native__clear" aria-label={tr("Clear search")} onClick={() => setQuery("")}>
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
            act.kind === "blocked" ? act.short : act.kind === "moveToSpace" ? tr("Folder gone") : act.kind === "openElsewhere" ? tr("Open in {space}", { space: act.space }) : null;
          const held = heldBadge(n);
          return (
            <div key={key} className="ag-native__item">
              <button
                data-row
                className={`mln-listrow ag-recent__row${act.kind === "blocked" ? " is-blocked" : ""}`}
                aria-disabled={act.kind === "blocked" || undefined}
                disabled={picking !== null}
                title={act.kind === "blocked" ? act.reason : `${tr("{app} session in {folder}", { app: n.sourceLabel ?? platformName(n.provider), folder: n.cwd })}${n.firstPrompt && n.firstPrompt !== n.title ? `\n${n.firstPrompt}` : ""}`}
                onClick={() => {
                  if (act.kind === "blocked") setRowError({ key, text: act.reason });
                  else if (act.kind === "moveToSpace" || act.kind === "openElsewhere") setConfirm(confirm === key ? null : key);
                  else pick(n);
                }}
              >
                <span className="ag-recent__logo">
                  <PlatformLogo id={n.provider} size={14} />
                </span>
                <span className="ag-native__main">
                  <span className="ag-recent__title">{n.title}</span>
                  {/* Its folder: always for one outside the Space's folder, on hover for the others. */}
                  <span className={`ag-native__folder${n.missing ? " is-gone" : ""}${folder ? "" : " is-hover"}`} title={n.cwd}>
                    <LineIcon name="folder" size={11} />
                    <span className="ag-native__path">{folder ?? (n.folder || n.cwd)}</span>
                  </span>
                </span>
                <span className="ag-recent__meta">
                  {picking === key ? (
                    <Spinner size={10} />
                  ) : meta ? (
                    <span className={act.kind === "blocked" || act.kind === "openElsewhere" ? "ag-native__warn" : "ag-native__warn is-soft"}>{meta}</span>
                  ) : held ? (
                    <span className={`ag-native__held${held.running ? " is-running" : ""}`} title={held.title}>
                      {held.text}
                    </span>
                  ) : (
                    <>
                      {n.sourceLabel ?? platformName(n.provider)}
                      <span className="ag-recent__sep" aria-hidden>
                        ·
                      </span>
                      {n.partial ? tr("{count}+ messages", { count: n.messageCount }) : tn(n.messageCount, "{count} message", "{count} messages")}
                    </>
                  )}
                </span>
                <span className="ag-recent__time" title={new Date(n.updatedAt).toLocaleString(locale())}>
                  {relTime(n.updatedAt)}
                </span>
              </button>
              {confirm === key && act.kind === "openElsewhere" && (
                <div className="ag-native__confirm" role="group" aria-label={tr("Move this session to this Space")}>
                  <span>{tr("Open in {space}. Carry it on there, or move it to this Space (it leaves {space2}).", { space: act.space, space2: act.space })}</span>
                  <button className="mln-btn mln-btn--primary ag-native__go" disabled={picking !== null} onClick={() => pick(n, false, true)}>{tr("Move here")}</button>
                  <button className="mln-btn ag-native__go" onClick={() => setConfirm(null)}>{tr("Cancel")}</button>
                </div>
              )}
              {confirm === key && act.kind === "moveToSpace" && (
                <div className="ag-native__confirm" role="group" aria-label={tr("Carry on in this Space's folder")}>
                  <span>{tr("{folder} no longer exists. Codex can carry this session on in this Space's folder instead.", { folder: act.folder })}</span>
                  <button className="mln-btn mln-btn--primary ag-native__go" disabled={picking !== null} onClick={() => pick(n, true)}>{tr("Carry on here")}</button>
                  <button className="mln-btn ag-native__go" onClick={() => setConfirm(null)}>{tr("Cancel")}</button>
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
            {q ? scope === "space" ? tr("No session matches “{query}” in this folder.", { query: q }) : tr("No session matches “{query}”.", { query: q }) : scope === "space" ? tr("No earlier sessions in this folder.") : tr("No Claude Code or Codex sessions on this machine yet.")}
            {scope === "space" && !legacy && (
              <button className="ag-link" onClick={() => { setRows([]); setScope("all"); }}>{tr("Look in all folders")}</button>
            )}
          </div>
        )}
        {error && (
          <div className="ag-native__empty" role="alert">{tr("Couldn't list earlier sessions: {error}", { error })}<button className="ag-link" onClick={() => void load("reset")}>{tr("Try again")}</button>
          </div>
        )}
        {hasMore && (
          <button className="mln-listrow ag-recent__row ag-native__more" disabled={loading} onClick={() => void load("more")}>
            {loading ? <Spinner size={10} /> : tr("Show more")}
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
  const [menuOpen, setMenuOpen] = useState<"perm" | "model" | "more" | "usage" | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  /** Each attachment's upload, by id: started when it's added, awaited when the message is sent. */
  const [uploads, setUploads] = useState<Record<string, UploadProgress>>({});
  const uploading = useRef(new Map<string, Promise<string>>());
  const [attachError, setAttachError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ srcs: string[]; index: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesFocus, setChangesFocus] = useState<string | null>(null);
  /** The turn the Changes panel shows on its own (null: the whole working tree). */
  const [changesTurn, setChangesTurn] = useState<string | null>(null);
  const [git, setGit] = useState<{ branch: string; ahead?: number; files: GitFileStatus[] } | null>(null);
  const imgInput = useRef<HTMLInputElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const promptHistory = useRef(new PromptHistory()).current;
  /** Bumped when you send: the conversation jumps to its end. */
  const [followSignal, setFollowSignal] = useState(0);
  const follow = () => setFollowSignal((n) => n + 1);
  /** The rich (Tiptap) composer, or the plain textarea (a setting). */
  const [composerMode, setComposerMode] = useState<"rich" | "plain">(() => (lsGet("melon.agent.composer") === "plain" ? "plain" : "rich"));
  useEffect(() => lsSet("melon.agent.composer", composerMode), [composerMode]);
  /** While a turn runs, Enter steers (the default, as in T3) or queues; ⌘Enter does the other (T3 followUpBehavior). */
  // Melon's MCP server (browser + session control) for the open session: off unless turned on here.
  const [melonMcp, setMelonMcp] = useState(false);
  // The browser lives on this Mac: a Space on another machine (SSH host or Melon Server) runs its agents there, out of reach.
  const [spaceRemote, setSpaceRemote] = useState(false);
  useEffect(() => {
    setSpaceRemote(false);
    if (!spaceId) return;
    let live = true;
    void client
      .call("spaces.get", { id: spaceId })
      .then((sp) => live && setSpaceRemote(!!(sp?.folder?.ssh || sp?.folder?.environmentId)), () => {});
    return () => {
      live = false;
    };
  }, [client, spaceId]);
  useEffect(() => {
    setMelonMcp(false);
    if (!activeRun || creating) return;
    let live = true;
    void client.call("agents.getMelonMcp", { runId: activeRun }).then((r) => live && setMelonMcp(!!r?.enabled), () => {});
    return () => {
      live = false;
    };
  }, [client, activeRun, creating]);
  const [followUp, setFollowUp] = useState<"queue" | "steer">(() => (lsGet("melon.agent.followUp") === "queue" ? "queue" : "steer"));
  useEffect(() => lsSet("melon.agent.followUp", followUp), [followUp]);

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
  /** The same, once for a run of changes: an agent's tool calls come several a second. */
  const gitSoon = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshGitSoon = useCallback(() => {
    gitSoon.current ??= setTimeout(() => {
      gitSoon.current = null;
      refreshGit();
    }, 500);
  }, [refreshGit]);
  useEffect(
    () => () => {
      if (gitSoon.current) clearTimeout(gitSoon.current);
      gitSoon.current = null;
    },
    [refreshGit],
  );

  // The agents and their models. In a remote Space this asks the server, which may not be reachable yet (a tab
  // restored before the link is up, a tunnel reconnecting): retry with a growing pause, and again when the link comes
  // back, instead of leaving the model list empty for good.
  const [platformsError, setPlatformsError] = useState<string | null>(null);
  const platformsTry = useRef(0);
  const platformsRetry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadPlatforms = useCallback(() => {
    if (platformsRetry.current) clearTimeout(platformsRetry.current);
    platformsRetry.current = null;
    client
      .call("agents.platforms", spaceId ? { spaceId } : {})
      .then((p) => {
        if (!p.length) throw new Error("No agents were found.");
        platformsTry.current = 0;
        setPlatformsError(null);
        setPlatforms(p);
        const firstAvail = p.find((x) => x.available) ?? p[0];
        if (firstAvail) {
          setDraftPlatform((cur) => cur ?? firstAvail.id);
          const m = firstAvail.models.find((x) => x.available) ?? firstAvail.models[0];
          if (m) setDraftModel((cur) => cur || m.id);
        }
        setPlatformsLoaded(true);
      })
      .catch((e: unknown) => {
        const n = platformsTry.current++;
        // Refused for good (not just unreachable): no point retrying, say why right away.
        const refused = (e as { code?: string })?.code === "permission_denied" || /can't add Spaces|not allowed for this device/.test(String((e as Error)?.message));
        if (n < 6 && !refused) platformsRetry.current = setTimeout(loadPlatforms, Math.min(1000 * 2 ** n, 15_000));
        else {
          setPlatformsError(e instanceof Error ? e.message : String(e));
          setPlatformsLoaded(true);
        }
      });
  }, [client, spaceId]);
  useEffect(() => () => {
    if (platformsRetry.current) clearTimeout(platformsRetry.current);
  }, []);
  useEffect(() => {
    platformsTry.current = 0;
    loadPlatforms();
    refreshRuns();
    refreshGit();
  }, [loadPlatforms, refreshRuns, refreshGit]);

  // Dynamic model detection: once a platform is authenticated, ask the Core for the models the user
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

  // The remote Space came (back) online: fetch what it failed to answer while it was away.
  useCoreEvent("remote.status", (p) => {
    if (!spaceId || !p?.spaces?.some((x) => x.spaceId === spaceId && x.state === "connected")) return;
    if (!platforms.some((x) => x.models.length)) {
      platformsTry.current = 0;
      loadPlatforms();
    }
  });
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
    if (coreSpeaksV2() === true) {
      // The thread subscription shows it; the legacy log is never loaded, so nothing is kept for it.
    } else if (headRef.current[p.runId] === undefined) {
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
      refreshGitSoon();
  });

  const loadingRef = useRef<Set<string>>(new Set());
  const loadHistory = useCallback(
    async (runId: AgentRunId, afterSeq = 0) => {
      // A v2 Core streams the thread itself (agents.subscribe): the legacy log isn't needed.
      // Not while that's still unknown either: on a long thread the legacy log is the whole history at once (tens of MB).
      if (loadingRef.current.has(runId) || coreSpeaksV2() !== false) return;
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
  // Back online (a reload that beat the Core, a server link that came back): the run list again.
  const wasOnline = useRef(connected);
  useEffect(() => {
    if (connected && !wasOnline.current) {
      refreshRuns();
      if (!platforms.some((x) => x.models.length)) {
        platformsTry.current = 0;
        loadPlatforms();
      }
    }
    wasOnline.current = connected;
  }, [connected, refreshRuns]);
  /** The link was up once: only then is a drop worth a banner (not while the first downlink opens). */
  const [hadLink, setHadLink] = useState(false);
  useEffect(() => {
    if (connected) setHadLink(true);
  }, [connected]);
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

  const listed = activeRun ? (runs.find((r) => r.id === activeRun) ?? null) : null;
  const events = (activeRun ? eventsByRun[activeRun] : undefined) ?? NO_EVENTS;
  // A v2 Core streams the thread (agents.subscribe); today's Core sends the legacy event log, folded to the same shape.
  const sub = useThreadSubscription(client, !creating && activeRun ? activeRun : null, connected);
  const v2 = sub.mode === "v2";
  // An older Core turned out not to stream threads: now load the legacy log (held back while that was unknown).
  useEffect(() => {
    if (sub.mode === "legacy" && activeRun && headRef.current[activeRun] === undefined) void loadHistory(activeRun);
  }, [sub.mode, activeRun, loadHistory]);
  // The open session as the header needs it: from the run list, else from the thread itself (a reload before the list
  // came back, an imported session, a thread the list doesn't carry), so the header never goes missing.
  const current = useMemo(
    () => listed ?? (v2 && activeRun && sub.state.thread?.provider ? threadAsRun(sub.state.thread, v2State(sub.state)) : null),
    [listed, v2, activeRun, sub.state],
  );
  const legacy = useMemo(() => (v2 ? null : legacyThread(events, current, resolved)), [v2, events, current, resolved]);
  // A message sent while the session is idle shows at once (T3 optimisticUserMessages): a stand-in "starting" turn until
  // the Core's turn with that id arrives, removed if the send fails.
  const [optimistic, setOptimistic] = useState<{ key: string; text: string; at: number; turnId?: string; threadId: string }[]>([]);
  useEffect(() => {
    setOptimistic((o) => {
      const keep = o.filter((x) => x.threadId === activeRun && !(x.turnId && sub.state.turns[x.turnId]));
      return keep.length === o.length ? o : keep;
    });
  }, [sub.state.turns, activeRun]);
  const thread = useMemo(() => {
    const base = v2 ? sub.state : legacy!.state;
    // A stand-in goes as soon as its real turn is here: by id once the send answered, else by its text (the turn's
    // events can arrive before the reply, and the stand-in then sat above it as the "live" turn, leaving the real one
    // folded and the pane on a bare "Working…").
    const real = Object.values(base.turns);
    const mine = optimistic.filter(
      (x) =>
        x.threadId === activeRun &&
        !(x.turnId && base.turns[x.turnId]) &&
        !real.some((t) => t.text === x.text && (t.requestedAt ?? 0) >= x.at - 10_000),
    );
    if (!mine.length) return base;
    let top = 0;
    for (const t of Object.values(base.turns)) top = Math.max(top, t.ordinal);
    const turns = { ...base.turns };
    mine.forEach((x, i) => {
      turns[`opt:${x.key}`] = {
        turnId: `opt:${x.key}`,
        threadId: x.threadId as AgentRunId,
        ordinal: top + 1 + i,
        origin: "user",
        status: "starting",
        requestedAt: x.at,
        text: x.text,
        mode: "auto",
        providerTurnIds: [],
        steers: [],
      } as never;
    });
    return { ...base, turns };
  }, [v2, sub.state, legacy, optimistic, activeRun]);
  const usage: Usage | undefined = v2 ? v2Usage(sub.state.thread) : legacy?.usage;
  // Settled turns keep their rows between live frames; a new session starts a new cache.
  const timelineCache = useMemo(() => newTimelineCache(), [activeRun, v2]);
  const rows = useMemo(
    () => buildTimeline(thread, { cwd: current?.cwd ?? thread.thread?.cwd, cache: timelineCache }),
    [thread, current?.cwd, timelineCache],
  );
  // The rows that read the thread (a subagent's steps, a tool's live time) subscribe to it; the timeline's context
  // stays the same between frames so the other rows don't render again.
  const [threadStore] = useState(() => createThreadStore(thread));
  useLayoutEffect(() => threadStore.set(thread), [thread, threadStore]);
  const { queue: queuedTurns } = useMemo(() => orderedTurns(thread), [thread]);
  const availability = thread.thread?.availability;
  const external = availability?.availability === "open_external" || availability?.availability === "running_external";
  // Open in another app: its file is tailed so what happens there shows here; sending still works (T3).
  useEffect(() => {
    if (!v2 || !external || !activeRun) return;
    const threadId = activeRun;
    void v2command(client, "agents.follow", { threadId }).catch(() => {});
    return () => void v2command(client, "agents.unfollow", { threadId }).catch(() => {});
  }, [v2, external, activeRun, client]);
  /** After "Continue in terminal": how to carry the session on in its CLI. */
  const [resumeCommand, setResumeCommand] = useState<{ command: string; cwd: string } | null>(null);
  useEffect(() => setResumeCommand(null), [activeRun]);
  const v2Active = v2 && !!Object.values(thread.turns).find((t) => t.status === "running" || t.status === "starting" || t.status === "interrupting");
  const state: AgentState = v2 ? v2State(thread) : (current?.state ?? "done");
  const busy = v2 ? v2Active : state === "thinking" || state === "running";
  // A turn that stopped on the sign-in can be sent again, from its card, once signed in.
  const retry = useMemo(() => {
    const at = rows.findLastIndex((r) => r.kind === "notice" && r.item.payload.failure?.action === "signin");
    const asked = rows.slice(0, at).findLast((r) => r.kind === "user");
    if (at < 0 || !asked || rows.slice(at).some((r) => r.kind === "user") || busy || !activeRun) return undefined;
    return {
      key: rows[at]!.key,
      run: () => {
        follow();
        void (v2
          ? v2command(client, "agents.dispatch", { threadId: activeRun, text: (asked as { text: string }).text, mode: "auto" })
          : client.call("agents.sendMessage", { runId: activeRun, text: (asked as { text: string }).text })
        ).catch((e: unknown) => setAttachError(e instanceof Error ? e.message : String(e)));
      },
    };
  }, [rows, busy, activeRun, v2, client]);
  // The turns that changed files, oldest first: the per-turn Changes panel steps through these.
  const turnDiffs = useMemo<TurnDiff[]>(
    () =>
      rows.flatMap((r) =>
        r.kind === "files"
          ? [{ turnId: r.turn.turnId, number: r.turn.ordinal, prompt: r.turn.text, files: r.files, diff: r.diff, at: r.turn.completedAt ?? undefined }]
          : [],
      ),
    [rows],
  );
  const sessionFiles = useMemo(() => {
    const m = new Map<string, FileChange>();
    for (const r of rows) if (r.kind === "files") for (const f of r.files) m.set(f.path, { path: f.path, add: f.add ?? 0, del: f.del ?? 0, created: f.kind === "create" });
    return [...m.values()];
  }, [rows]);
  // ArrowUp walks back through this session's prompts.
  useEffect(() => {
    promptHistory.set(rows.filter((r) => r.kind === "user").map((r) => (r as { text: string }).text).reverse());
  }, [rows, promptHistory]);


  // The tab title is the session's; Melon draws the working / needs-you / has-updates badge on the tab icon itself.
  useEffect(() => {
    if (creating || !current) {
      document.title = tr("Agent");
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

  /** Start (or join) an attachment's upload into the Space; resolves to where it landed. */
  const ensureUpload = (a: Attachment): Promise<string> => {
    if (a.path) return Promise.resolve(a.path);
    const id = a.id!;
    const known = uploading.current.get(id);
    if (known) return known;
    if (!spaceId) return Promise.reject(new Error("No Space to upload into."));
    const path = attachmentPath(a.name);
    const call = (m: string, p: Record<string, unknown>): Promise<unknown> => (client.call as unknown as (m: string, p: unknown) => Promise<unknown>).call(client, m, p);
    const job = uploadAttachment(call, spaceId, path, a.dataUrl, (sent, total) =>
      setUploads((u) => ({ ...u, [id]: { status: sent >= total ? "done" : "uploading", sent, total } })),
    ).then(
      () => {
        setAttachments((list) => list.map((x) => (x.id === id ? { ...x, path } : x)));
        return path;
      },
      (e: unknown) => {
        uploading.current.delete(id);
        const error = e instanceof Error ? e.message : String(e);
        setUploads((u) => ({ ...u, [id]: { status: "failed", sent: 0, total: u[id]?.total ?? 0, error } }));
        throw new Error(`Couldn't upload ${a.name}: ${error}`);
      },
    );
    uploading.current.set(id, job);
    return job;
  };
  // Upload what's attached right away, so sending only waits for what's still on its way.
  useEffect(() => {
    for (const a of attachments) {
      if (!a.id || a.path || uploading.current.has(a.id) || uploads[a.id]?.status === "failed") continue;
      void ensureUpload(a).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachments, spaceId]);
  const retryUpload = (a: Attachment) => {
    setUploads((u) => {
      const { [a.id!]: _, ...rest } = u;
      return rest;
    });
    void ensureUpload(a).catch(() => {});
  };

  // The attachments' paths in the Space, after their uploads, as [text + path references]: every harness can Read a
  // path (local and remote, no per-adapter content model). An upload that fails stops the send, so nothing is dropped.
  const withAttachments = async (text: string): Promise<string> => {
    if (!attachments.length || !spaceId) return text;
    const list = attachments;
    const paths = await Promise.all(list.map((a) => ensureUpload(a)));
    setAttachments([]);
    setUploads({});
    // Images travel as `[Attached image: path]` lines, a big paste as `[Attached file: path]`.
    // (A terminal's output is a file named after the terminal, so the message reads the same everywhere.)
    const line = (p: string): string => (/\.txt$/i.test(p) ? `[Attached file: ${p}]` : `[Attached image: ${p}]`);
    return `${text}\n\n${paths.map(line).join("\n")}`;
  };

  // The folder a new session runs in: "." is the Space's own; another is an absolute path picked on the start screen.
  const [draftCwd, setDraftCwd] = useState(".");
  useEffect(() => setDraftCwd("."), [spaceId]);
  const startSession = async (firstPrompt: string) => {
    if (!spaceId || !draftPlatform || !draftModel || (!firstPrompt.trim() && !attachments.length)) return;
    let run: AgentRun;
    try {
      const prompt = await withAttachments(firstPrompt || tr("(see attached image)"));
      run = await client.call("agents.start", {
        spaceId,
        model: draftModel,
        request: { cwd: draftCwd, prompt, extra: { permissionMode: shownPerm, effort, thinking } },
      });
    } catch (e) {
      // Keep the draft so nothing typed is lost; say why the session didn't start.
      setAttachError(tr("Couldn't start the session: {value}", { value: e instanceof Error ? e.message : String(e) }));
      return;
    }
    setDraftCwd(".");
    promptHistory.push(firstPrompt);
    clearDraft(draftKey(null, spaceId));
    follow();
    setActiveRun(run.id);
    setCreating(false);
    setComposer("");
    composerRef.current?.clear();
    refreshRuns();
    // The composer moves from the welcome screen into the conversation (a new element): keep typing in it.
    setTimeout(() => composerRef.current?.focus(), 0);
  };

  /**
   * Send what's in the composer. While a turn runs, `kind` picks queue or steer through the follow-up setting (Enter =
   * the setting, ⌘Enter = the other). A session held by another app queues the message for when it's free (§8).
   */
  const send = (kind: "primary" | "alternate" = "primary") => {
    if (editingRef.current) return finishEdit(true);
    const text = (composerRef.current?.getMarkdown() ?? composer).trim();
    if (!text && !attachments.length) return;
    if (promptTooLong(text)) {
      setAttachError(tr("That's {value} characters; the limit is {value2}. Attach it as a file instead.", { value: text.length.toLocaleString(locale()), value2: PROMPT_MAX_CHARS.toLocaleString(locale()) }));
      return;
    }
    if (creating || !activeRun) {
      void startSession(text);
      return;
    }
    const busyMode: "queue" | "steer" = kind === "primary" ? followUp : followUp === "queue" ? "steer" : "queue";
    promptHistory.push(text);
    follow();
    setComposer("");
    composerRef.current?.clear();
    clearDraft(draftKey(activeRun, spaceId));
    // The Core clears the shared draft when the message is dispatched; nothing more to save for it.
    draftSync.current?.sent();
    if (text === "/compact" && !attachments.length && !busy) {
      void client.call("agents.compact", { runId: activeRun }).catch((e: unknown) => setAttachError(e instanceof Error ? e.message : String(e)));
      return;
    }
    const run = activeRun;
    // Idle session: the message shows right away. (A queued or steered one shows in the queue strip or as a steer.)
    const optKey = v2 && !busy ? Math.random().toString(36).slice(2) : null;
    if (optKey) setOptimistic((o) => [...o, { key: optKey, text, at: Date.now(), threadId: run }]);
    const dropOptimistic = (): void => {
      if (optKey) setOptimistic((o) => o.filter((x) => x.key !== optKey));
    };
    void withAttachments(text)
      .then(async (msg) => {
        if (!v2) return client.call("agents.sendMessage", { runId: run, text: msg, mode: busyMode });
        const mode: DispatchMode = busy ? busyMode : "auto";
        const r = await v2command<{ turnId?: string; outcome?: string }>(client, "agents.dispatch", { threadId: run, text: msg, mode });
        // Hand the stand-in over to the real turn (it disappears once that turn is in the view); an outcome that made
        // no turn of its own (queued behind another, a duplicate) drops it.
        if (optKey) {
          if (r?.turnId && r.outcome === "started") setOptimistic((o) => o.map((x) => (x.key === optKey ? { ...x, turnId: r.turnId } : x)));
          else dropOptimistic();
        }
        return r;
      })
      .catch((e: unknown) => {
        dropOptimistic();
        // Nothing typed is lost: a refused message goes back into the composer, with the reason.
        composerRef.current?.setMarkdown(text);
        setComposer(text);
        setAttachError(`Couldn't send: ${e instanceof Error ? e.message : String(e)}`);
      });
  };

  // Claude Code runs its own slash commands; Codex's app-server doesn't, so only /compact (an RPC there) is offered.
  const activePlatformId = current?.adapter ?? draftPlatform;
  // The open session's own mode; for a new one the saved choice, or Auto where this provider doesn't have it.
  const runPerm = !creating && current ? (current.permissionMode ?? "auto") : permMode;
  const shownPerm = !creating && current ? runPerm : permModesFor(activePlatformId).some((m) => m.id === runPerm) ? runPerm : "auto";
  // The "/" menu: Melon's list, plus the commands the provider reported (Claude's system/init, a v2 thread's list).
  const slashCommands = useMemo<SlashCommand[]>(() => {
    const base = activePlatformId === "claude" ? SLASH_COMMANDS : SLASH_COMMANDS.filter((x) => x.cmd === "/compact");
    const seen = new Set(base.map((x) => x.cmd));
    const extra: SlashCommand[] = [];
    const reported = [...(thread.thread?.slashCommands ?? []), ...(platforms.find((x) => x.id === activePlatformId)?.health?.slashCommands ?? [])];
    for (const c of reported) {
      const cmd = c.name.startsWith("/") ? c.name : `/${c.name}`;
      if (!seen.has(cmd)) {
        seen.add(cmd);
        extra.push({ cmd, desc: c.description });
      }
    }
    return [...base, ...extra];
  }, [activePlatformId, thread.thread?.slashCommands, platforms]);
  // "@" mentions a project file.
  const searchFiles = useCallback(
    (query: string) => (spaceId ? client.call("search.files", { spaceId, query, limit: 8 }) : Promise.resolve([] as string[])),
    [client, spaceId],
  );
  /** A paste too big for the composer becomes a text attachment (T3 textPaste, 32 KiB). */
  const attachText = (text: string) => {
    if (attachments.length >= ATTACH_MAX_COUNT) return setAttachError(tr("Up to {ATTACH_MAX_COUNT} attachments per message.", { ATTACH_MAX_COUNT }));
    const bytes = new TextEncoder().encode(text);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    setAttachments((a) => [...a, { id: newAttachmentId(), name: "pasted-text.txt", dataUrl: `data:text/plain;base64,${btoa(bin)}`, size: bytes.length }]);
  };

  const attachImages = async (files: FileList | File[]) => {
    const add: Attachment[] = [];
    const errors: string[] = [];
    for (const f of Array.from(files)) {
      if (attachments.length + add.length >= ATTACH_MAX_COUNT) {
        errors.push(tr("Up to {ATTACH_MAX_COUNT} images per message.", { ATTACH_MAX_COUNT }));
        break;
      }
      const r = await prepareAttachment(f);
      if ("error" in r) errors.push(r.error);
      else add.push({ ...r, id: newAttachmentId() });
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
    if (!activeRun) return;
    if (v2) void v2command(client, "agents.interrupt", { threadId: activeRun, runId: activeRun }).catch(() => {});
    else void client.call("agents.interrupt", { runId: activeRun }).catch(() => {});
  };
  // Open a file referenced in agent output in Little Melon (the editor, as a peek); a relative path is relative to the
  // conversation's folder (the agent's cwd), not the Space's.
  const linkCwd = thread.thread?.cwd ?? current?.cwd;
  const openFile = useCallback(
    (path: string, line?: number) => {
      const params: Record<string, string> = { path: resolveAgainst(path, linkCwd) };
      if (spaceId) params.spaceId = spaceId;
      if (line) params.line = String(line);
      // In Little Melon (the shell's peek window), which keeps Open as Tab.
      params.peek = "1";
      window.open(toolURL("editor", params), "_blank");
    },
    [spaceId, linkCwd],
  );

  const respond = (id: string, allow: boolean, remember = false, answers?: Record<string, string[]>, reason?: string) => {
    if (!activeRun) return;
    const decision = allow ? { decision: "allow" as const, ...(remember ? { remember: true } : {}), ...(answers ? { answers } : {}) } : { decision: "deny" as const, ...(reason ? { reason } : {}) };
    // The first answer wins (§12.6): a later one from another client gets `conflict`, and the panel closes anyway.
    if (v2) void v2command(client, "agents.respond", { threadId: activeRun, requestId: id, decision }).catch(() => {});
    else void client.call("agents.permission", { runId: activeRun, requestId: id, decision }).catch(() => {});
    // Approving a plan leaves plan mode: mirror the mode the adapter switched to.
    if (allow && answers?.["mode"]?.[0]) setPermMode(answers["mode"][0]);
    setResolved((s) => new Set(s).add(id));
  };

  const [revertedFrom, setRevertedFrom] = useState<number | null>(null);
  const revertedFromRef = useRef(revertedFrom);
  revertedFromRef.current = revertedFrom;
  // ── v2 live controls (§12) and handoff (§8) ──
  const queueAction = (action: string, turnId?: string, extra: Record<string, unknown> = {}) => {
    if (!activeRun) return;
    void v2command(client, "agents.queue", { threadId: activeRun, action, ...(turnId ? { turnId } : {}), ...extra }).catch((e: unknown) => setAttachError(e instanceof Error ? e.message : String(e)));
  };
  const stopTask = (itemId: string) => {
    if (activeRun) void v2command(client, "agents.stopTask", { threadId: activeRun, itemId }).catch(() => {});
  };
  const handoff = (method: string, params: Record<string, unknown> = {}) =>
    activeRun
      ? v2command<{ threadId?: string }>(client, method, { threadId: activeRun, ...params }).catch((e: unknown) => {
          setAttachError(e instanceof Error ? e.message : String(e));
          return null;
        })
      : Promise.resolve(null);
  // Only Claude and Codex fork natively; the others are offered nothing.
  const canFork = v2 && (current?.adapter === "claude" || current?.adapter === "codex");
  const forking = useRef(false);
  const forkNow = (atItemId?: string) => {
    if (forking.current) return;
    forking.current = true;
    void handoff("agents.fork", atItemId ? { atItemId } : {})
      .then((r) => {
        if (!r?.threadId) return;
        refreshRuns();
        setActiveRun(r.threadId as AgentRunId);
        setTimeout(() => composerRef.current?.focus(), 0);
      })
      .finally(() => {
        forking.current = false;
      });
  };
  /** Carry the session on in Melon's terminal: `cd` to where it ran, then the CLI's resume command. */
  const openInTerminal = (command: string) => {
    const dir = resumeCommand?.cwd ?? current?.cwd ?? thread.thread?.cwd;
    const quoted = dir ? `'${dir.replace(/'/g, `'\\''`)}'` : null;
    void openTerminalRunning(client, quoted ? `cd ${quoted} && ${command}` : command, spaceId);
  };
  const subagents = useMemo(() => liveSubagents(thread), [thread]);
  const threadCwd = thread.thread?.cwd;
  const nowLine = useMemo(() => threadNowLine(thread), [thread]);
  const latest = useRef({ respond, revertTurn: (i: number, tree?: string) => revertTurn(i, tree), stopTask, forkNow });
  latest.current = { respond, revertTurn: (i: number, tree?: string) => revertTurn(i, tree), stopTask, forkNow };
  const timelineCtx = useMemo(
    () => ({
      cwd: current?.cwd ?? threadCwd,
      onOpen: openFile,
      onRespond: ((...a: Parameters<typeof respond>) => latest.current.respond(...a)) as typeof respond,
      onReview: (p: string | null) => {
        setChangesTurn(null);
        setChangesFocus(p);
        setChangesOpen(true);
      },
      onReviewTurn: (turnId: string, p: string | null) => {
        setChangesTurn(turnId);
        setChangesFocus(p);
        setChangesOpen(true);
      },
      onRevert: (i: number, tree?: string) => latest.current.revertTurn(i, tree),
      onFork: canFork ? (itemId: string) => latest.current.forkNow(itemId) : undefined,
      canRevert: (i: number) => !busy && (revertedFromRef.current == null || i < revertedFromRef.current),
      reverted: (i: number) => revertedFromRef.current != null && i >= revertedFromRef.current,
      subscribeOutput: v2 ? sub.subscribeOutput : undefined,
      stopTask: v2 ? (id: string) => latest.current.stopTask(id) : undefined,
      store: threadStore,
    }),
    // The callbacks go through `latest`; what changes what rows show is listed. The thread itself isn't: rows that
    // read it subscribe to `threadStore`.
    [current?.cwd, threadCwd, busy, v2, canFork, sub.subscribeOutput, openFile, activeRun, revertedFrom, threadStore],
  );

  const [moreModels, setMoreModels] = useState(false);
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
  const [runEffort, setRunEffort] = useState<Record<string, Effort>>({});
  const changeModel = (model: string) => {
    if (creating) pickedNew.current = true;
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
    if (creating) pickedNew.current = true;
    if (activeRun && !creating) {
      const run = activeRun;
      setRunEffort((m) => ({ ...m, [run]: e }));
      void client.call("agents.setEffort", { runId: run, effort: e }).catch(() =>
        setRunEffort((m) => {
          const n = { ...m };
          delete n[run];
          return n;
        }),
      );
    }
  };
  const changePerm = (mode: string) => {
    setPermMode(mode);
    if (activeRun && !creating) void client.call("agents.setPermission", { runId: activeRun, mode }).catch(() => {});
  };
  const newSession = () => {
    pickedNew.current = false;
    setCreating(true);
    setActiveRun(null);
    setChangesOpen(false);
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  // Drafts persist per session (and for the new-session composer), so a reload or a handoff keeps what was typed.
  // Every change is kept locally at once (a tab switch, a reload or a discarded tab never loses it); a thread's draft is
  // also shared through the Core (agents.setDraft), so other devices see it, without ever replacing what's being typed.
  const dKey = draftKey(creating ? null : activeRun, spaceId);
  const dKeyRef = useRef(dKey);
  dKeyRef.current = dKey;
  const initialDraft = useMemo(() => loadDraft(dKey), [dKey]);
  useEffect(() => {
    composerRef.current?.setMarkdown(initialDraft);
    setComposer(initialDraft);
  }, [initialDraft]);
  const onComposerChange = useCallback((md: string) => {
    setComposer(md);
    // A queued message being edited isn't the draft: the draft waits aside until the edit ends.
    if (editingRef.current) return;
    saveDraft(dKeyRef.current, md);
    draftSync.current?.edit(md);
  }, []);

  // ── editing a queued message in the composer (T3 QueuedRunsControl: the whole composer, not a one-line field) ──
  const [editingQueued, setEditingQueued] = useState<{ turnId: string; original: string; draft: string } | null>(null);
  const editingRef = useRef(editingQueued);
  editingRef.current = editingQueued;
  const startEdit = (turnId: string) => {
    const q = queuedTurns.find((t) => t.turnId === turnId);
    if (!q) return;
    const cur = editingRef.current;
    const draft = cur ? cur.draft : (composerRef.current?.getMarkdown() ?? composer);
    const next = { turnId, original: q.text ?? "", draft };
    editingRef.current = next;
    setEditingQueued(next);
    composerRef.current?.setMarkdown(next.original);
    setComposer(next.original);
    requestAnimationFrame(() => composerRef.current?.focus());
  };
  /** End the edit: save it (when it changed) or drop it, and put the draft back. */
  const finishEdit = (save: boolean) => {
    const e = editingRef.current;
    if (!e) return;
    const text = (composerRef.current?.getMarkdown() ?? composer).trim();
    if (save && text && text !== e.original.trim()) queueAction("edit", e.turnId, { text });
    editingRef.current = null;
    setEditingQueued(null);
    composerRef.current?.setMarkdown(e.draft);
    setComposer(e.draft);
  };
  // The message left the queue while it was being edited (it started, or was sent from another device): what was typed
  // stays in the composer to send as a new message, after the draft that was put aside.
  useEffect(() => {
    const e = editingRef.current;
    if (!e || queuedTurns.some((t) => t.turnId === e.turnId)) return;
    const typed = (composerRef.current?.getMarkdown() ?? "").trim();
    const merged = [e.draft.trim(), typed !== e.original.trim() ? typed : ""].filter(Boolean).join("\n\n");
    editingRef.current = null;
    setEditingQueued(null);
    composerRef.current?.setMarkdown(merged);
    onComposerChange(merged);
    if (typed !== e.original.trim()) setAttachError(tr("That message already went out, so the edit wasn't saved. It's in the composer to send as a new message."));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedTurns]);
  useEffect(() => {
    editingRef.current = null;
    setEditingQueued(null);
  }, [activeRun]);
  // Attachments stay with their draft too.
  const attKey = useRef(dKey);
  useEffect(() => {
    attKey.current = dKey;
    setAttachments(loadDraftAttachments(dKey).map((a) => ({ ...a, id: (a as Attachment).id ?? newAttachmentId() })));
  }, [dKey]);
  useEffect(() => saveDraftAttachments(attKey.current, attachments), [attachments]);

  const deviceId = useMemo(draftDeviceId, []);
  const draftSync = useRef<DraftSync | null>(null);
  const composerFocused = useRef(false);
  const sharedDraft = sub.state.draft;
  const sharesDrafts = v2 && sharedDraft !== undefined && sub.state.thread?.threadId === activeRun;
  useEffect(() => {
    if (creating || !activeRun || !sharesDrafts) return;
    const key = draftKey(activeRun, spaceId);
    const threadId = activeRun;
    const sync: DraftSync = new DraftSync({
      save: (text, baseRev) => client.call("agents.setDraft", { threadId, text, baseRev, deviceId }),
      apply: (text) => {
        saveDraft(key, text);
        // Editing a queued message: the draft shows again when the edit ends.
        const e = editingRef.current;
        if (e) {
          editingRef.current = { ...e, draft: text };
          setEditingQueued(editingRef.current);
          return;
        }
        composerRef.current?.setMarkdown(text);
        setComposer(text);
      },
      onSynced: ({ text, rev }) => saveDraft(key, sync.local, undefined, undefined, { rev, synced: text }),
    });
    const shown = sync.init(loadDraftState(key), sub.state.draft ?? null);
    if (shown !== (composerRef.current?.getMarkdown() ?? "")) {
      composerRef.current?.setMarkdown(shown);
      setComposer(shown);
    }
    saveDraft(key, shown, undefined, undefined, { rev: sync.rev, synced: sync.synced });
    sync.setFocused(composerFocused.current);
    draftSync.current = sync;
    return () => {
      sync.flush();
      sync.dispose();
      if (draftSync.current === sync) draftSync.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRun, creating, sharesDrafts, client, deviceId, spaceId]);
  useEffect(() => {
    if (sharedDraft !== undefined) draftSync.current?.remote(sharedDraft);
  }, [sharedDraft]);
  // Leaving the tab (or the app) saves what's pending now.
  useEffect(() => {
    const away = (): void => {
      if (document.visibilityState === "hidden") draftSync.current?.flush();
    };
    const hide = (): void => draftSync.current?.flush();
    document.addEventListener("visibilitychange", away);
    window.addEventListener("pagehide", hide);
    return () => {
      document.removeEventListener("visibilitychange", away);
      window.removeEventListener("pagehide", hide);
    };
  }, []);

  // New threads start with the last model and effort used with their provider (the Core remembers them per provider).
  const [defaults, setDefaults] = useState<AgentDefaults>({});
  useEffect(() => {
    (client.call as unknown as (m: string, p: unknown) => Promise<AgentDefaults | null>)("agents.defaults", {})
      .then((d) => d && typeof d === "object" && setDefaults(d))
      .catch(() => {});
    return client.on("agent.defaults", (p) => {
      if (p?.defaults) setDefaults(p.defaults);
    });
  }, [client]);
  /** The user picked a model or effort in this new-session flow: defaults no longer move it. */
  const pickedNew = useRef(false);
  const applyDefaults = useCallback(
    (platformId: string | null) => {
      const pl = platforms.find((x) => x.id === platformId);
      if (!pl) return false;
      const d = defaults[pl.id];
      const m = d?.model ? pl.models.find((x) => x.id === d.model) : undefined;
      if (!m) return false;
      setDraftModel(m.id);
      if (d?.effort && isEffort(d.effort)) setEffort(d.effort);
      return true;
    },
    [platforms, defaults],
  );
  useEffect(() => {
    if (creating && !pickedNew.current) applyDefaults(draftPlatform);
  }, [creating, draftPlatform, applyDefaults]);

  // Focus the composer on mount and whenever this tab becomes visible, so you can type immediately.
  useEffect(() => {
    const focus = () => {
      if (document.visibilityState !== "visible") return;
      requestAnimationFrame(() => {
        // Another field has the keyboard (find in the conversation, a queue edit): leave it there.
        const a = document.activeElement;
        if (a && a !== document.body && (a.tagName === "INPUT" || a.tagName === "TEXTAREA")) return;
        composerRef.current?.focus();
      });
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
        // A relative image (`![](docs/shot.png)`) is relative to where the agent works, as its links are: the Space's
        // folder only when the agent runs there (not in a worktree or a subfolder).
        const full = resolveAgainst(path, linkCwd);
        const rel = current?.cwd && linkCwd === current.cwd ? relativeTo(full, current.cwd) : full;
        let hit = imageCache.current.get(rel);
        if (!hit) {
          const ext = (/\.([a-z0-9]+)$/i.exec(rel)?.[1] ?? "png").toLowerCase();
          const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}`;
          // Inside the Space first; an image elsewhere (a screenshot in /tmp) through the run, image types only.
          const once = (): Promise<string | null> =>
            client
              .call("fs.readBase64", { spaceId, path: rel })
              .then((r) => `data:${mime};base64,${r.dataBase64}`)
              .catch(() =>
                activeRun
                  ? client
                      .call("agents.readImage", { runId: activeRun, path: full })
                      .then((r) => r.dataUrl)
                      .catch(() => null)
                  : null,
              );
          // A remote Space's link can be down for a moment (a reconnect): try again before giving up, and never keep a
          // failure (it left the image a file chip until the pane was reloaded).
          const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
          hit = (async () => {
            for (const wait of [0, 1500, 4000, 9000]) {
              if (wait) await pause(wait);
              const url = await once();
              if (url) return url;
            }
            imageCache.current.delete(rel);
            return null;
          })();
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
    [client, spaceId, current?.cwd, linkCwd, activeRun],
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

  const activePlatform = platforms.find((p) => p.id === (current?.adapter ?? draftPlatform));
  const models = activePlatform?.models ?? [];
  // An open session shows its own model and effort (the thread's config, live from the Core), never the new-session ones.
  const threadModel = v2 && sub.state.thread?.threadId === activeRun ? sub.state.thread?.model : undefined;
  const threadEffort = v2 && sub.state.thread?.threadId === activeRun ? sub.state.thread?.effort : undefined;
  const curModelId = creating ? draftModel : ((activeRun ? runModel[activeRun] : undefined) ?? threadModel ?? current?.model ?? draftModel);
  const modelShort = (models.find((m) => m.id === curModelId)?.label ?? prettyModelId(curModelId)).replace(/^Claude\s+/, "").replace(/\s*\(recommended\)$/i, "");
  const curModel = models.find((m) => m.id === curModelId);
  // Still finding out which providers and models there are: show a loader instead of an empty or changing list.
  const modelsLoading = !platformsLoaded || (!!activePlatform && detecting.has(activePlatform.id));
  const noModelsYet = modelsLoading && !curModel;
  const caps = modelCaps(curModel?.harness ?? activePlatform?.id, curModel);
  const openEffort = (activeRun ? runEffort[activeRun] : undefined) ?? threadEffort ?? current?.effort;
  const ownEffort = !creating && openEffort && isEffort(openEffort) ? openEffort : effort;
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
  // Above the composer, most important first (T3 ComposerBannerStack): who holds the session, retries, limits, the link.
  const banners: Banner[] = creating
    ? []
    : [
        ownershipBanner(
          availability,
          v2
            ? {
                ...(canFork ? { forkNow: () => forkNow() } : {}),
                takeBack: () => void handoff("agents.takeOver", { arm: true }),
                openInTerminal,
              }
            : {},
          { resumeCommand },
        ),
        retryBanner(thread.live),
        usageLimitBanner(plan),
        hadLink && !connected ? { key: "link", tone: "info" as const, busy: true, title: tr("Reconnecting to Melon…"), detail: tr("The agent keeps working; this view catches up when the link is back.") } : null,
        // The copy kept from last time is showing and the Core can't be reached to bring it up to date.
        v2 && sub.cached && sub.status === "error" && connected
          ? { key: "cached", tone: "info" as const, busy: true, title: tr("Showing this conversation as you last saw it"), detail: tr("It isn't up to date yet: {value}. Melon keeps trying.", { value: sub.error ?? tr("the session couldn't be reached") }) }
          : null,
      ].filter((b): b is Banner => b != null);
  // Pick up what other sessions reported: when a turn here ends and when this tab comes to the front (at most every 30s).
  // Only the plan windows are merged in, so detected model lists stay as they are.
  const planFetchedAt = useRef(0);
  // `live` asks the providers themselves (the usage popover's refresh button), not only what sessions last reported.
  const refreshPlan = useCallback((force = false, live = false): Promise<void> => {
    if (!force && Date.now() - planFetchedAt.current < 30_000) return Promise.resolve();
    planFetchedAt.current = Date.now();
    return client
      .call("agents.platforms", { ...(spaceId ? { spaceId } : {}), ...(live ? { refreshUsage: true } : {}) })
      .then((fresh) => setPlatforms((prev) => prev.map((x) => ({ ...x, planLimits: fresh.find((f) => f.id === x.id)?.planLimits }))))
      .catch(() => {});
  }, [client, spaceId]);
  const [planRefreshing, setPlanRefreshing] = useState(false);
  const planRefreshBusy = useRef(false);
  const refreshPlanNow = useCallback(() => {
    if (planRefreshBusy.current) return;
    planRefreshBusy.current = true;
    setPlanRefreshing(true);
    // Spin for at least a moment, so a fast answer still reads as "refreshed".
    void Promise.all([refreshPlan(true, true), new Promise((r) => setTimeout(r, 450))]).finally(() => {
      planRefreshBusy.current = false;
      setPlanRefreshing(false);
    });
  }, [refreshPlan]);
  useEffect(() => {
    if (state === "done") refreshPlan();
  }, [state, refreshPlan]);
  // A session that opens with no plan usage known (nothing has replied yet) asks the provider itself, once per session,
  // then once more shortly after (the Core's first probe runs in the background).
  const askedPlan = useRef<string | null>(null);
  useEffect(() => {
    const id = current?.adapter;
    if (!id || plan.length || platforms.length === 0 || askedPlan.current === id) return;
    askedPlan.current = id;
    void refreshPlan(true, true);
  }, [current?.adapter, plan.length, platforms.length, refreshPlan]);
  useEffect(() => {
    const onFront = () => {
      if (document.visibilityState === "visible") refreshPlan();
    };
    document.addEventListener("visibilitychange", onFront);
    return () => document.removeEventListener("visibilitychange", onFront);
  }, [refreshPlan]);
  // Below every hook: the Space's folder can be added or removed while this is open.
  if (!spaceId)
    return (
      <div className="ag">
        <div className="mln-empty">
          <div className="mln-empty__icon">
            <StepGlyph icon="agent" size={20} />
          </div>
          <div className="mln-empty__title">{tr("Agents need a project")}</div>
          <div className="mln-empty__hint">{tr("Open this from a Space that has a folder, so the agent knows where to work.")}</div>
        </div>
        <style>{CSS}</style>
      </div>
    );

  // Claude Code compacts with its own /compact; Codex with thread/compact/start. Others can't.
  const canCompact = current?.adapter === "claude" || current?.adapter === "codex";
  const compact = () => {
    if (activeRun) void client.call("agents.compact", { runId: activeRun }).catch((e: unknown) => setAttachError(e instanceof Error ? e.message : String(e)));
  };
  const turnSince = busy ? (current?.turnStartedAt ?? current?.startedAt ?? Object.values(thread.turns).find((t) => t.status === "running" || t.status === "starting")?.startedAt ?? undefined) : undefined;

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
        if (e.target === e.currentTarget) composerRef.current?.focus();
      }}
    >
      {attachments.length > 0 && (
        <div className="ag-attachments">
          {attachments.map((a, i) => {
            const up = a.id ? uploads[a.id] : undefined;
            const pct = up && up.total ? Math.round((100 * up.sent) / up.total) : 0;
            const failed = up?.status === "failed";
            return (
            <div
              key={a.id ?? i}
              className={`ag-attach ${a.dataUrl.startsWith("data:text/") ? "ag-attach--file" : ""} ${failed ? "is-failed" : ""}`}
              title={failed ? tr("{name}: couldn't upload ({value})", { name: a.name, value: up!.error ?? tr("error") }) : up?.status === "uploading" ? tr("{name}: uploading {pct}%", { name: a.name, pct }) : a.name}
            >
              {a.dataUrl.startsWith("data:text/") ? (
                <span className="ag-attach__file">
                  <LineIcon name="text" size={14} />
                  <span className="ag-attach__name">{a.name}</span>
                  {a.size != null && <span className="ag-attach__size">{tr("{value}B", { value: kfmt(a.size) })}</span>}
                </span>
              ) : (
                <img
                  src={a.dataUrl}
                  alt={a.name}
                  onClick={() => {
                    const imgs = attachments.filter((x) => !x.dataUrl.startsWith("data:text/"));
                    setLightbox({ srcs: imgs.map((x) => x.dataUrl), index: Math.max(0, imgs.indexOf(a)) });
                  }}
                />
              )}
              {up?.status === "uploading" && (
                <span className="ag-attach__progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={tr("Uploading {name}", { name: a.name })}>
                  <span style={{ width: `${Math.max(4, pct)}%` }} />
                </span>
              )}
              {failed && (
                <span className="ag-attach__failed" title={up!.error}>
                  <button className="ag-attach__retry" aria-label={tr("Retry uploading {name}", { name: a.name })} title={tr("Couldn't upload. Try again")} onClick={() => retryUpload(a)}>
                    <LineIcon name="restart" size={12} />
                  </button>
                </span>
              )}
              <button
                aria-label={tr("Remove {name}", { name: a.name })}
                onClick={() => setAttachments((arr) => arr.filter((_, j) => j !== i))}
              >
                <LineIcon name="close" size={8} />
              </button>
            </div>
            );
          })}
        </div>
      )}
      {attachError && (
        <div className="ag-attach-err" role="alert">
          {attachError}
        </div>
      )}
      <SubagentBar items={subagents} onStop={v2 ? stopTask : undefined} />
      {!creating && (
        <QueueStrip
          queue={queuedTurns}
          editingId={editingQueued?.turnId}
          busy={busy}
          holderLabel={availability?.holder?.label}
          paused={thread.thread?.queuePaused ? (thread.thread.queuePaused.reason === "usage_limit" ? tr("Paused until the usage limit resets") : tr("Paused after a restart")) : null}
          onResume={v2 ? () => queueAction("resume") : undefined}
          actions={
            v2
              ? {
                  cancel: (id) => queueAction("cancel", id),
                  steer: (id) => queueAction("promote_to_steer", id),
                  sendNow: (id) => queueAction("send_now", id),
                  edit: (id, text) => queueAction("edit", id, { text }),
                  editInComposer: startEdit,
                  move: (id, dir) => {
                    const i = queuedTurns.findIndex((q) => q.turnId === id);
                    const before = dir < 0 ? queuedTurns[i - 1]?.turnId : queuedTurns[i + 2]?.turnId;
                    queueAction("reorder", id, before ? { beforeTurnId: before } : { beforeTurnId: null });
                  },
                }
              : {
                  cancel: (id) => activeRun && void client.call("agents.queued", { runId: activeRun, id: id.replace(/^Q/, ""), action: "remove" }).catch(() => {}),
                  steer: (id) => activeRun && void client.call("agents.queued", { runId: activeRun, id: id.replace(/^Q/, ""), action: "steer" }).catch(() => {}),
                }
          }
        />
      )}
      {editingQueued && (
        <div className="ag-editing" role="status">
          <LineIcon name="edit" size={12} />
          <span className="ag-editing__text">{tr("Editing a queued message")}</span>
          <span className="ag-spacer" />
          <button className="ag-link" onClick={() => finishEdit(false)} title={tr("Keep it as it was (esc)")}>{tr("Cancel")}</button>
          <button className="ag-link" onClick={() => finishEdit(true)} title={tr("Save the edit (Return)")}>{tr("Save")}</button>
        </div>
      )}
      <Composer
        ref={composerRef}
        key={`${composerMode}:${creating ? "new" : "run"}`}
        mode={composerMode}
        initialMarkdown={composer || initialDraft}
        onChange={onComposerChange}
        onFocusChange={(f) => {
          composerFocused.current = f;
          draftSync.current?.setFocused(f);
        }}
        onSubmit={(kind) => {
          if (needsSetup) return;
          send(kind);
        }}
        onEscape={() => {
          if (editingRef.current) {
            finishEdit(false);
            return true;
          }
          if (busy) {
            stop();
            return true;
          }
          return false;
        }}
        history={promptHistory}
        onPasteFiles={(files) => void attachImages(files)}
        onLargePaste={attachText}
        slashCommands={slashCommands}
        searchFiles={searchFiles}
        placeholder={
          creating ? tr("Ask {value} to build, fix or explain something", { value: activePlatform?.label ?? tr("the agent") }) : busy ? followUp === "queue"
                  ? keys(tr("Queue a follow-up (⌘↩ to steer this turn instead)"))
                  : keys(tr("Steer this turn (⌘↩ to queue instead)")) : tr("Reply")
        }
      />
      <div className="ag-controls">
        <button
          className="ag-icon"
          title={tr("Attach images")}
          aria-label={tr("Attach images")}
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
            title={tr("Permissions: {label}. {desc}", { label: permInfo(activePlatformId, shownPerm).label, desc: permInfo(activePlatformId, shownPerm).desc })}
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
            <FitPop label={tr("Permissions")}>
              <div className="mln-pop__label">{tr("Permissions")}</div>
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
            <span className="ag-chip__strong">{noModelsYet ? tr("Loading models…") : modelShort}</span>
            <span className="ag-chip__dim">{shownEffort[0]!.toUpperCase() + shownEffort.slice(1)}</span>
            <LineIcon name="down" size={11} />
          </button>
          {menuOpen === "model" && (
            <FitPop className="ag-pop--wide" label={tr("Model")}>
              {platforms.length > 1 && (
                <div className="ag-tabs" role="tablist" aria-label={tr("Provider")}>
                  {platforms.map((p) => (
                    <button
                      key={p.id}
                      role="tab"
                      aria-selected={(creating ? draftPlatform : (current?.adapter ?? draftPlatform)) === p.id}
                      className={`ag-tab ${(creating ? draftPlatform : (current?.adapter ?? draftPlatform)) === p.id ? "is-on" : ""} ${p.available ? "" : "is-off"}`}
                      title={
                        p.available ? creating || current?.adapter === p.id ? p.label : tr("New session with {label}", { label: p.label }) : tr("{label} isn't installed yet: pick it to install and sign in", { label: p.label })
                      }
                      onClick={() => {
                        // A session keeps its provider: picking another one starts a new session with it.
                        if (!creating && current && current.adapter !== p.id) newSession();
                        setDraftPlatform(p.id);
                        pickedNew.current = false;
                        if (!applyDefaults(p.id)) {
                          const m = p.models.find((x) => x.available) ?? p.models[0];
                          if (m) setDraftModel(m.id);
                        }
                      }}
                    >
                      <PlatformLogo id={p.id} size={14} />
                      {p.label}
                    </button>
                  ))}
                </div>
              )}
              <div className="mln-pop__label ag-pop__labelrow">{tr("Model")}{modelsLoading && models.length > 0 && <Spinner size={10} />}
              </div>
              {modelsLoading && models.length === 0 && (
                <div className="ag-pop__loading" role="status">
                  <Spinner size={13} />
                  <span>{platformsLoaded ? activePlatform ? tr("Finding your {name} models…", { name: platformName(activePlatform.id) }) : tr("Finding your models…") : tr("Looking for agents…")}</span>
                </div>
              )}
              {!modelsLoading && models.length === 0 && (
                <button
                  className="mln-pop__item ag-pop__row"
                  onClick={() => {
                    platformsTry.current = 0;
                    setPlatformsError(null);
                    setPlatformsLoaded(false);
                    loadPlatforms();
                    detectFor(draftPlatform, true);
                  }}
                >
                  <span className="ag-pop__desc">
                    {platformsError ? tr("Couldn't load the models: {platformsError}", { platformsError }) : tr("No models found.")}{" "}{tr("Try again")}</span>
                </button>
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
                    <span className="ag-pop__desc">{tr("Not installed")}</span>
                  ) : (
                    curModelId === m.id && <LineIcon name="check" size={13} />
                  )}
                </button>
              ))}
              {models.some((m) => m.hidden && m.id !== curModelId) && (
                <button className="mln-pop__item ag-pop__row" onClick={() => setMoreModels((x) => !x)}>
                  <span className="ag-pop__desc">{moreModels ? tr("Fewer models") : tr("More models…")}</span>
                </button>
              )}
              <div className="mln-pop__label">{tr("Reasoning effort")}</div>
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
                  <span className="ag-pop__title">{tr("Extended thinking")}</span>
                  <span className={`ag-switch ${thinking ? "is-on" : ""}`} aria-hidden />
                </button>
              )}
            </FitPop>
          )}
        </div>
        <span className="ag-spacer" />
        {busy && !editingQueued && (composer.trim() || attachments.length) ? (
          <button
            className="ag-send ag-send--queue"
            title={keys(followUp === "queue" ? tr("Queue for after this turn (Return) · Steer now (⌘Return)") : tr("Steer this turn (Return) · Queue instead (⌘Return)"))}
            aria-label={followUp === "queue" ? tr("Queue message") : tr("Steer with message")}
            onClick={(e) => send(e.metaKey || e.ctrlKey ? "alternate" : "primary")}
          >
            <span dangerouslySetInnerHTML={{ __html: SEND_SVG }} />
          </button>
        ) : null}
        {editingQueued ? (
          <button className="ag-send" title={tr("Save the edit (Return)")} aria-label={tr("Save edited message")} onClick={() => finishEdit(true)} disabled={!composer.trim()}>
            <span dangerouslySetInnerHTML={{ __html: SEND_SVG }} />
          </button>
        ) : busy ? (
          <button className="ag-send is-stop" title={tr("Stop (Esc)")} aria-label={tr("Stop")} onClick={stop}>
            <span dangerouslySetInnerHTML={{ __html: STOP_SVG }} />
          </button>
        ) : (
          <button
            className="ag-send"
            title={creating ? tr("Start (Return)") : tr("Send (Return)")}
            aria-label={creating ? tr("Start session") : tr("Send")}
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
      <span className="ag-context__item" title={tr("The agent works in the Space's folder, on this branch")}>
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
        {changedCount ? tn(changedCount, "{count} changed file", "{count} changed files") : tr("No changes")}
      </button>
      <span className="ag-spacer" />
      <span className="ag-context__hint">
        <kbd className="mln-kbd">/</kbd>{" "}{tr("commands")}{" "}<kbd className="mln-kbd">@</kbd>{" "}{tr("files")}</span>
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
            <span className="ag-head__title">{activePlatform?.label ?? tr("Agent")}</span>
            <span className={`ag-state is-${state}`}>
              {busy ? <Spinner size={11} /> : <span className="ag-state__dot" />}
              {STATE_META[state].label}
              {turnSince && <Elapsed className="ag-state__time" live since={turnSince} />}
            </span>
            {runFolderNote(current) && (
              <span className="ag-where" title={tr("This session runs in {cwd}, the folder it was started in, not this Space's folder.", { cwd: current.cwd })}>
                <LineIcon name="folder" size={12} />
                <span className="ag-where__text">{runFolderNote(current)}</span>
              </span>
            )}
            <span className="mln-bar__spacer" />
            <div className="ag-menuwrap">
              <button
                className={`ag-headbtn ag-ctxbtn ${menuOpen === "usage" ? "is-on" : ""}`}
                title={tr("Usage: context window, tokens and plan limits")}
                aria-haspopup="dialog"
                onClick={(e) => {
                  e.stopPropagation();
                  // Opening it asks for the latest usage any session reported (not only every 30 s).
                  if (menuOpen !== "usage") refreshPlan(true);
                  setMenuOpen(menuOpen === "usage" ? null : "usage");
                }}
              >
                <ContextMeter usage={usage} window={ctxWindow} />
                <PlanMeter plan={plan} />
              </button>
              {menuOpen === "usage" && (
                <FitPop className="ag-pop--down ag-pop--usage" align="end" prefer="down" label={tr("Usage")}>
                  <UsagePanel
                    usage={usage}
                    plan={plan}
                    window={ctxWindow}
                    platform={current.adapter}
                    apiKey={activePlatform?.auth === "apikey"}
                    canCompact={canCompact && !busy}
                    categories={v2 ? thread.thread?.context?.categories : undefined}
                    refreshing={planRefreshing}
                    canRefresh={connected}
                    onRefresh={refreshPlanNow}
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
              title={tr("Changes in the project")}
              onClick={() => {
                setChangesFocus(null);
                setChangesOpen((o) => !o);
              }}
            >
              <LineIcon name="diff" size={14} />{tr("Changes")}{changedCount > 0 && <span className="ag-count">{changedCount}</span>}
            </button>
            <div className="ag-menuwrap">
              <button
                className="mln-icon-btn ag-iconbtn"
                aria-label={tr("More")}
                title={tr("More")}
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpen(menuOpen === "more" ? null : "more");
                }}
              >
                <LineIcon name="more" />
              </button>
              {menuOpen === "more" && (
                <FitPop className="ag-pop--down" align="end" prefer="down" label={tr("More")}>
                  <button
                    className="mln-pop__item"
                    onClick={() => {
                      setMenuOpen(null);
                      newSession();
                    }}
                  >{tr("New session")}</button>
                  {canFork && (
                    <button
                      className="mln-pop__item"
                      disabled={!thread.thread?.lastTurnStatus}
                      title={tr("A new session with the conversation up to the last finished reply; this one stays as it is")}
                      onClick={() => {
                        setMenuOpen(null);
                        forkNow();
                      }}
                    >{tr("Fork this session")}</button>
                  )}
                  {canCompact && (
                    <button
                      className="mln-pop__item"
                      disabled={busy}
                      onClick={() => {
                        setMenuOpen(null);
                        compact();
                      }}
                    >{tr("Compact the conversation")}</button>
                  )}
                  <button
                    className="mln-pop__item"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuOpen("usage");
                    }}
                  >{tr("Usage")}</button>
                  <button
                    className="mln-pop__item"
                    onClick={() => {
                      setMenuOpen(null);
                      window.open(toolURL("git", { spaceId }), "_blank");
                    }}
                  >{tr("Open Source Control")}</button>
                  {v2 && (current?.adapter === "claude" || current?.adapter === "codex") && (
                    <button
                      className="mln-pop__item"
                      disabled={busy}
                      title={tr("Close Melon's session so you can carry it on in Claude Code or Codex in a terminal")}
                      onClick={() => {
                        setMenuOpen(null);
                        void handoff("agents.release").then((r) => {
                          const cmd = (r as { resumeCommand?: { command: string; cwd: string } } | null)?.resumeCommand;
                          if (cmd) setResumeCommand(cmd);
                        });
                      }}
                    >{tr("Continue in terminal")}</button>
                  )}
                  <div className="mln-pop__label">{tr("While it works, Return")}</div>
                  {(["queue", "steer"] as const).map((m) => (
                    <button
                      key={m}
                      role="menuitemradio"
                      aria-checked={followUp === m}
                      className={`mln-pop__item ag-pop__row ${followUp === m ? "is-active" : ""}`}
                      onClick={() => {
                        setFollowUp(m);
                        setMenuOpen(null);
                      }}
                    >
                      <span className="ag-pop__title">{m === "queue" ? tr("Queues the message") : tr("Steers the turn")}</span>
                      <span className="ag-pop__desc">{keys("⌘Return")} {m === "queue" ? tr("steers") : tr("queues")}</span>
                      {followUp === m && <LineIcon name="check" size={13} />}
                    </button>
                  ))}
                  {activeRun && !creating && (current?.adapter === "claude" || current?.adapter === "codex") && (
                    <button
                      className="mln-pop__item ag-pop__row"
                      role="menuitemcheckbox"
                      aria-checked={spaceRemote ? false : melonMcp}
                      aria-disabled={spaceRemote}
                      style={spaceRemote ? { opacity: 0.5, cursor: "not-allowed" } : undefined}
                      title={
                        spaceRemote ? tr("Not available in a remote Space: this agent runs on another machine, which can't reach the browser tabs on this Mac.") : tr("Let this agent use Melon's browser tabs and manage other sessions (MCP). Off by default; it follows this session's permission mode.")
                      }
                      onClick={() => {
                        if (spaceRemote) return;
                        const next = !melonMcp;
                        setMelonMcp(next);
                        setMenuOpen(null);
                        void client.call("agents.setMelonMcp", { runId: activeRun, enabled: next }).catch(() => setMelonMcp(!next));
                      }}
                    >
                      <span className="ag-pop__title">{tr("Browser access (MCP)")}</span>
                      <span className={`ag-switch ${melonMcp && !spaceRemote ? "is-on" : ""}`} aria-hidden />
                    </button>
                  )}
                  <button
                    className="mln-pop__item ag-pop__row"
                    role="menuitemcheckbox"
                    aria-checked={composerMode === "plain"}
                    onClick={() => {
                      setComposerMode((m) => (m === "plain" ? "rich" : "plain"));
                      setMenuOpen(null);
                    }}
                  >
                    <span className="ag-pop__title">{tr("Plain text composer")}</span>
                    <span className={`ag-switch ${composerMode === "plain" ? "is-on" : ""}`} aria-hidden />
                  </button>
                </FitPop>
              )}
            </div>
          </header>
        )}
        {!creating && current && <ThreadNow line={nowLine} />}

        {creating ? (
          <div className="ag-welcome">
            <div className="ag-welcome__inner">
              <h1 className="ag-welcome__title">{tr("What should we work on?")}</h1>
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
              {spaceId && <FolderChoice spaceId={spaceId} value={draftCwd} onChange={setDraftCwd} />}
              {composerCard}
              {contextBar}
              {runs.length > 0 && (
                <section className="ag-recent" aria-label={tr("Recent sessions")}>
                  <div className="ag-recent__label">{tr("Recent")}</div>
                  {runs
                    .slice()
                    .sort((a, b) => b.startedAt - a.startedAt)
                    .slice(0, 6)
                    .map((r) => (
                      <button
                        key={r.id}
                        className="mln-listrow ag-recent__row"
                        title={r.cwd}
                        onClick={() => {
                          setActiveRun(r.id);
                          setCreating(false);
                          follow();
                          requestAnimationFrame(() => composerRef.current?.focus());
                        }}
                      >
                        <span className="ag-recent__logo">
                          <PlatformLogo id={r.adapter} size={14} />
                        </span>
                        <span className="ag-recent__title">{r.title || tr("Untitled session")}</span>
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
                  follow();
                  requestAnimationFrame(() => composerRef.current?.focus());
                }}
              />
            </div>
          </div>
        ) : (
          <>
            {importStatus(thread.thread) && (
              <div className="ag-column">
                <ImportBar status={importStatus(thread.thread)} />
              </div>
            )}
            <FixContext.Provider value={{ platform: activePlatform, spaceId, recheck, retry }}>
            <Timeline
              rows={rows}
              ctx={timelineCtx}
              threadKey={activeRun ?? "new"}
              followSignal={followSignal}
              history={v2 ? { hasMore: !!sub.state.historyCursor, loading: sub.loadingEarlier, onLoadEarlier: sub.loadEarlier } : undefined}
              empty={
                !creating && activeRun && (sub.mode === "pending" || sub.status === "loading" || sub.status === "error") ? (
                  <ThreadLoading error={sub.status === "error" ? sub.error : null} onRetry={sub.retry} />
                ) : !busy ? (
                  <div className="ag-quiet">{tr("Send a message to {agent}.", { agent: activePlatform?.label ?? tr("the agent") })}</div>
                ) : null
              }
            />
            </FixContext.Provider>
            <div className="ag-dock">
              <div className="ag-column">
                <BannerStack banners={banners} />
                {composerCard}
                {contextBar}
              </div>
            </div>
          </>
        )}
      </main>
      {changesOpen && changesTurn && turnDiffs.some((t) => t.turnId === changesTurn) ? (
        <TurnChangesPanel
          turns={turnDiffs}
          turnId={changesTurn}
          focus={changesFocus}
          cwd={current?.cwd ?? threadCwd}
          onTurn={(id) => {
            setChangesTurn(id);
            setChangesFocus(null);
          }}
          onFocus={setChangesFocus}
          onAll={() => {
            setChangesTurn(null);
            setChangesFocus(null);
          }}
          onClose={() => setChangesOpen(false)}
          onOpen={openFile}
        />
      ) : changesOpen && (
        <ChangesPanel
          onByTurn={turnDiffs.length ? () => {
            setChangesTurn(turnDiffs[turnDiffs.length - 1]!.turnId);
            setChangesFocus(null);
          } : undefined}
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
      <style>{TIMELINE_CSS}</style>
    </div>
    </ProseCtx.Provider>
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
  /** Show one turn's changes instead (the latest turn that changed files). */
  onByTurn?: () => void;
}): ReactNode {
  const client = useClient();
  const [data, setData] = useState<DiffData>({ kind: "idle" });
  const [view, setView] = useState<DiffView>(() => (lsGet("melon.agent.diffView") as DiffView) ?? "unified");
  const sessionPaths = new Set(props.session.map((f) => shortPath(f.path, props.cwd)));
  // Resizable: drag its left edge; the width is remembered.
  const [width, setWidth] = useState<number | null>(() => {
    const w = Number(lsGet("melon.agent.changesWidth"));
    return Number.isFinite(w) && w >= 300 ? w : null;
  });
  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const aside = (e.currentTarget.parentElement as HTMLElement | null)!;
    const startX = e.clientX;
    const startW = aside.getBoundingClientRect().width;
    const max = (aside.parentElement?.getBoundingClientRect().width ?? 1200) - 320;
    let last = startW;
    const move = (ev: PointerEvent) => {
      last = Math.round(Math.min(Math.max(300, startW + (startX - ev.clientX)), Math.max(300, max)));
      setWidth(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
      lsSet("melon.agent.changesWidth", String(last));
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  /** The Source Control tool on this repository, showing `path` when given. */
  const openInGit = (path?: string) =>
    window.open(toolURL("git", path ? { spaceId: props.spaceId, path } : { spaceId: props.spaceId }), "_blank");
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
    <aside className="ag-changes" aria-label={tr("Changes")} style={width ? { flexBasis: width, maxWidth: "none" } : undefined}>
      <div
        className="ag-changes__grip"
        role="separator"
        aria-orientation="vertical"
        aria-label={tr("Resize changes")}
        onPointerDown={startResize}
        onDoubleClick={() => {
          setWidth(null);
          lsSet("melon.agent.changesWidth", "");
        }}
      />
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
          onOpenInGit={() => openInGit(props.focus ?? undefined)}
        />
      ) : (
        <>
          <div className="mln-bar">
            <span className="ag-changes__title">{tr("Changes")}</span>
            <span className="ag-count">{props.files.length}</span>
            <span className="mln-bar__spacer" />
            {props.onByTurn && (
              <button className="ag-link" onClick={props.onByTurn} title={tr("What each turn of this session changed")}>{tr("By turn")}</button>
            )}
            <button className="mln-icon-btn ag-iconbtn" title={tr("Open in Source Control")} aria-label={tr("Open in Source Control")} onClick={() => openInGit()}>
              <LineIcon name="branch" />
            </button>
            <button className="mln-icon-btn ag-iconbtn" title={tr("Refresh")} aria-label={tr("Refresh")} onClick={props.onRefresh}>
              <LineIcon name="sync" />
            </button>
            <button
              className="mln-icon-btn ag-iconbtn"
              title={tr("Close")}
              aria-label={tr("Close changes")}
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
                <div className="mln-empty__title">{tr("No changes")}</div>
                <div className="mln-empty__hint">{tr("The working tree matches the last commit.")}</div>
              </div>
            ) : (
              ordered.map((f, i) => {
                const mine = sessionPaths.has(f.path);
                const prevMine = i > 0 && sessionPaths.has(ordered[i - 1]!.path);
                const state = f.worktree !== "clean" ? f.worktree : f.index;
                return (
                  <div key={f.path}>
                    {(i === 0 || prevMine !== mine) && (
                      <div className="ag-changes__group">{mine ? tr("This session") : tr("Other changes")}</div>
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
  const suggestion = scope.length ? scope.length > 2 ? tr("Update {names} and {count} more", { names: names.join(", "), count: scope.length - 2 }) : tr("Update {names}", { names: names.join(", ") }) : "";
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
            aria-label={tr("Commit message")}
          />
          <div className="ag-commit__row">
            {mine.length > 0 && mine.length < props.files.length && (
              <button className="ag-link" onClick={() => setScopeAll((x) => !x)}>
                {scopeAll ? tr("Only this session") : tr("Include all {count}", { count: props.files.length })}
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
                  setNote({ text: tr("Committed.") });
                })
              }
            >
              {busy === "commit" ? tr("Committing…") : tn(scope.length, "Commit {count} file", "Commit {count} files")}
            </button>
          </div>
        </>
      )}
      {ahead > 0 && (
        <div className="ag-commit__row">
          <span className="ag-quiet">
            {tn(ahead, "{count} commit ahead", "{count} commits ahead")}{branch ? ` ${tr("on {branch}", { branch })}` : ""}
          </span>
          <span className="ag-spacer" />
          <button
            className="mln-btn mln-btn--ghost"
            disabled={busy != null}
            onClick={() => void act("push", async () => {
              await client.call("git.push", { spaceId: props.spaceId });
              setNote({ text: tr("Pushed.") });
            })}
          >
            {busy === "push" ? tr("Pushing…") : tr("Push")}
          </button>
          <button
            className="mln-btn mln-btn--ghost"
            disabled={busy != null}
            title={tr("Push, then open a pull request with GitHub's gh")}
            onClick={() =>
              void act("pr", async () => {
                await client.call("git.push", { spaceId: props.spaceId });
                const log = (await client.call("git.log", { spaceId: props.spaceId, limit: 1 })) as Array<{ subject: string }>;
                const pr = (await client.call("git.prCreate", { spaceId: props.spaceId, title: log[0]?.subject ?? branch ?? tr("Changes") })) as { url: string; number: number };
                setNote({ text: tr("Opened PR #{number}", { number: pr.number }), url: pr.url });
              })
            }
          >
            {busy === "pr" ? tr("Opening…") : tr("Open PR")}
          </button>
        </div>
      )}
      {note && (
        <div className={`ag-commit__note${note.error ? " is-error" : ""}`}>
          {note.text}
          {note.url && (
            <>
              {" "}
              <a href={note.url} target="_blank" rel="noreferrer">{tr("View")}</a>
            </>
          )}
        </div>
      )}
    </div>
  );
}


/** A model id the list doesn't name, made readable ("claude-opus-5-5" → "Opus 5.5"). */
function prettyModelId(id: string | undefined): string {
  if (!id) return tr("Model");
  if (id === "default") return tr("Default");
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
  const own = useProviderAction(props.spaceId, props.onRecheck);
  const client = useClient();
  const runInTerminal = (command: string) => {
    void openTerminalRunning(client, command, props.spaceId);
  };
  return (
    <div className="ag-setup">
      {!pl.available ? (
        <div className="ag-setup__row">
          <PlatformLogo id={pl.id} size={20} />
          <div className="ag-setup__text">
            <div className="ag-setup__title">{tr("{label} isn't installed", { label: pl.label })}</div>
            {pl.installHint && <code className="ag-setup__cmd">{pl.installHint}</code>}
            {!pl.installHint && (own.error ?? pl.health?.message) && <div className="ag-setup__hint">{own.error ?? pl.health?.message}</div>}
          </div>
          {pl.managedInstall && (
            <button className="mln-btn mln-btn--primary" title={tr("Downloads Google's runtime")} disabled={own.busy === "install"} onClick={() => own.run(pl.id, "install")}>
              {own.busy === "install" ? tr("Installing…") : tr("Install")}
            </button>
          )}
          {pl.installHint && (
            <button
              className="mln-btn mln-btn--primary"
              title={pl.authHint ? tr("Runs {installHint}, then {authHint}", { installHint: pl.installHint, authHint: pl.authHint }) : tr("Runs {installHint}", { installHint: pl.installHint })}
              onClick={() => runInTerminal(installAndSignIn(pl))}
            >
              {pl.auth === "oauth" && pl.authHint ? tr("Install and Sign In") : tr("Install in Terminal")}
            </button>
          )}
          <button className="mln-btn mln-btn--ghost" onClick={props.onRecheck}>{tr("Check again")}</button>
        </div>
      ) : (
        <div className="ag-setup__row">
          <PlatformLogo id={pl.id} size={20} />
          <div className="ag-setup__text">
            <div className="ag-setup__title">{tr("{label} needs a sign-in", { label: pl.label })}</div>
            <div className="ag-setup__hint">
              {own.error ?? (pl.auth === "browser" ? tr("Sign in with your {value} account (a paid plan is needed), or paste an API key below.", { value: SUBSCRIPTION[pl.id] ?? pl.label }) : pl.auth === "oauth" && !pl.apiKeyEnv ? (pl.health?.message ?? tr("Sign in with your {value} account.", { value: SUBSCRIPTION[pl.id] ?? pl.label })) : pl.auth === "oauth" ? tr("Sign in with your {value} account (a subscription works), or paste an API key below.", { value: SUBSCRIPTION[pl.id] ?? pl.label }) : tr("Paste an API key below, or sign in from the terminal."))}
            </div>
          </div>
          {pl.auth === "browser" ? (
            <button className="mln-btn mln-btn--primary" disabled={own.busy === "signIn"} onClick={() => own.run(pl.id, "signIn")}>{tr("Sign In")}</button>
          ) : (
            pl.authHint && (
              <button className="mln-btn mln-btn--primary" onClick={() => runInTerminal(pl.authHint!)}>{tr("Sign In")}</button>
            )
          )}
          {pl.docsUrl && (
            <a className="ag-link" href={pl.docsUrl} target="_blank" rel="noreferrer">{tr("Docs")}</a>
          )}
        </div>
      )}
      {pl.apiKeyEnv && (
        <SecretField envName={pl.apiKeyEnv} label={/Mac/.test(navigator.userAgent) ? tr("Stored in your Keychain as") : tr("Stored encrypted on this computer as")} onChanged={props.onKeyChanged} />
      )}
    </div>
  );
}

/** Latest-turn input tokens ≈ current context size, as a small ring that turns amber past 80%. */
function ContextMeter({ usage, window: win }: { usage?: { i: number; o: number; ctx?: number }; window: number }): ReactNode {
  const used = usage?.ctx ?? 0;
  if (!usage || !used) return <span className="ag-ctx">{tr("Usage")}</span>;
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
  seven_day: tr("Weekly limit"),
  seven_day_opus: tr("Weekly · Opus"),
  seven_day_sonnet: tr("Weekly · Sonnet"),
  monthly: tr("Monthly limit"),
  primary: tr("Usage limit"),
  secondary: tr("Usage limit"),
};
const resetIn = (at: number): string => {
  const d = at - Date.now();
  if (d <= 0) return tr("Resets now");
  if (d < 3_600_000) return tr("Resets in {value} min", { value: Math.max(1, Math.round(d / 60_000)) });
  if (d < 86_400_000) return tr("Resets at {value}", { value: new Date(at).toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" }) });
  return tr("Resets {value}", { value: new Date(at).toLocaleDateString(locale(), { weekday: "short", hour: "numeric", minute: "2-digit" }) });
};
/** "Updated just now" / "Updated 12 min ago" / "Updated at 3:40 PM": when the plan's usage was last reported. */
const reportedAgo = (at: number): string => {
  const d = Date.now() - at;
  if (d < 60_000) return tr("Updated just now");
  if (d < 3_600_000) return tr("Updated {value} min ago", { value: Math.round(d / 60_000) });
  return tr("Updated {value}", { value: new Date(at).toLocaleString(locale(), d < 86_400_000 ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" }) });
};
const SHORT_NAMES: Record<string, string> = { five_hour: "5h", primary: "5h", seven_day: tr("Week"), secondary: tr("Week"), monthly: tr("Month") };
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
  /** What fills the context window (Claude getContextUsage categories, Codex's breakdown), from a v2 Core. */
  categories?: Array<{ name: string; tokens: number }>;
  /** The plan section's refresh button: asks the provider for its usage now. */
  refreshing?: boolean;
  canRefresh?: boolean;
  onRefresh?: () => void;
}): ReactNode {
  const u = props.usage;
  // Subscriptions report plan windows; an API key or another provider has none, so there's nothing to refresh.
  const hasPlan = props.plan.length > 0 || ((props.platform === "claude" || props.platform === "codex") && !props.apiKey);
  const planAt = props.plan.length ? Math.max(...props.plan.map((l) => l.at ?? 0)) : 0;
  const ctxPct = u?.ctx ? Math.min(100, Math.round((u.ctx / props.window) * 100)) : null;
  return (
    <div className="ag-usagep">
      <div className="mln-pop__label">{tr("Context window")}</div>
      {ctxPct == null ? (
        <div className="ag-usagep__row ag-usagep__muted">{tr("Shows after the first reply.")}</div>
      ) : (
        <div className="ag-usagep__row" title={tr("{value} of {value2} tokens", { value: u!.ctx!.toLocaleString(locale()), value2: props.window.toLocaleString(locale()) })}>
          <span className="ag-usagep__main">
            <span>
              {kfmt(u!.ctx!)} / {kfmt(props.window)}
            </span>
            <span className="ag-usagep__dim">{tr("{ctxPct}% used", { ctxPct })}</span>
          </span>
          <UsageBar pct={ctxPct} />
        </div>
      )}
      {props.categories?.length ? (
        <div className="ag-usagep__grid">
          {props.categories
            .filter((c) => c.tokens > 0)
            .map((c) => (
              <span key={c.name} style={{ display: "contents" }}>
                <span className="ag-usagep__dim">{c.name}</span>
                <span className="ag-usagep__dim">{kfmt(c.tokens)}</span>
              </span>
            ))}
        </div>
      ) : null}
      {u && (u.i > 0 || u.o > 0) && (
        <>
          <div className="mln-pop__label">{tr("This session")}</div>
          <div className="ag-usagep__grid">
            <span>{tr("Input")}</span>
            <span>{kfmt(u.i)}</span>
            {u.cached ? (
              <>
                <span className="ag-usagep__dim">{tr("from cache")}</span>
                <span className="ag-usagep__dim">{kfmt(u.cached)}</span>
              </>
            ) : null}
            <span>{tr("Output")}</span>
            <span>{kfmt(u.o)}</span>
            {u.reasoning ? (
              <>
                <span className="ag-usagep__dim">{tr("reasoning")}</span>
                <span className="ag-usagep__dim">{kfmt(u.reasoning)}</span>
              </>
            ) : null}
            {props.platform === "claude" && props.apiKey && u.cost != null && (
              <>
                <span>{tr("Cost")}</span>
                <span>${u.cost.toFixed(2)}</span>
              </>
            )}
          </div>
        </>
      )}
      {hasPlan && (
        <>
          <div className="ag-usagep__head">
            <span className="mln-pop__label">{props.platform === "codex" ? tr("ChatGPT plan") : tr("Claude plan")}</span>
            {props.onRefresh && (
              <button
                type="button"
                className={`ag-usagep__refresh ${props.refreshing ? "is-busy" : ""}`}
                title={props.refreshing ? tr("Refreshing usage…") : props.canRefresh === false ? tr("Can't refresh while disconnected") : tr("Refresh usage")}
                aria-label={tr("Refresh usage")}
                aria-busy={props.refreshing || undefined}
                disabled={props.refreshing || props.canRefresh === false}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onRefresh?.();
                }}
              >
                <LineIcon name="sync" size={13} />
              </button>
            )}
          </div>
          {props.plan.length === 0 && (
            <div className="ag-usagep__row ag-usagep__muted">{props.refreshing ? tr("Checking usage…") : tr("Shows after the first reply.")}</div>
          )}
          {props.plan.map((l) => {
            const w = l.window;
            const pct = Math.round(l.used * 100);
            return (
              <div key={w} className="ag-usagep__row" title={l.at ? tr("Reported {value}", { value: new Date(l.at).toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" }) }) : undefined}>
                <span className="ag-usagep__main">
                  <span>{LIMIT_NAMES[w] ?? w.replace(/_/g, " ")}</span>
                  <span className="ag-usagep__dim">{tr("{pct}% used", { pct })}</span>
                </span>
                <UsageBar pct={pct} />
                {l.resetsAt ? <span className="ag-usagep__dim ag-usagep__sub">{resetIn(l.resetsAt)}</span> : null}
              </div>
            );
          })}
          {/* The provider reports these with each reply (or on a refresh): say how fresh they are, kept current. */}
          {planAt > 0 && <div className="ag-usagep__row ag-usagep__muted" ref={tickTextContent(() => reportedAgo(planAt), true)} />}
        </>
      )}
      {props.canCompact && (
        <button className="mln-pop__item ag-usagep__compact" onClick={props.onCompact}>{tr("Compact the conversation")}<span className="ag-pop__desc">{tr("Summarise it to free up context")}</span>
        </button>
      )}
    </div>
  );
}

/**
 * Stores an API key in the encrypted secret store (macOS Keychain-backed master key) under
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
      setError(tr("Couldn't save the key: {message}", { message: (e as Error).message }));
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
      setError(tr("Couldn't remove the key: {message}", { message: (e as Error).message }));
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
            <a href={keyHelpURL(envName)!} target="_blank" rel="noreferrer">{tr("Get your key")}</a>
          </>
        )}
      </span>
      <input
        className="agent-secret-input"
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder={saved ? tr("Saved. Paste a new key to replace it") : tr("Paste API key")}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
        }}
      />
      <button className="agent-onboard-btn" disabled={busy || !value.trim()} onClick={() => void save()}>{tr("Save")}</button>
      {saved && (
        <button className="agent-onboard-btn ghost" disabled={busy} onClick={() => void remove()}>{tr("Remove")}</button>
      )}
      {error ? (
        <span className="agent-secret-err" role="alert">
          {error}
        </span>
      ) : (
        saved && !value && <span className="agent-secret-ok">{tr("Saved")}</span>
      )}
    </div>
  );
}



const CSS = `
${folderChoiceCss}
.ag{display:flex;height:100%;width:100%;background:var(--bg);color:var(--text);font:13px/1.5 var(--font-ui);overflow:hidden}
.ag-main{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
.ag-spacer{flex:1;min-width:0}
.ag-column{width:100%;max-width:760px;margin:0 auto;padding:0 24px;box-sizing:border-box}

/* header */
.ag-head{gap:9px;padding-block: 0 0; padding-inline: 14px 10px}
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
.ag-plan{display:inline-flex;align-items:center;gap:8px;padding-inline-start:10px;border-inline-start:1px solid var(--border-subtle);font:500 11.5px/1 var(--font-ui);color:var(--text-muted);font-variant-numeric:tabular-nums}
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
.ag-usagep__grid>span:nth-child(even){text-align: end}
.ag-usagep__head{display:flex;align-items:center;justify-content:space-between;padding-inline-end:4px}
.ag-usagep__refresh{display:inline-grid;place-items:center;width:26px;height:26px;margin:2px 0 -2px;border:0;border-radius:7px;background:transparent;color:var(--text-faint);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease),opacity var(--dur) var(--ease)}
.ag-usagep__refresh:hover:not(:disabled){background:var(--bg-hover);color:var(--text)}
.ag-usagep__refresh:active:not(:disabled){background:var(--bg-active)}
.ag-usagep__refresh:focus-visible{outline:none;box-shadow:0 0 0 2px var(--accent-line)}
.ag-usagep__refresh:disabled{opacity:.45}
.ag-usagep__refresh.is-busy{opacity:1;color:var(--text-muted)}
.ag-usagep__refresh.is-busy svg{animation:ag-usage-spin .8s linear infinite}
@keyframes ag-usage-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ag-usagep__refresh.is-busy svg{animation-duration:2.4s}}
.ag-usagep__compact{flex-direction:column;align-items:flex-start;gap:2px;margin-top:4px;border-top:1px solid var(--border-subtle);border-radius:0 0 8px 8px;padding-top:8px}
.ag-ubar{display:block;height:4px;border-radius:2px;background:var(--bg-active);overflow:hidden}
.ag-ubar>span{display:block;height:100%;border-radius:2px;background:var(--accent);transition:width var(--dur) var(--ease)}
.ag-ubar.is-warn>span{background:var(--warning)}
.ag-ubar.is-danger>span{background:var(--danger)}

/* conversation */
.ag-log{flex:1;min-height:0;overflow-y:auto;padding:28px 0 12px;scroll-behavior:auto}
.ag-turn{display:flex;flex-direction:column;gap:14px;padding-bottom:26px}
.ag-quiet{color:var(--text-faint);text-align:center;padding:48px 0}
.ag-user{position:relative;display:flex;flex-direction:column;align-items:flex-end;gap:6px;padding-inline-start:48px}
.ag-user__images{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.ag-imgs{display:flex;flex-wrap:wrap;gap:6px}
.ag-img{display:inline-flex;max-width:min(100%,360px);padding:0;border:0;background:none;border-radius:10px;overflow:hidden;cursor:zoom-in;box-shadow:inset 0 0 0 .5px var(--border),var(--shadow-sm)}
.ag-img img{display:block;max-height:192px;min-width:96px;max-width:100%;object-fit:cover}
.ag-img--wait{width:120px;height:96px;background:var(--bg-raised);cursor:default}
.ag-img--missing{align-items:center;gap:6px;font-size:12px;color:var(--text-faint);padding:6px 10px;background:var(--bg-raised);cursor:default}
.ag-step__images{padding-block: 4px 6px; padding-inline: 26px 0}
.ag-step__images .ag-img{max-width:min(100%,420px)}
.ag-step__images .ag-img img{max-height:240px}
.ag-work__images{padding-block: 2px 8px; padding-inline: 26px 0}
.ag-work__images .ag-img img{max-height:120px;min-width:72px}
.ag-say__images{margin-top:8px}
.ag-say__images .ag-img{max-width:min(100%,300px)}
.ag-say__images .ag-img img{max-height:160px}
.ag-attach img{cursor:zoom-in}
.ag-attach__progress{position:absolute;inset-inline-start:5px;inset-inline-end:5px;bottom:5px;height:4px;border-radius:2px;background:rgba(0,0,0,.35);overflow:hidden}
.ag-attach__progress>span{display:block;height:100%;background:var(--accent);border-radius:2px;transition:width .2s var(--ease)}
.ag-attach.is-failed{box-shadow:inset 0 0 0 1.5px var(--danger,#e5534b)}
.ag-attach__failed{position:absolute;inset:0;display:grid;place-items:center;background:color-mix(in srgb,var(--bg) 55%,transparent)}
.ag-attach .ag-attach__retry{position:static;width:24px;height:24px;background:var(--danger,#e5534b)}
.ag-attach-err{font-size:12px;color:var(--danger,#e5534b);padding:0 2px}
.ag-lightbox{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(8,9,11,.82);backdrop-filter:blur(6px)}
.ag-lightbox__stage{max-width:92vw;max-height:88vh;overflow:auto;border-radius:10px}
.ag-lightbox__stage img{display:block;max-width:92vw;max-height:88vh;object-fit:contain;cursor:zoom-in}
.ag-lightbox__stage.is-zoom img{max-width:none;max-height:none;cursor:zoom-out}
.ag-lightbox__nav,.ag-lightbox__close{position:absolute;display:grid;place-items:center;width:34px;height:34px;border:0;border-radius:50%;background:rgba(255,255,255,.12);color:#fff;cursor:default}
.ag-lightbox__nav:hover:not(:disabled),.ag-lightbox__close:hover{background:rgba(255,255,255,.22)}
.ag-lightbox__nav:disabled{opacity:.3}
.ag-lightbox__nav.is-prev{inset-inline-start:18px;top:50%;transform:translateY(-50%) rotate(180deg)}
.ag-lightbox__nav.is-next{inset-inline-end:18px;top:50%;transform:translateY(-50%)}
.ag-lightbox__close{top:16px;inset-inline-end:16px}
.ag-lightbox__count{position:absolute;bottom:18px;left:50%;transform:translateX(-50%);font-size:12px;color:rgba(255,255,255,.75);font-variant-numeric:tabular-nums}
.ag-user__bubble{max-width:100%;background:var(--bg-raised);border-radius:16px 16px 5px 16px;padding:9px 14px;white-space:pre-wrap;overflow-wrap:anywhere;box-shadow:inset 0 0 0 .5px var(--border)}
.ag-say{position:relative}
.ag-prose{line-height:1.62;overflow-wrap:anywhere}
.ag-prose>:first-child{margin-top:0}.ag-prose>:last-child{margin-bottom:0}
.ag-prose p{margin:.5em 0}
.ag-prose h1,.ag-prose h2,.ag-prose h3{font-size:14px;font-weight:650;margin:1.1em 0 .4em}
.ag-prose ul,.ag-prose ol{margin:.4em 0;padding-inline-start:1.4em}
.ag-prose li{margin:.15em 0}
.ag-prose a{color:var(--accent-text);text-decoration:none}
.ag-prose a:hover{text-decoration:underline}
.ag-prose code{font:12px var(--font-mono);background:var(--bg-raised);padding:.12em .38em;border-radius:5px}
.ag-prose :not(pre)>code{cursor:pointer}
.ag-prose :not(pre)>code:hover{box-shadow:inset 0 0 0 1px var(--accent-line)}
.ag-prose pre{background:var(--bg-sunken);border-radius:10px;padding:11px 13px;overflow:auto;box-shadow:inset 0 0 0 .5px var(--border-subtle)}
.ag-prose pre code{background:none;padding:0;cursor:text}
.ag-prose blockquote{margin:.5em 0;padding-inline-start:12px;border-inline-start:2px solid var(--border-strong);color:var(--text-muted)}
.ag-prose table{border-collapse:collapse;margin:0}
.ag-prose .ag-table{max-width:100%;overflow-x:auto;margin:.5em 0}
.ag-prose img{max-width:min(100%,30rem);max-height:30rem;border-radius:8px;cursor:zoom-in}
.ag-prose .ag-img--missing{display:inline-flex}
.ag-pre{position:relative}
.ag-codecopy{position:absolute;top:6px;inset-inline-end:6px;display:grid;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:7px;color:var(--text-muted);background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border);opacity:0;transition:opacity .12s,color .12s,background-color .12s;cursor:default}.ag-codecopy:hover{color:var(--text)}.ag-codecopy.is-copied{opacity:1;color:var(--accent,#2f9e6a)}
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
.hljs-variable,.hljs-template-variable,.hljs-subst{color:var(--warning)}
.ag-prose .hljs-meta,.ag-code .hljs-meta{font-style:normal}
.ag-prose th,.ag-prose td{border:1px solid var(--border);padding:4px 9px}
.ag-caret{display:inline-block;width:7px;height:15px;margin-inline-start:2px;vertical-align:text-bottom;border-radius:2px;background:var(--accent);animation:ag-blink 1s steps(2) infinite}
@keyframes ag-blink{50%{opacity:0}}
.ag-fail{align-self:stretch;display:flex;align-items:center;gap:12px;background:var(--bg-raised);border:1px solid color-mix(in srgb,var(--danger) 35%,transparent);border-radius:10px;padding:10px 12px;font-size:12.5px}
.ag-fail__body{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.ag-fail__text{color:var(--text)}
.ag-fail__detail{color:var(--text-muted);font-size:11.5px;font-family:var(--font-mono);overflow-wrap:anywhere}
.ag-fail__btn{flex:none}
.ag-notice{align-self:center;color:var(--text-muted);font-size:12px;background:var(--bg-raised);border-radius:8px;padding:5px 11px}
.ag-copy{position:absolute;top:-4px;inset-inline-end:-30px;width:24px;height:24px;display:grid;place-items:center;border:0;border-radius:6px;background:transparent;color:var(--text-faint);opacity:0;cursor:default;transition:opacity var(--dur) var(--ease),background var(--dur) var(--ease)}
.ag-copy:hover{background:var(--bg-hover);color:var(--text)}
.ag-copy>span{display:grid;place-items:center;line-height:0}
.ag-copy svg{display:block}
.ag-say:hover .ag-copy,.ag-user:hover .ag-copy,.ag-codewrap:hover .ag-copy,.ag-copy:focus-visible{opacity:1}
/* Under the bubble at its right edge, like T3 and ChatGPT: space kept so nothing shifts when it appears. */
.ag-copy--user{position:static;align-self:flex-end;width:22px;height:22px;margin-block: -2px 0; margin-inline: 0 2px}
.ag-copy--code{top:6px;inset-inline-end:6px;background:var(--bg-raised)}
.ag-copied{font-size:10.5px;font-weight:600;color:var(--success)}

/* work log */
.ag-work{display:flex;flex-direction:column;align-self:stretch}
.ag-work__head{display:inline-flex;align-items:center;gap:7px;align-self:flex-start;max-width:100%;height:26px;padding-block: 0 0; padding-inline: 4px 8px;margin-inline-start:-4px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:500 12.5px/1 var(--font-ui);cursor:default;transition:background var(--dur) var(--ease),color var(--dur) var(--ease)}
.ag-work__head:hover{background:var(--bg-hover);color:var(--text)}
.ag-work__chev{display:inline-flex;transition:transform .16s var(--ease)}
.ag-work__chev.is-open{transform:rotate(90deg)}
.ag-work__summary{display:inline-flex;gap:8px;align-items:baseline;min-width:0;overflow:hidden;white-space:nowrap}
.ag-work__verbs{color:var(--text-faint);font-weight:400;overflow:hidden;text-overflow:ellipsis}
.ag-work__failed{color:var(--danger);font-weight:500}
.ag-work__list{display:flex;flex-direction:column;margin-block: 4px 0; margin-inline: 9px 0;padding-inline-start:12px;border-inline-start:1px solid var(--border-subtle);animation:ag-in .16s var(--ease)}
@keyframes ag-in{from{opacity:0;transform:translateY(-2px)}}
.ag-step__row{display:flex;align-items:center;gap:8px;width:100%;min-height:26px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:var(--text);font:12.5px/1.3 var(--font-ui);text-align: start;cursor:default}
.ag-step__row:hover{background:var(--bg-hover)}
.ag-step__ic{display:inline-flex;width:14px;justify-content:center;color:var(--text-muted);flex:none}
.ag-step.is-error .ag-step__ic{color:var(--danger)}
.ag-step__verb{font-weight:500;flex:none}
.ag-step__target{color:var(--text-muted);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-step__target.is-mono{font:11.5px var(--font-mono)}
.ag-step__err{color:var(--danger);font-size:11.5px;margin-inline-start:auto}
.ag-step__body{display:flex;flex-direction:column;gap:6px;padding-block: 4px 8px; padding-inline: 28px 6px}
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
.ag-approve__more{align-self:flex-start;margin-inline-start:22px}
.ag-link--danger{color:var(--danger,#d33)}
.ag-commit{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-top:1px solid var(--border)}
.ag-commit__row{display:flex;align-items:center;gap:8px}
.ag-commit__note{font-size:12px;color:var(--text-muted)}
.ag-commit__note.is-error{color:var(--danger,#d33)}
.ag-planreview__body{max-height:46vh;overflow:auto}
.ag-ask{display:flex;flex-direction:column;gap:12px;padding:12px 14px;border-radius:12px;background:color-mix(in srgb,var(--accent) 7%,var(--bg-raised));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 30%,transparent);animation:ag-in .18s var(--ease)}
.ag-ask__q{display:flex;flex-direction:column;gap:6px}
.ag-ask--done{background:var(--bg-raised);box-shadow:inset 0 0 0 1px var(--border-subtle);animation:none;gap:10px}
.ag-ask__answer{padding:5px 10px;border-radius:8px;background:var(--bg-sunken);font-size:13px;align-self:flex-start;max-width:100%}
.ag-plancard__outcome{font-weight:500;color:var(--text-faint)}
.ag-ask__h{font-size:12px;font-weight:600;color:var(--text-muted)}
.ag-ask__t{font-weight:600}
.ag-ask__opts{display:flex;flex-direction:column;gap:6px}
.ag-ask__opt{display:flex;flex-direction:column;gap:2px;text-align: start;padding:8px 10px;border-radius:9px;border:0;background:var(--bg-sunken);color:var(--text);box-shadow:inset 0 0 0 1px var(--border);cursor:pointer}
.ag-ask__opt:hover{background:color-mix(in srgb,var(--accent) 8%,var(--bg-sunken))}
.ag-ask__opt.is-on{box-shadow:inset 0 0 0 1.5px var(--accent);background:color-mix(in srgb,var(--accent) 12%,var(--bg-sunken))}
.ag-ask__d{font-size:12px;color:var(--text-muted)}
.ag-ask__other{padding:7px 10px;border-radius:9px;border:0;background:var(--bg-sunken);color:var(--text);box-shadow:inset 0 0 0 1px var(--border);font:inherit}
.ag-ask__other:focus{outline:none;box-shadow:inset 0 0 0 1.5px var(--accent)}
.ag-thoughtstep .ag-step__ic{color:var(--text-faint)}
.ag-thoughtstep__preview{font-style:italic}
.ag-thoughtstep__body{padding-block: 2px 6px; padding-inline: 26px 0;color:var(--text-muted);font-size:12.5px}
.ag-approve__actions{display:flex;justify-content:flex-end;gap:8px}

/* files changed in a turn */
.ag-files{border-radius:12px;box-shadow:inset 0 0 0 1px var(--border-subtle);padding:4px}
.ag-files__head{display:flex;align-items:center;gap:8px;padding-block: 6px 6px; padding-inline: 10px 8px;font-size:12.5px;font-weight:500;color:var(--text-muted)}
.ag-files__toggle{display:inline-flex;align-items:center;gap:6px;height:24px;margin-block: -3px -3px; margin-inline: -6px 0;padding:0 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:default}
.ag-files__toggle:hover{background:var(--bg-hover);color:var(--text)}
.ag-files__toggle:focus-visible{outline:none;box-shadow:0 0 0 2px var(--accent-line)}
.ag-files__row{gap:8px;font-size:12.5px}
.ag-files__name{font-weight:500;white-space:nowrap}
.ag-files__dir{color:var(--text-faint);font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align: start}
.ag-tag{font:600 10.5px/1 var(--font-ui);color:var(--success);background:color-mix(in srgb,var(--success) 14%,transparent);border-radius:4px;padding:3px 5px}
.ag-link{border:0;background:transparent;color:var(--accent-text);font:500 12.5px/1 var(--font-ui);padding:4px 6px;border-radius:6px;cursor:default;text-decoration:none}
.ag-link:hover{background:var(--accent-soft)}

/* working indicator */
.ag-working{display:flex;align-items:center;gap:10px;padding:2px 0 24px;font-size:12.5px}
.ag-shimmer{font-weight:500;background:linear-gradient(90deg,var(--text-faint) 0%,var(--text) 45%,var(--text-faint) 90%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:ag-shimmer 1.8s linear infinite}
@keyframes ag-shimmer{from{background-position:100% 0}to{background-position:-100% 0}}
.ag-working__time{color:var(--text-faint);font-variant-numeric:tabular-nums}
.ag-working__hint{margin-inline-start:auto;color:var(--text-faint);display:inline-flex;gap:6px;align-items:center}

/* composer */
.ag-dock{flex:none;padding:6px 0 14px;background:linear-gradient(to bottom,transparent,var(--bg) 18px)}
.ag-composer{position:relative;display:flex;flex-direction:column;gap:6px;padding-block: 12px 10px; padding-inline: 14px 12px;border-radius:18px;background:var(--bg-raised);box-shadow:inset 0 0 0 1px var(--border),var(--shadow-sm);transition:box-shadow var(--dur) var(--ease)}
.ag-composer:focus-within{box-shadow:inset 0 0 0 1px var(--accent-line),0 0 0 3px var(--accent-soft),var(--shadow-sm)}
.ag-composer.is-drop{box-shadow:inset 0 0 0 1.5px var(--accent),0 0 0 4px var(--accent-soft)}
.ag-composer textarea{display:block;width:100%;resize:none;border:0;outline:none;background:transparent;color:var(--text);font:14px/1.55 var(--font-ui);padding:0 2px;min-height:24px;max-height:220px;overflow-y:auto}
.ag-composer textarea::placeholder{color:var(--text-faint)}
.ag-controls{display:flex;align-items:center;gap:4px;margin-inline-start:-4px;min-width:0}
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
.ag-send--queue{margin-inline-end:6px}
.ag-send>span{display:flex;align-items:center;justify-content:center;width:100%;height:100%;line-height:0}
.ag-send svg{display:block}
.ag-queue{list-style:none;margin:0 0 6px;padding:0;display:flex;flex-direction:column;gap:4px}
.ag-queue__item{display:flex;align-items:center;gap:8px;padding-block: 5px 5px; padding-inline: 10px 6px;border-radius:8px;background:var(--bg-hover);font-size:12.5px;min-width:0}
.ag-queue__label{font-size:11.5px;font-weight:600;color:var(--text-faint);flex:none}
.ag-queue__text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text)}
.ag-editing{display:flex;align-items:center;gap:8px;padding-block: 4px 6px; padding-inline: 10px 6px;font-size:12px;color:var(--text-muted)}
.ag-editing__text{font-weight:600}
.ag-queue__item.is-editing{box-shadow:inset 0 0 0 1px var(--accent)}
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
.ag-tabs{display:flex;flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;gap:2px;padding:3px;margin:2px 2px 6px;border-radius:9px;background:var(--bg-sunken)}
.ag-tabs::-webkit-scrollbar{display:none}
.ag-tab{flex:1 0 auto;padding:0 9px;min-width:auto;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:26px;border:0;border-radius:7px;background:transparent;color:var(--text-muted);font:500 12px/1 var(--font-ui);cursor:default;white-space:nowrap}
.ag-tab.is-on{background:var(--bg-raised);color:var(--text);box-shadow:var(--shadow-sm)}
.ag-tab.is-off{opacity:.55}
.ag-effort{padding:4px 10px 8px}
.ag-switch{width:28px;height:16px;border-radius:8px;background:var(--bg-active);position:relative;flex:none;transition:background var(--dur) var(--ease)}
.ag-switch::after{content:"";position:absolute;top:2px;inset-inline-start:2px;width:12px;height:12px;border-radius:50%;background:#fff;box-shadow:var(--shadow-sm);transition:transform .16s var(--ease)}
.ag-switch.is-on{background:var(--accent)}
.ag-switch.is-on::after{transform:translateX(12px)}
.ag-suggest{position:absolute;inset-inline-start:8px;inset-inline-end:8px;bottom:calc(100% + 6px);z-index:25;max-height:260px;overflow:auto}
.ag-suggest__cmd{font:500 12.5px var(--font-mono);min-width:80px}
.ag-suggest__desc{font-size:12px;color:var(--text-faint);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-attachments{display:flex;gap:8px;flex-wrap:wrap}
.ag-attach{position:relative;width:56px;height:56px;border-radius:10px;overflow:hidden;box-shadow:inset 0 0 0 1px var(--border)}
.ag-attach img{width:100%;height:100%;object-fit:cover}
.ag-attach button{position:absolute;top:5px;inset-inline-end:5px;width:16px;height:16px;padding:0;display:grid;place-items:center;border:0;border-radius:50%;background:rgba(0,0,0,.62);box-shadow:0 0 0 1px rgba(255,255,255,.35);color:#fff;cursor:default;line-height:0}
.ag-attach button svg{display:block}
.ag-context{display:flex;align-items:center;gap:4px;padding:7px 4px 0;color:var(--text-faint);font-size:12px}
.ag-context__item{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 6px;border-radius:6px;border:0;background:transparent;color:inherit;font:inherit;white-space:nowrap}
.ag-context__btn{cursor:default}
.ag-context__btn:hover:not(:disabled){background:var(--bg-hover);color:var(--text)}
.ag-context__btn:disabled{opacity:.8}
.ag-context__hint{display:inline-flex;align-items:center;gap:5px}
.ag-context__hint .mln-kbd{margin-inline-start:6px}

/* welcome */
.ag-welcome{flex:1;min-height:0;overflow:auto;display:flex;justify-content:center;padding:0 24px}
.ag-welcome__inner{width:100%;max-width:700px;display:flex;flex-direction:column;gap:14px;padding:min(22vh,200px) 0 40px}
.ag-welcome__title{margin:0 0 8px;text-align:center;font:600 22px/1.25 var(--font-ui);letter-spacing:-.01em}
.ag-welcome .ag-composer{padding-block: 14px 10px; padding-inline: 16px 12px}
.ag-welcome .ag-composer textarea{min-height:48px}
.ag-recent{display:flex;flex-direction:column;gap:1px;margin-top:22px}
.ag-recent__label{font:600 11.5px/1 var(--font-ui);color:var(--text-faint);padding:0 8px 8px}
.ag-recent__row{gap:10px;min-height:34px}
.ag-recent__title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-recent__logo{width:22px;height:22px;flex:none;display:grid;place-items:center;border-radius:6px;background:var(--bg-raised);box-shadow:inset 0 0 0 .5px var(--border)}
.ag-recent__meta{display:inline-flex;align-items:center;gap:5px;color:var(--text-faint);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.ag-recent__sep{opacity:.7}
.ag-native__more{color:var(--text-muted);justify-content:flex-start;padding-inline-start:40px}
.ag-native__head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:8px}
.ag-native__head .ag-recent__label{padding-bottom:0}
.ag-native__scope button{height:24px;padding:0 10px}
.ag-native__search{display:flex;align-items:center;gap:7px;height:30px;margin:0 0 6px;padding-block: 0 0; padding-inline: 10px 6px;border-radius:8px;background:var(--bg-sunken);box-shadow:inset 0 0 0 1px var(--border-subtle);color:var(--text-faint);transition:box-shadow var(--dur) var(--ease)}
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
.ag-native__folder.is-hover{display:none}
.ag-recent__row:hover .ag-native__folder.is-hover,.ag-recent__row:focus-visible .ag-native__folder.is-hover{display:inline-flex}
.ag-native__folder svg{flex:none;align-self:center}
.ag-native__folder.is-gone .ag-native__path{text-decoration:line-through}
.ag-native__path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align: start}
.ag-native__warn{color:var(--danger)}
.ag-native__warn.is-soft{color:var(--warning)}
.ag-recent__row.is-blocked .ag-recent__title{color:var(--text-muted)}
.ag-native__confirm{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-block: 2px 6px; margin-inline: 40px 0;padding:8px 10px;border-radius:8px;background:var(--bg-raised);box-shadow:inset 0 0 0 1px var(--border-subtle);color:var(--text-muted);font-size:12px}
.ag-native__confirm>span{flex:1 1 220px}
.ag-native__go{height:26px}
.ag-native__err{margin-block: 2px 6px; margin-inline: 40px 0;color:var(--danger);font-size:12px}
.ag-native__empty{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 8px 4px;color:var(--text-faint);font-size:12px}
.ag-native__skel{display:flex;align-items:center;gap:10px;height:34px;padding:0 8px}
.ag-where{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:40%;padding:0 8px;height:22px;border-radius:6px;background:var(--bg-sunken);color:var(--text-muted);font-size:12px}
.ag-where svg{flex:none}
.ag-where__text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ag-recent__time{color:var(--text-faint);font-size:12px;font-variant-numeric:tabular-nums;min-width:56px;text-align: end;white-space:nowrap}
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
.ag-changes{position:relative;flex:0 0 min(46%,620px);min-width:300px;display:flex;flex-direction:column;border-inline-start:1px solid var(--border-subtle);background:var(--bg);animation:ag-slide .2s var(--ease)}
@keyframes ag-slide{from{opacity:0;transform:translateX(12px)}}
.ag-changes__title{font-weight:600}
.ag-turnchanges__about{display:flex;align-items:baseline;gap:8px;padding:8px 14px 2px;font-size:12px;color:var(--text-muted);min-width:0}
.ag-turnchanges__prompt{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ag-turnchanges__time{flex:none;color:var(--text-faint);font-size:11.5px}
.ag-turnchanges__note{padding:12px 8px;font-size:12px;color:var(--text-faint)}
.ag-changes__list{flex:1;min-height:0;overflow:auto;padding:6px}
.ag-changes__group{font:600 11.5px/1 var(--font-ui);color:var(--text-faint);padding:12px 8px 6px}
.ag-changes__row{gap:8px;font-size:12.5px}
.ag-changes .git-right__body{flex:1;min-height:0;overflow:auto}
.ag-changes__grip{position:absolute;inset-inline-start:-3px;top:0;bottom:0;width:6px;cursor:col-resize;z-index:5}
.ag-changes__grip:hover,.ag-changes__grip:active{background:linear-gradient(to right,transparent 2px,var(--accent) 2px,var(--accent) 4px,transparent 4px);opacity:.6}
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
@media (max-width:720px){.ag-changes{position:absolute;inset:0;min-width:0;z-index:40}.ag-context__hint{display:none}.ag-copy{inset-inline-end:-6px;top:-26px}}
`;
