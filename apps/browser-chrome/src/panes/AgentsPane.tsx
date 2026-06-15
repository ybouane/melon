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
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { useClient, useCoreEvent } from "@melon/client";
import type { AgentEvent, AgentRun, AgentRunId, AgentState, PlatformInfo } from "@melon/types";
import { paneParams } from "./util.js";
import { toolURL } from "../toolUrl.js";

marked.setOptions({ gfm: true, breaks: true });

// ── Platform brand logos (inline SVG) ──────────────────────────────────────────────────────────
const PLATFORM_LOGOS: Record<string, string> = {
  claude:
    '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="#D97757" d="M12 2.2l2.3 5.4 5.5 2.4-5.5 2.4L12 17.8l-2.3-5.4L4.2 10l5.5-2.4z"/></svg>',
  codex:
    '<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="10" fill="none" stroke="#10a37f" stroke-width="2"/><path fill="none" stroke="#10a37f" stroke-width="2" stroke-linecap="round" d="M8 10l-2.5 2L8 14M16 10l2.5 2L16 14"/></svg>',
  cursor:
    '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="#bbb" d="M5 3l13 7-5.5 1.8L11 18z"/></svg>',
  opencode:
    '<svg viewBox="0 0 24 24" width="20" height="20"><rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="#8a8aff" stroke-width="2"/><path fill="none" stroke="#8a8aff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M7 9l2.5 2.5L7 14M12 15h5"/></svg>',
};
function PlatformLogo({ id }: { id: string }): ReactNode {
  const svg = PLATFORM_LOGOS[id];
  if (!svg) return <span className="agent-logo-fallback">{id.slice(0, 1).toUpperCase()}</span>;
  return <span className="agent-logo" dangerouslySetInnerHTML={{ __html: svg }} />;
}

// ── State → visual language ──────────────────────────────────────────────────────────────────
const STATE_META: Record<AgentState, { label: string; glyph: string; color: string }> = {
  thinking: { label: "Thinking", glyph: "◐", color: "#f5b342" },
  running: { label: "Working", glyph: "◐", color: "#57c7ff" },
  waiting: { label: "Needs you", glyph: "◆", color: "#ff9f43" },
  done: { label: "Ready", glyph: "✓", color: "#5af78e" },
  error: { label: "Error", glyph: "✕", color: "#ff5c57" },
};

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

function buildItems(events: AgentEvent[], resolvedPerms: Set<string>): { items: Item[]; usage?: { i: number; o: number; cost?: number } } {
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
        const t = [...items].reverse().find((x) => x.kind === "tool" && x.id === e.id) as Extract<Item, { kind: "tool" }> | undefined;
        if (t) {
          t.result = e.result;
          t.isError = e.isError;
          t.done = true;
        }
        break;
      }
      case "permission_request":
        if (!resolvedPerms.has(e.id)) items.push({ kind: "perm", id: e.id, question: e.tool, options: Array.isArray(e.args) ? (e.args as string[]) : [] });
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
  const [draftPlatform, setDraftPlatform] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState<string>("");
  const [permMode, setPermMode] = useState<string>("default");
  // Claude backend: the official agent SDK by default; dash-p (the TUI scraper) is opt-in.
  const [backend, setBackend] = useState<"sdk" | "dashp">("sdk");

  const listEndRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<string[]>([]);
  const histIdxRef = useRef(-1);

  const refreshRuns = useCallback(() => {
    if (!spaceId) return;
    client.call("agents.list", { spaceId }).then(setRuns).catch(() => {});
  }, [client, spaceId]);

  useEffect(() => {
    client.call("agents.platforms", {}).then((p) => {
      setPlatforms(p);
      const firstAvail = p.find((x) => x.available) ?? p[0];
      if (firstAvail) {
        setDraftPlatform((cur) => cur ?? firstAvail.id);
        const m = firstAvail.models.find((x) => x.available) ?? firstAvail.models[0];
        if (m) setDraftModel((cur) => cur || m.id);
      }
    }).catch(() => {});
    refreshRuns();
  }, [client, refreshRuns]);

  useCoreEvent("agent.updated", () => refreshRuns());
  useCoreEvent("agent.event", (p) => {
    setEventsByRun((m) => ({ ...m, [p.runId]: [...(m[p.runId] ?? []), p.event] }));
  });

  // Load transcript history when switching to a session we haven't streamed yet.
  useEffect(() => {
    if (!activeRun) return;
    if (eventsByRun[activeRun]) return;
    client.call("agents.history", { runId: activeRun }).then((evs) => {
      setEventsByRun((m) => (m[activeRun] ? m : { ...m, [activeRun]: evs }));
    }).catch(() => {});
  }, [client, activeRun, eventsByRun]);

  const current = activeRun ? runs.find((r) => r.id === activeRun) ?? null : null;
  const events = activeRun ? eventsByRun[activeRun] ?? [] : [];
  const { items, usage } = useMemo(() => buildItems(events, resolved), [events, resolved]);
  const state: AgentState = current?.state ?? "done";
  const busy = state === "thinking" || state === "running";

  useEffect(() => { listEndRef.current?.scrollIntoView({ behavior: "smooth" }); }, [items.length, activeRun]);

  // Reflect session state in the tab title + favicon.
  useEffect(() => {
    if (creating || !current) {
      document.title = "Agent";
      return;
    }
    const meta = STATE_META[state];
    document.title = `${meta.glyph} ${current.title || "Agent"}`;
    let link = document.querySelector<HTMLLinkElement>("link#agent-favicon");
    if (!link) {
      link = document.createElement("link");
      link.id = "agent-favicon";
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = faviconFor(state);
  }, [creating, current, state]);

  const startSession = async (firstPrompt: string) => {
    if (!spaceId || !draftPlatform || !draftModel || !firstPrompt.trim()) return;
    const run = await client.call("agents.start", {
      spaceId,
      model: draftModel,
      request: { cwd: ".", prompt: firstPrompt, extra: { permissionMode: permMode, backend } },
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
    if (!text) return;
    if (creating || !activeRun) {
      void startSession(text);
      return;
    }
    historyRef.current.unshift(text);
    histIdxRef.current = -1;
    void client.call("agents.sendMessage", { runId: activeRun, text }).catch(() => {});
    setComposer("");
  };

  const stop = () => { if (activeRun) void client.call("agents.interrupt", { runId: activeRun }).catch(() => {}); };

  const respond = (id: string, allow: boolean) => {
    if (!activeRun) return;
    void client.call("agents.permission", { runId: activeRun, requestId: id, decision: allow ? { decision: "allow" } : { decision: "deny" } }).catch(() => {});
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
      setComposer(histIdxRef.current < 0 ? "" : historyRef.current[histIdxRef.current] ?? "");
    }
  };

  // Autogrow the textarea.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "0px";
    ta.style.height = Math.min(ta.scrollHeight, 180) + "px";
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

  if (!spaceId) return <div className="agent"><div className="agent-empty">Agents run in a folder-backed Space.</div><style>{CSS}</style></div>;

  const activePlatform = platforms.find((p) => p.id === (current?.adapter ?? draftPlatform));
  const models = activePlatform?.models ?? [];

  return (
    <div className="agent">
      {/* Main column — the TAB itself IS the session (no session rail). */}
      <main className="agent-main">
        {!creating && current && (
          <header className="agent-head">
            <PlatformLogo id={current.adapter} />
            <span className="agent-head-title">{current.title || activePlatform?.label || "Agent"}</span>
            <span className="agent-head-state" style={{ color: STATE_META[state].color }}>
              {busy ? <span className="spin">◐</span> : STATE_META[state].glyph} {STATE_META[state].label}
            </span>
            <span style={{ flex: 1 }} />
            <ContextMeter usage={usage} window={activePlatform?.contextWindow ?? 200_000} />
            <button className="agent-head-btn" title="Compact the conversation to free up context"
              onClick={() => { if (activeRun) { void client.call("agents.sendMessage", { runId: activeRun, text: "/compact" }).catch(() => {}); } }}>
              Compact
            </button>
            <button className="agent-head-btn" title="Start a new session in this tab"
              onClick={() => { setCreating(true); setActiveRun(null); }}>＋ New</button>
          </header>
        )}
        {creating ? (
          <NewSession
            platforms={platforms}
            draftPlatform={draftPlatform}
            setDraftPlatform={(p) => { setDraftPlatform(p); const pl = platforms.find((x) => x.id === p); const m = pl?.models.find((x) => x.available) ?? pl?.models[0]; if (m) setDraftModel(m.id); }}
            draftModel={draftModel}
            setDraftModel={setDraftModel}
            backend={backend}
            setBackend={setBackend}
            recent={runs}
            onContinue={(id) => { setActiveRun(id); setCreating(false); }}
            spaceId={spaceId}
            onRecheck={() => client.call("agents.platforms", {}).then(setPlatforms).catch(() => {})}
          />
        ) : (
          <div className="agent-log">
            {items.length === 0 && <div className="agent-empty">Send a message to {activePlatform?.label ?? "the agent"}.</div>}
            {items.map((it, i) => <Row key={i} item={it} onRespond={respond} />)}
            {busy && <div className="agent-typing"><span className="spin">◐</span> {STATE_META[state].label}…</div>}
            <div ref={listEndRef} />
          </div>
        )}

        {/* Composer */}
        <div className="agent-composer">
          <textarea
            ref={taRef}
            value={composer}
            onChange={(e) => setComposer(e.target.value)}
            onKeyDown={onComposerKey}
            placeholder={creating ? `Describe a task for ${platforms.find((p) => p.id === draftPlatform)?.label ?? "the agent"}…  (↑ for history)` : "Reply…  (Enter to send · Shift+Enter newline · ↑ history)"}
            rows={1}
          />
          <div className="agent-footer">
            <div className="agent-controls">
              <label className="agent-pill">
                <span className="agent-pill-k">Mode</span>
                <select value={permMode} onChange={(e) => changePerm(e.target.value)}>
                  <option value="plan">Plan</option>
                  <option value="default">Ask</option>
                  <option value="acceptEdits">Accept edits</option>
                  <option value="bypassPermissions">Full access</option>
                </select>
              </label>
              <label className="agent-pill">
                <span className="agent-pill-k">Model</span>
                <select value={creating ? draftModel : current?.model ?? draftModel} onChange={(e) => changeModel(e.target.value)}>
                  {models.map((m) => <option key={m.id} value={m.id} disabled={!m.available}>{m.label}{m.available ? "" : " — n/a"}</option>)}
                </select>
              </label>
              {usage && <span className="agent-usage" title="tokens in / out">↑{usage.i.toLocaleString()} ↓{usage.o.toLocaleString()}</span>}
            </div>
            {busy ? (
              <button className="agent-send stop" onClick={stop}>■ Stop</button>
            ) : (
              <button className="agent-send" onClick={send} disabled={!composer.trim()}>{creating ? "Start ▸" : "Send ▸"}</button>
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
    <span className={`agent-ctx ${pct >= 80 ? "warn" : ""}`} title={`~${usage.i.toLocaleString()} / ${win.toLocaleString()} context tokens — Compact to free space`}>
      <span className="agent-ctx-bar"><span className="agent-ctx-fill" style={{ width: `${pct}%` }} /></span>
      {pct}%
    </span>
  );
}

function NewSession(props: {
  platforms: PlatformInfo[];
  draftPlatform: string | null;
  setDraftPlatform: (p: string) => void;
  draftModel: string;
  setDraftModel: (m: string) => void;
  backend: "sdk" | "dashp";
  setBackend: (b: "sdk" | "dashp") => void;
  recent: AgentRun[];
  onContinue: (id: AgentRunId) => void;
  spaceId?: string;
  onRecheck: () => void;
}): ReactNode {
  const pl = props.platforms.find((p) => p.id === props.draftPlatform);
  const runInTerminal = (command: string) => {
    window.open(toolURL("terminal", props.spaceId ? { spaceId: props.spaceId, command } : { command }), "_blank");
  };
  return (
    <div className="agent-new-flow">
      <div className="agent-new-head">
        <div className="agent-new-title">New agent session</div>
        <div className="agent-new-sub">Pick a platform — it's fixed for the session. You can change the model anytime.</div>
      </div>

      {props.recent.length > 0 && (
        <div className="agent-continue">
          <div className="agent-pill-k">Continue a session</div>
          <div className="agent-continue-row">
            {props.recent.slice(0, 6).map((r) => {
              const m = STATE_META[r.state];
              return (
                <button key={r.id} className="agent-continue-card" onClick={() => props.onContinue(r.id)}>
                  <PlatformLogo id={r.adapter} />
                  <span className="agent-continue-title">{r.title || r.adapter}</span>
                  <span className="dot" style={{ color: m.color }}>{r.state === "thinking" || r.state === "running" ? <span className="spin">◐</span> : m.glyph}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="agent-platforms">
        {props.platforms.map((p) => (
          <button key={p.id} className={`agent-platform ${props.draftPlatform === p.id ? "on" : ""} ${p.available ? "" : "off"}`} onClick={() => props.setDraftPlatform(p.id)}>
            <PlatformLogo id={p.id} />
            <span className="agent-platform-name">{p.label}</span>
            <span className="agent-platform-meta">{p.available ? `${p.models.length} model${p.models.length === 1 ? "" : "s"}` : "not installed"}</span>
          </button>
        ))}
      </div>

      {pl && !pl.available && (
        <div className="agent-onboard">
          <div className="agent-onboard-title">Set up {pl.label}</div>
          {pl.installHint && (
            <div className="agent-onboard-row">
              <code className="agent-onboard-cmd">{pl.installHint}</code>
              <button className="agent-onboard-btn" onClick={() => runInTerminal(pl.installHint!)}>Install in Terminal</button>
              <button className="agent-onboard-btn ghost" onClick={() => navigator.clipboard.writeText(pl.installHint!)}>Copy</button>
            </div>
          )}
          {pl.auth === "oauth" && pl.authHint && (
            <div className="agent-onboard-row">
              <span className="agent-onboard-note">Then sign in:</span>
              <button className="agent-onboard-btn" onClick={() => runInTerminal(pl.authHint!)}>Authenticate</button>
            </div>
          )}
          {pl.auth === "apikey" && (
            <div className="agent-onboard-row">
              <span className="agent-onboard-note">Needs an API key{pl.apiKeyEnv ? ` (${pl.apiKeyEnv})` : ""}. Run its login:</span>
              {pl.authHint && <button className="agent-onboard-btn" onClick={() => runInTerminal(pl.authHint!)}>Sign in</button>}
            </div>
          )}
          <div className="agent-onboard-row">
            <button className="agent-onboard-btn ghost" onClick={props.onRecheck}>Re-check</button>
            {pl.docsUrl && <a className="agent-onboard-link" href={pl.docsUrl} target="_blank" rel="noreferrer">Docs ↗</a>}
          </div>
        </div>
      )}

      {pl && pl.available && (
        <div className="agent-model-row">
          <span className="agent-pill-k">Model</span>
          <select value={props.draftModel} onChange={(e) => props.setDraftModel(e.target.value)}>
            {pl.models.map((m) => <option key={m.id} value={m.id} disabled={!m.available}>{m.label}{m.available ? "" : " — n/a"}</option>)}
          </select>
        </div>
      )}
      {props.draftPlatform === "claude" && pl?.available && (
        <div className="agent-backend">
          <span className="agent-pill-k">Engine</span>
          <div className="agent-seg">
            <button className={props.backend === "sdk" ? "on" : ""} onClick={() => props.setBackend("sdk")}>Official SDK</button>
            <button className={props.backend === "dashp" ? "on" : ""} onClick={() => props.setBackend("dashp")}>dash-p</button>
          </div>
          <span className="agent-backend-note">{props.backend === "sdk" ? "Anthropic's claude-agent-sdk (robust JSON stream)" : "Drives the claude TUI via @ybouane/dash-p"}</span>
        </div>
      )}
    </div>
  );
}

function Row(props: { item: Item; onRespond: (id: string, allow: boolean) => void }): ReactNode {
  const it = props.item;
  if (it.kind === "msg") {
    if (it.role === "system") return <div className="agent-system">{it.text}</div>;
    return (
      <div className={`agent-msg ${it.role}`}>
        <div className="agent-msg-role">{it.role === "user" ? "You" : "Agent"}</div>
        <div className="agent-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(it.text) }} />
        {it.streaming && <span className="agent-cursor" />}
      </div>
    );
  }
  if (it.kind === "tool") return <ToolCard item={it} />;
  // permission
  return (
    <div className="agent-perm">
      <div className="agent-perm-q">{it.question || "Allow this action?"}</div>
      <div className="agent-perm-actions">
        <button className="agent-allow" onClick={() => props.onRespond(it.id, true)}>Allow</button>
        <button className="agent-deny" onClick={() => props.onRespond(it.id, false)}>Deny</button>
      </div>
    </div>
  );
}

function ToolCard(props: { item: Extract<Item, { kind: "tool" }> }): ReactNode {
  const it = props.item;
  const [open, setOpen] = useState(false);
  const resultText = it.result == null ? "" : typeof it.result === "string" ? it.result : (() => { try { return JSON.stringify(it.result, null, 2); } catch { return String(it.result); } })();
  return (
    <div className={`agent-tool ${it.isError ? "err" : ""}`}>
      <button className="agent-tool-head" onClick={() => setOpen((o) => !o)}>
        <span className="agent-tool-stat">{it.done ? (it.isError ? "✕" : "✓") : <span className="spin">◐</span>}</span>
        <span className="agent-tool-name">{it.tool}</span>
        <span className="agent-tool-prev">{previewArgs(it.args)}</span>
        <span className="agent-tool-caret">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="agent-tool-body">
          {it.args != null && <pre className="agent-code">{typeof it.args === "string" ? it.args : JSON.stringify(it.args, null, 2)}</pre>}
          {it.done && resultText && <pre className="agent-code result">{resultText.slice(0, 4000)}</pre>}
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
.agent-main{flex:1;display:flex;flex-direction:column;min-width:0}
.agent-log{flex:1;overflow:auto;padding:18px 20px;display:flex;flex-direction:column;gap:14px}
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
.agent-composer{border-top:1px solid var(--border-subtle,#26272b);padding:10px 12px;background:var(--bg,#191a1d)}
.agent-composer textarea{width:100%;resize:none;background:var(--bg-raised,#232327);border:1px solid var(--border,#34353a);border-radius:11px;color:var(--text,#e6e7ea);padding:10px 12px;font:inherit;font-size:13px;line-height:1.5;outline:none;box-sizing:border-box}
.agent-composer textarea:focus{border-color:#3f6fb0}
.agent-footer{display:flex;align-items:center;gap:10px;margin-top:8px}
.agent-controls{display:flex;align-items:center;gap:8px;flex:1;flex-wrap:wrap}
.agent-pill{display:flex;align-items:center;gap:5px;background:var(--bg-raised,#232327);border:1px solid var(--border,#313238);border-radius:8px;padding:2px 4px 2px 8px}
.agent-pill-k{font-size:10.5px;color:var(--text-faint,#83848a);text-transform:uppercase;letter-spacing:.04em;font-weight:700}
.agent-pill select,.agent-model-row select{background:transparent;border:0;color:var(--text,#e6e7ea);font:inherit;font-size:12px;outline:none;cursor:pointer;padding:3px}
.agent-pill select option,.agent-model-row select option{background:#232327}
.agent-usage{font-size:11px;color:var(--text-faint,#83848a)}
.agent-send{padding:8px 18px;border-radius:9px;border:1px solid #3a6fb5;background:#3a6fb5;color:#fff;font-weight:700;cursor:pointer;font-size:12.5px}
.agent-send:hover{background:#4279c4}
.agent-send:disabled{opacity:.45;cursor:default}
.agent-send.stop{background:#5a2d2d;border-color:#7a3a3a}
.agent-new-flow{flex:1;overflow:auto;padding:34px 28px;display:flex;flex-direction:column;gap:20px}
.agent-new-title{font-size:18px;font-weight:700}
.agent-new-sub{color:var(--text-faint,#8a8b90);font-size:12.5px;margin-top:4px}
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
`;
