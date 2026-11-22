/**
 * Agents module — integrates existing agent tools (Claude/Codex/OpenCode) and normalizes
 * their status (PLAN.md §7). Melon does NOT orchestrate; it runs a tool per-Space with
 * the working dir pre-set to the Space's folder, persists the transcript as JSONL, and turns
 * the normalized AgentEvent stream into bus events that drive badges + Activity (§13).
 */
import { createWriteStream, mkdirSync, writeFileSync, type WriteStream } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  availableModels,
  availablePlatforms,
  createAdapter,
  detectModels,
  imageMime,
  MODELS,
  quickAuth,
  findNativeSessions,
  inRoots,
  matchesQuery,
  readNativeHistory,
  scanNativeSessions,
  shortenHome,
  sourceLabel,
  type NativeSession,
  redactSecrets,
  RemoteClaudeAdapter,
  RemoteCodexAdapter,
  resolveModel,
} from "@melon/agent-adapters";
import { RpcError } from "@melon/rpc-protocol";
import { asAgentRunId, type AgentAdapter, type AgentEvent, type AgentRun, type NativeSessionInfo, type PlanLimit } from "@melon/types";
import type { CoreContext } from "../ctx.js";
import { computeSnapshot } from "./activity.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { agentEnvSecrets, allSecrets } from "../secrets-store.js";
import { AgentStore } from "../remote/agentStore.js";
import { sshBin } from "../remote/ssh.js";
import { sshAuthArgs, sshEnv } from "../remote/sshAuth.js";
import { logDebug, logWarn } from "../log.js";
import { diffSince, isPinned, pinTree, restoreTree, snapshotTree } from "./checkpoint.js";
import { mirrorRemoteSessions } from "./nativeRemote.js";

/** A provider's own session id (Claude's UUID, Codex's thread id): never a path. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `agents.searchSessions` params, checked: they come from a web tool or a remote device. */
export function searchParams(p: unknown): { scope: "space" | "all"; query: string; offset: number; limit: number } {
  const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
  const bad = (m: string) => new RpcError("invalid_params", m);
  if (o.scope !== undefined && o.scope !== "space" && o.scope !== "all") throw bad('scope must be "space" or "all".');
  if (o.query !== undefined && (typeof o.query !== "string" || o.query.length > 200)) throw bad("query must be text of at most 200 characters.");
  const int = (v: unknown, name: string, min: number, max: number, dflt: number) => {
    if (v === undefined) return dflt;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw bad(`${name} must be a whole number from ${min} to ${max}.`);
    return v;
  };
  return {
    scope: (o.scope as "space" | "all" | undefined) ?? "space",
    query: ((o.query as string | undefined) ?? "").trim(),
    offset: int(o.offset, "offset", 0, 100_000, 0),
    limit: int(o.limit, "limit", 1, 100, 30),
  };
}

/** `agents.importSession` params, checked. */
export function importParams(p: unknown): { provider: "claude" | "codex"; sessionId: string; scope: "space" | "all"; inSpaceFolder: boolean } {
  const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
  const bad = (m: string) => new RpcError("invalid_params", m);
  if (o.provider !== "claude" && o.provider !== "codex") throw bad('provider must be "claude" or "codex".');
  if (typeof o.sessionId !== "string" || !SESSION_ID.test(o.sessionId)) throw bad("sessionId isn't a session id.");
  if (o.scope !== undefined && o.scope !== "space" && o.scope !== "all") throw bad('scope must be "space" or "all".');
  if (o.inSpaceFolder !== undefined && typeof o.inSpaceFolder !== "boolean") throw bad("inSpaceFolder must be true or false.");
  return { provider: o.provider, sessionId: o.sessionId, scope: (o.scope as "space" | "all" | undefined) ?? "space", inSpaceFolder: o.inSpaceFolder === true };
}

export const agentsModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const runs = ctx.runtime.agentRuns; // shared with the activity module
  const instances = new Map<string, AgentAdapter>();
  const transcripts = new Map<string, WriteStream>();
  const db = ctx.getDb();
  const store = db ? new AgentStore(db) : null; // durable sessions + sequenced event log (survives Core restarts)
  const providerSessions = new Map<string, string>();
  /** Runs whose provider process is shutting down, until it has exited. */
  const retiring = new Map<string, Promise<void>>();

  /** Append to the transcript + the durable sequenced log; returns the event's sequence number (0 if no store). */
  function persist(runId: string, event: AgentEvent): number {
    const stream = transcripts.get(runId);
    stream?.write(JSON.stringify({ ts: Date.now(), ...event }) + "\n");
    let seq = 0;
    try {
      seq = store?.appendEvent(runId, event) ?? 0;
    } catch (e) {
      logWarn("agents", `durable event log failed for run ${runId} (live stream unaffected)`, e);
    }
    return seq;
  }
  const emit = (runId: string, event: AgentEvent): void => {
    event = { ...storeImages(runId, event), at: event.at ?? Date.now() };
    const seq = persist(runId, event);
    ctx.bus.emit("agent.event", { runId, event, ...(seq ? { seq } : {}) });
  };
  // Streamed text arrives token by token; persisting and broadcasting each one floods the SQLite log and every
  // connected client. Coalesce deltas for ~40ms (and always flush before any other event so order is preserved).
  const deltaBuf = new Map<string, { t: "delta" | "thinking_delta"; text: string; at: number; timer: ReturnType<typeof setTimeout> }>();
  const flushDelta = (runId: string): void => {
    const b = deltaBuf.get(runId);
    if (!b) return;
    clearTimeout(b.timer);
    deltaBuf.delete(runId);
    emit(runId, { t: b.t, text: b.text, at: b.at });
  };
  // Images a tool returned are files beside the run, not base64 in the log: the event keeps a `ref` (agents.media).
  const mediaDir = (runId: string): string => join(ctx.config.home, "agent-media", runId.replace(/[^\w-]/g, "_"));
  let mediaSeq = 0;
  const storeImages = (runId: string, event: AgentEvent): AgentEvent => {
    if (event.t !== "tool_result" || !event.images?.some((i) => i.data)) return event;
    const images = event.images.map((img) => {
      if (!img.data) return img;
      const ref = `${Date.now()}-${++mediaSeq}.${(img.mime.split("/")[1] ?? "png").replace(/[^a-z0-9]/gi, "")}`;
      try {
        mkdirSync(mediaDir(runId), { recursive: true });
        writeFileSync(join(mediaDir(runId), ref), Buffer.from(img.data, "base64"));
        return { mime: img.mime, ref };
      } catch (e) {
        logWarn("agents", `could not store an image from run ${runId}`, e);
        return { mime: img.mime };
      }
    });
    return { ...event, images };
  };
  // Stored secret values, so a provider error that echoes one never reaches the transcript or the UI.
  let secretCache: { at: number; values: string[] } | null = null;
  const secretValues = (): string[] => {
    if (!secretCache || Date.now() - secretCache.at > 30_000) {
      secretCache = { at: Date.now(), values: Object.values(allSecrets(ctx.config.home)) };
    }
    return secretCache.values;
  };
  // Usage limits the providers reported, so the platform list can say "limited until …" (T3 steers new threads away).
  const limits = new Map<string, { window?: string; resetsAt?: number }>();
  // The subscription's usage windows as last reported, per provider and machine ("claude", "claude@host"), so a new or
  // idle session can show them before it runs a turn. Accounts are per machine, so an SSH host keeps its own.
  const planLimits = new Map<string, Map<string, PlanLimit>>();
  const notePlanLimit = (key: string, e: Extract<AgentEvent, { t: "rate_limit" }>): void => {
    if (!e.window || typeof e.utilization !== "number") return;
    const m = planLimits.get(key) ?? new Map<string, PlanLimit>();
    m.set(e.window, { window: e.window, used: e.utilization, status: e.status, at: Date.now(), ...(e.resetsAt ? { resetsAt: e.resetsAt } : {}) });
    planLimits.set(key, m);
  };
  /** Windows still current: one past its reset no longer says how much is used. */
  const currentPlanLimits = (key: string): PlanLimit[] | undefined => {
    const now = Date.now();
    const list = [...(planLimits.get(key)?.values() ?? [])].filter((l) => !l.resetsAt || l.resetsAt > now);
    return list.length ? list : undefined;
  };

  const publish = (runId: string, event: AgentEvent): void => {
    if (event.t === "message" && event.role === "system") event = { ...event, text: redactSecrets(event.text, secretValues()) };
    if (event.t === "delta" || event.t === "thinking_delta") {
      const b = deltaBuf.get(runId);
      if (b && b.t === event.t) b.text += event.text;
      else {
        flushDelta(runId);
        deltaBuf.set(runId, { t: event.t, text: event.text, at: Date.now(), timer: setTimeout(() => flushDelta(runId), 40) });
      }
      return;
    }
    flushDelta(runId);
    emit(runId, event);
  };

  /** The adapter for a run: on a plain-SSH Space the provider CLI runs ON the host (same protocol as local). */
  const adapterFor = (harness: string, remote: { host: string; path: string } | null): AgentAdapter => {
    if (!remote) return createAdapter(harness as never);
    const auth = { args: () => sshAuthArgs(remote.host), env: () => sshEnv(remote.host) };
    if (harness === "claude") return new RemoteClaudeAdapter(remote.host, remote.path, auth);
    if (harness === "codex") return new RemoteCodexAdapter(remote.host, remote.path, auth);
    throw new Error(`${harness} can't run on a remote host yet. Pick a Claude or GPT model for this Space.`);
  };

  /** Which provider CLIs a plain-SSH host has (cached a minute per host): the agent runs there, not here. */
  const hostProbe = new Map<string, { at: number; p: Promise<Record<string, string | null>> }>();
  const probeHost = (host: string, force: boolean): Promise<Record<string, string | null>> => {
    const hit = hostProbe.get(host);
    if (hit && !force && Date.now() - hit.at < 60_000) return hit.p;
    const p = new Promise<Record<string, string | null>>((resolve) => {
      const script = "for b in claude codex; do printf '%s=' $b; command -v $b >/dev/null 2>&1 && $b --version 2>/dev/null | head -1 || echo; done";
      execFile(sshBin(), [...sshAuthArgs(host), "-o", "ConnectTimeout=10", host, `bash -lc ${JSON.stringify(script)}`], { timeout: 25_000, env: sshEnv(host) }, (err, out) => {
        const res: Record<string, string | null> = {};
        for (const line of String(out ?? "").split("\n")) {
          const m = /^(claude|codex)=(.*)$/.exec(line.trim());
          if (m) res[m[1]!] = m[2]!.trim() || null;
        }
        if (err && !Object.keys(res).length) res.error = (err as Error).message;
        resolve(res);
      });
    });
    hostProbe.set(host, { at: Date.now(), p });
    return p;
  };

  /** "Usage limit reached until …" on a platform the provider reported as rate-limited. */
  const withLimits = (list: Awaited<ReturnType<typeof availablePlatforms>>) =>
    list.map((p0) => {
      const plan = currentPlanLimits(p0.id);
      const p = plan ? { ...p0, planLimits: plan } : p0;
      const lim = limits.get(p.id);
      if (!lim || !p.health || (lim.resetsAt && lim.resetsAt < Date.now())) return p;
      const when = lim.resetsAt ? ` until ${new Date(lim.resetsAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "";
      return { ...p, health: { ...p.health, status: "warning" as const, message: `Usage limit reached${lim.window ? ` (${lim.window.replace(/_/g, " ")})` : ""}${when}.` } };
    });

  const AUTH_RE =
    /(unauthori[sz]ed|not logged in|please (run )?.*login|\/login|authentication|invalid (api )?key|credential|token (has )?expired|401|403)/i;

  /** A Space's folder as saved and as the system resolves it: the CLIs record the resolved path (/private/tmp, not /tmp). */
  async function spaceRoots(root: string | undefined): Promise<string[]> {
    if (!root) return [];
    const real = await realpath(root).catch(() => root);
    return [...new Set([root, real])];
  }
  const mirrors = new Map<string, { at: number; p: ReturnType<typeof mirrorRemoteSessions> }>();
  interface SessionScope {
    roots: string[];
    exact: boolean;
    env?: NodeJS.ProcessEnv;
    /** The home folder of the machine the sessions are on (paths are shown as "~/…" against it). */
    home?: string;
    /** The Space's own folder as that machine spells it. */
    spaceDir: string;
    /** On a plain-SSH host (read from a mirror): its folders can't be checked from here. */
    remote: boolean;
  }
  /** Where a Space's sessions come from. A Space with no folder of its own works in the home folder, and the home
   *  folder holds every project on the machine: only sessions run in it directly belong to that Space. */
  async function sessionScope(
    space: Awaited<ReturnType<typeof ctx.requireSpace>>,
    all = false,
  ): Promise<SessionScope> {
    const host = space.folder?.ssh;
    if (host) {
      // A plain-SSH host keeps them in its own home: mirror this folder's candidates (or every folder's, capped), then
      // scan the mirror.
      const path = space.folder?.path ?? "~";
      const exact = path === "~" || path === "~/" || /^\/(home|Users)\/[^/]+\/?$/.test(path) || path === "/root";
      const key = `${host}\0${path}${all ? "\0all" : ""}`;
      let hit = mirrors.get(key);
      if (!hit || Date.now() - hit.at > (all ? 120_000 : 15_000)) {
        hit = { at: Date.now(), p: mirrorRemoteSessions(ctx.config.home, host, path, exact, all) };
        mirrors.set(key, hit);
        hit.p.catch(() => mirrors.delete(key));
      }
      const m = await hit.p;
      return { roots: [m.root], exact, env: { ...process.env, ...m.env }, home: m.home, spaceDir: m.root, remote: true };
    }
    const root = ctx.spaceRoot(space);
    const home = homedir().replace(/\/+$/, "");
    const exact = !space.folder?.path || root.replace(/\/+$/, "") === home;
    return { roots: await spaceRoots(root), exact, home, spaceDir: root, remote: false };
  }

  /** Native session id → the Melon session linked to it (picked up, or started in Melon) and its Space. */
  function linkedSessions(): Map<string, { runId: string; spaceId: AgentRun["spaceId"] }> {
    const linked = new Map<string, { runId: string; spaceId: AgentRun["spaceId"] }>();
    for (const [runId, prov] of providerSessions) {
      const r = runs.get(runId);
      if (r) linked.set(prov, { runId, spaceId: r.spaceId });
    }
    for (const r of runs.values()) if (r.imported) linked.set(r.imported.sessionId, { runId: r.id, spaceId: r.spaceId });
    return linked;
  }

  const isDir = (p: string) => stat(p).then((st) => st.isDirectory(), () => false);

  /** A listed session as the agent tool shows it: where it ran (short), whether that's this Space's folder, whether the
   *  folder still exists (this machine only), and the other Space it's already open in. */
  async function sessionInfo(s: NativeSession, sc: SessionScope, spaceId: string, linked: Map<string, { runId: string; spaceId: AgentRun["spaceId"] }>, spaceNames: () => Promise<Map<string, string>>): Promise<NativeSessionInfo> {
    const { path: _path, source, ...rest } = s;
    const link = linked.get(s.sessionId);
    const inSpace = sc.roots.length > 0 && inRoots(s.cwd, sc.roots, sc.exact);
    return {
      ...rest,
      sourceLabel: sourceLabel(s.provider, source),
      folder: shortenHome(s.cwd, sc.home),
      inSpace,
      ...(!sc.remote && !(await isDir(s.cwd)) ? { missing: true } : {}),
      ...(link && link.spaceId !== spaceId ? { openIn: (await spaceNames()).get(link.spaceId) ?? "another Space" } : {}),
      ...(link && link.spaceId === spaceId ? { runId: asAgentRunId(link.runId) } : {}),
    };
  }

  function update(run: AgentRun): void {
    runs.set(run.id, run);
    try {
      store?.upsertRun(run, providerSessions.get(run.id));
    } catch (e) {
      logWarn("agents", `could not persist run ${run.id}`, e);
    }
    ctx.bus.emit("agent.updated", { run });
    ctx.bus.emit("activity.updated", { snapshot: snapshot() });
    recordBusy();
  }

  /** How many turns are in flight, on disk for `melon-service status`: a client updating this host waits for zero
   *  before restarting the Core, so an update never cuts an agent off mid-turn. */
  let busyRecorded = -1;
  function recordBusy(): void {
    const n = [...runs.values()].filter((r) => BUSY.has(r.state)).length;
    if (n === busyRecorded) return;
    busyRecorded = n;
    try {
      mkdirSync(join(ctx.config.home, "environment"), { recursive: true });
      writeFileSync(join(ctx.config.home, "environment", "busy.json"), JSON.stringify({ turns: n, at: Date.now(), pid: process.pid }));
    } catch {
      /* best effort */
    }
  }

  function snapshot() {
    return computeSnapshot(ctx);
  }

  const BUSY = new Set(["thinking", "running", "waiting"]);

  /** Hand a follow-up to the live session now, recording it in the conversation at the moment it is delivered. */
  function deliver(run: AgentRun, instance: AgentAdapter, text: string, steer = false): void {
    const runId = run.id as string;
    publish(runId, { t: "message", role: "user", text });
    if (steer && instance.steer) instance.steer(text);
    else {
      instance.send!(text);
      run.turnStartedAt = Date.now();
    }
    run.state = "running";
    update(run);
  }

  /** A turn ended: send the oldest queued follow-up, if any. */
  function drainQueue(run: AgentRun): void {
    const instance = instances.get(run.id as string);
    const next = run.queued?.[0];
    if (!instance?.send || !next) return;
    run.queued = run.queued!.slice(1);
    if (!run.queued.length) delete run.queued;
    deliver(run, instance, next.text);
  }

  /** Run the normalized event stream in the background (shared by start + resume). The Core owns this loop:
   *  clients attach/detach freely and the agent keeps running. */
  function drive(
    run: AgentRun,
    instance: AgentAdapter,
    req: Parameters<AgentAdapter["start"]>[0],
    spaceId: string,
  ): void {
    const runId = run.id as string;
    // Turn checkpoint: snapshot when a turn starts, publish the diff when it ends (local folders only).
    let before: Promise<string | null> | null = null;
    const local = !req.extra?.["ssh"]; // a remote cwd isn't on this machine
    const endTurn = async (): Promise<void> => {
      const base = before;
      before = null;
      if (!base) return;
      const tree = await base;
      if (!tree) return;
      const diff = await diffSince(run.cwd, tree);
      if (diff) {
        await pinTree(run.cwd, runId, tree);
        publish(runId, { t: "diff", diff, checkpoint: tree });
      }
    };
    void (async () => {
      try {
        for await (const event of instance.start(req)) {
          if (event.t === "status" && local) {
            if (event.state === "thinking" && !before) before = snapshotTree(run.cwd);
            else if (event.state === "done") await endTurn();
            // A failed turn shows as failed at once; its diff (a git walk) follows when ready.
            else if (event.state === "error") void endTurn().catch(() => {});
          }
          if (event.t === "rate_limit") {
            notePlanLimit(local ? run.adapter : `${run.adapter}@${String(req.extra?.["ssh"])}`, event);
            const lim = limits.get(run.adapter);
            if (event.status === "rejected") limits.set(run.adapter, { window: event.window, resetsAt: event.resetsAt });
            else if (!lim || !event.window || lim.window === event.window) limits.delete(run.adapter);
          }
          publish(runId, event);
          if (event.t === "session") {
            providerSessions.set(runId, event.sessionId);
            update(run);
          } else if (event.t === "status") {
            run.state = event.state;
            // "done" here means the TURN finished; a multi-turn session stays alive (the favicon
            // shows ready). endedAt is stamped only when the stream truly closes (finally) or errors.
            if (event.state === "error") run.endedAt = Date.now();
            update(run);
            if (event.state === "done") drainQueue(run);
          } else if (event.t === "permission_request" || event.t === "question") {
            run.state = "waiting";
            update(run);
          } else if (event.t === "usage") {
            run.usage = {
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
              costUsd: event.costUsd,
            };
            update(run);
          }
        }
      } catch (err) {
        run.state = "error";
        run.endedAt = Date.now();
        update(run);
        const msg = String(err);
        if (AUTH_RE.test(msg)) {
          // Expired / missing provider credentials: say so plainly and keep the session resumable.
          publish(runId, {
            t: "message",
            role: "system",
            text: `The ${run.adapter} credentials are missing or expired. Sign in again on the machine running this session, then send a message to resume.`,
          });
          ctx.bus.emit("notify", { level: "warn", title: "Agent sign-in required", body: msg.slice(0, 200), spaceId });
        } else {
          ctx.bus.emit("notify", { level: "error", title: "Agent failed", body: msg, spaceId });
        }
        publish(runId, { t: "status", state: "error" });
      } finally {
        flushDelta(runId);
        // The provider process may still be exiting (Codex holds the thread's writer lock until it's gone):
        // a resume waits for it, so Melon never becomes a second writer on its own session.
        retiring.set(runId, instance.exited?.() ?? Promise.resolve());
        instances.delete(runId);
        transcripts.get(runId)?.end();
        transcripts.delete(runId);
      }
    })();
  }

  let unsubscribe: (() => void) | null = null;
  const self: CoreModule = {
    name: "agents",
    init() {
      // A deleted Space's agents would otherwise keep working (and holding their provider processes) with no tab left.
      unsubscribe = ctx.bus.subscribe((event, payload) => {
        if (event !== "space.removed") return;
        const spaceId = (payload as { id: string }).id;
        for (const [runId, instance] of instances) {
          if (runs.get(runId)?.spaceId !== spaceId) continue;
          if (instance.close) instance.close();
          else instance.interrupt();
        }
      });
      if (!store) return;
      // Rehydrate durable sessions: a restarted Core still lists them; ones that were mid-flight are marked
      // interrupted (never auto-re-run — a half-finished tool call may have had side effects).
      for (const { run, providerSession } of store.listRuns()) {
        runs.set(run.id, run);
        if (providerSession) providerSessions.set(run.id, providerSession);
      }
      for (const r of store.markInterruptedOnStartup()) runs.set(r.id, r);
    },
    handlers: {
      "agents.models": () => availableModels(),
      // `force` = the Re-check button: bypass the 60s detection cache.
      // Sessions started outside Melon in this Space's folder (T3's import). Each is marked with the Melon session
      // already linked to it, so one picked up before, or started in Melon, isn't offered twice.
      "agents.nativeSessions": async ({ spaceId }) => {
        const space = await ctx.requireSpace(spaceId);
        const { roots, exact, env } = await sessionScope(space);
        if (!roots.length) return [];
        const linked = new Map<string, string>();
        for (const [runId, prov] of providerSessions) linked.set(prov, runId);
        for (const r of runs.values()) if (r.imported) linked.set(r.imported.sessionId, r.id);
        const found = await scanNativeSessions({ roots, exact, ...(env ? { env } : {}) });
        return found.map(({ path: _path, source, ...s }) => {
          const runId = linked.get(s.sessionId);
          const info = { ...s, sourceLabel: sourceLabel(s.provider, source) };
          return runId ? { ...info, runId: asAgentRunId(runId) } : info;
        });
      },

      // A page of earlier sessions, from this Space's folder or every folder on the Space's machine, searchable. Ones
      // already open in this Space are left out (they're its own sessions).
      "agents.searchSessions": async (params) => {
        const { scope, query, offset, limit } = searchParams(params);
        const space = await ctx.requireSpace(params.spaceId);
        const sc = await sessionScope(space, scope === "all");
        const linked = linkedSessions();
        const notHere = (s: NativeSession) => linked.get(s.sessionId)?.spaceId !== space.id;
        let page: NativeSession[];
        let more: { hasMore: boolean; matched: number; complete: boolean };
        if (scope === "all") {
          const r = await findNativeSessions({ ...(sc.env ? { env: sc.env } : {}), query, offset, limit, filter: notHere, ...(sc.home ? { home: sc.home } : {}) });
          page = r.sessions;
          more = { hasMore: r.hasMore, matched: r.matched, complete: r.complete };
        } else {
          const found = sc.roots.length ? await scanNativeSessions({ roots: sc.roots, exact: sc.exact, ...(sc.env ? { env: sc.env } : {}) }) : [];
          const hits = found.filter((s) => notHere(s) && matchesQuery(s, query, sc.home));
          page = hits.slice(offset, offset + limit);
          more = { hasMore: hits.length > offset + limit, matched: hits.length, complete: true };
        }
        let names: Promise<Map<string, string>> | null = null;
        const spaceNames = () => (names ??= Promise.resolve(ctx.store.listSpaces()).then((l) => new Map(l.map((x) => [x.id as string, x.name]))));
        return { sessions: await Promise.all(page.map((s) => sessionInfo(s, sc, space.id, linked, spaceNames))), ...more };
      },

      "agents.importSession": async (params) => {
        const { provider, sessionId, scope, inSpaceFolder } = importParams(params);
        const space = await ctx.requireSpace(params.spaceId);
        const link = linkedSessions().get(sessionId);
        if (link?.spaceId === space.id) return { runId: asAgentRunId(link.runId) };
        if (link) {
          const other = (await ctx.store.getSpace(link.spaceId))?.name ?? "another Space";
          throw new RpcError("conflict", `That session is already open in ${other}. Carry it on there.`);
        }
        const sc = await sessionScope(space, scope === "all");
        // Found by id in Melon's own listing of the provider's folders: nothing in the request names a file.
        const native =
          scope === "all"
            ? (await findNativeSessions({ ...(sc.env ? { env: sc.env } : {}), providers: [provider], filter: (s) => s.sessionId === sessionId, limit: 1 })).sessions[0]
            : (await scanNativeSessions({ roots: sc.roots, exact: sc.exact, ...(sc.env ? { env: sc.env } : {}), providers: [provider], sinceMs: 3650 * 24 * 3600_000 })).find(
                (s) => s.sessionId === sessionId,
              );
        if (!native) throw new RpcError("not_found", scope === "all" ? "That session isn't on this machine any more." : "That session isn't in this Space's folder any more.");
        const folder = shortenHome(native.cwd, sc.home);
        const gone = !sc.remote && !(await isDir(native.cwd));
        // Claude Code finds a session by the folder it ran in (its project directory is named after it), so it can only
        // carry on there; Codex finds a thread by id and takes the folder to work in with it.
        if (inSpaceFolder && provider === "claude")
          throw new RpcError("invalid_params", `Claude Code can only carry on a session in the folder it ran in (${folder}).`);
        if (gone && !inSpaceFolder)
          throw new RpcError(
            "not_found",
            provider === "codex"
              ? `The folder this session ran in (${folder}) no longer exists. You can carry it on in this Space's folder instead.`
              : `The folder this session ran in (${folder}) no longer exists, and Claude Code can only carry on a session in the folder it ran in.`,
          );
        const cwd = inSpaceFolder ? sc.spaceDir : native.cwd;
        const outside = !inSpaceFolder && !inRoots(native.cwd, sc.roots, sc.exact);
        const history = await readNativeHistory(provider, native.path);
        const runId = randomUUID();
        const dir = join(ctx.config.spacesDir, space.id, "agents", runId);
        await mkdir(dir, { recursive: true });
        const transcriptPath = join(dir, "transcript.jsonl");
        const run: AgentRun = {
          id: asAgentRunId(runId),
          spaceId: space.id,
          adapter: provider,
          // The session's own model, so it carries on as it was; the platform's default if it never said.
          model: native.model ?? MODELS.find((m) => m.harness === provider)?.id,
          permissionMode: "auto",
          // The provider keys a session to the folder it ran in: resuming from anywhere else would start a new one.
          cwd,
          state: "done",
          title: native.title,
          startedAt: native.startedAt,
          endedAt: native.updatedAt,
          transcriptPath,
          imported: { provider, sessionId, at: Date.now(), ...(outside ? { folder } : {}), ...(inSpaceFolder ? { movedFrom: folder } : {}) },
        };
        providerSessions.set(runId, sessionId);
        runs.set(runId, run);
        store?.upsertRun(run, sessionId);
        const out = createWriteStream(transcriptPath, { flags: "a" });
        for (const m of history.messages) {
          const event: AgentEvent = { t: "message", role: m.role, text: m.text, at: m.at ?? native.updatedAt };
          out.write(JSON.stringify({ ts: event.at, ...event }) + "\n");
          try {
            store?.appendEvent(runId, event);
          } catch (e) {
            logWarn("agents", `could not store imported history for ${runId}`, e);
          }
        }
        out.end();
        update(run);
        return { runId: asAgentRunId(runId) };
      },

      "agents.authStatus": async ({ platform, spaceId }) => {
        const space = spaceId ? await ctx.store.getSpace(spaceId) : null;
        // A plain-SSH Space's agents sign in on the host; the full probe covers those.
        if (space?.folder?.ssh) return { installed: true, signedIn: null };
        return quickAuth(platform);
      },
      "agents.platforms": async ({ force, spaceId }) => {
        const all = await availablePlatforms({ force: Boolean(force) });
        const space = spaceId ? await ctx.store.getSpace(spaceId) : null;
        const host = space?.folder?.ssh;
        if (!host) return withLimits(all);
        // Plain-SSH Space: list what the HOST has (Claude Code / Codex run there over SSH).
        const found = await probeHost(host, Boolean(force));
        return all
          .filter((p) => p.id === "claude" || p.id === "codex")
          .map((p) => {
            const v = found[p.id];
            const health = {
              status: v ? ("ready" as const) : ("missing" as const),
              installed: Boolean(v),
              version: v ?? undefined,
              auth: "unknown" as const,
              message: v ? `Runs on ${host}.` : found.error ? `Couldn't reach ${host}.` : `\`${p.id}\` isn't installed on ${host}.`,
              checkedAt: Date.now(),
            };
            const plan = currentPlanLimits(`${p.id}@${host}`);
            return { ...p, available: Boolean(v), health, ...(plan ? { planLimits: plan } : {}) };
          });
      },
      // Dynamic detection runs AFTER auth: merge stored secrets (API keys set via SecretField) over the
      // process env so a freshly-saved key is picked up, then query that platform's real model list.
      "agents.detectModels": ({ platform }) =>
        detectModels(platform, { ...process.env, ...agentEnvSecrets(ctx.config.home) }),

      "agents.start": async ({ spaceId, model, request }) => {
        const space = await ctx.requireSpace(spaceId);
        // Fork: continue from a finished run's provider session in a new run (native fork on both providers).
        const forkFrom = request.extra?.["forkFromRunId"];
        if (typeof forkFrom === "string") {
          const prov = providerSessions.get(forkFrom) ?? store?.providerSession(forkFrom) ?? undefined;
          if (!prov) throw new Error("That session has no saved provider session to fork from.");
          request = { ...request, resumeSessionId: prov, extra: { ...request.extra, fork: true } };
        }
        // Route the selected model to its harness (Claude Code / Codex / Cursor / …).
        const spec = resolveModel(model);
        const runId = randomUUID();
        const dir = join(ctx.config.spacesDir, space.id, "agents", runId);
        await mkdir(dir, { recursive: true });
        const transcriptPath = join(dir, "transcript.jsonl");
        transcripts.set(runId, createWriteStream(transcriptPath, { flags: "a" }));

        // REMOTE space → run the agent ON the host over ssh (Codex model); else run locally. cwd is the
        // remote project path for remote, the local Space folder otherwise.
        const remote = space.folder?.ssh;
        const cwd = remote ? (space.folder?.path ?? "~") : ctx.spaceRoot(space);
        const harness = process.env.MELON_ENABLE_MOCK_AGENT && model === "mock" ? "mock" : spec.harness;
        const instance = adapterFor(harness, remote ? { host: remote, path: cwd } : null);
        // Inject the user's stored API keys as env for the agent process — local OR remote, for the process lifetime
        // only (remote: over stdin, never argv or disk). Melon's own keys/tokens are never included. Anything the user
        // typed in `extra.env` wins over a stored secret of the same name (PLAN.md §7.4).
        const secretEnv = agentEnvSecrets(ctx.config.home);
        request = {
          ...request,
          extra: {
            ...request.extra,
            ...(remote ? { ssh: remote, remotePath: cwd } : {}),
            env: { ...secretEnv, ...((request.extra?.env as Record<string, string> | undefined) ?? {}) },
          },
        };
        instances.set(runId, instance);

        const permissionMode =
          typeof request.extra?.["permissionMode"] === "string"
            ? (request.extra["permissionMode"] as string)
            : "auto";
        const run: AgentRun = {
          id: asAgentRunId(runId),
          spaceId: space.id,
          adapter: harness as AgentRun["adapter"],
          model,
          permissionMode,
          ...(typeof request.extra?.["effort"] === "string" ? { effort: request.extra["effort"] as string } : {}),
          cwd,
          state: "thinking",
          title: request.prompt.slice(0, 60),
          startedAt: Date.now(),
          turnStartedAt: Date.now(),
          transcriptPath,
        };
        update(run);
        // The opening prompt is part of the conversation like every follow-up (each view renders it from the log).
        publish(runId, { t: "message", role: "user", text: request.prompt });

        drive(run, instance, { ...request, cwd, model: spec.modelArg }, space.id);

        return run;
      },

      "agents.list": async ({ spaceId }) => {
        const all = [...runs.values()];
        if (!spaceId) return all;
        return all.filter((r) => r.spaceId === spaceId);
      },

      "agents.permission": ({ runId, requestId, decision }) => {
        instances.get(runId)?.respondToPermission(requestId, decision);
        const run = runs.get(runId);
        if (run) {
          run.state = "running";
          update(run);
        }
      },

      "agents.revert": async ({ runId, checkpoint }) => {
        const run = runs.get(runId);
        if (!run) throw new Error("Unknown run");
        if (instances.has(runId) && run.state !== "done") throw new Error("Wait for the agent to finish before reverting.");
        if (!(await isPinned(run.cwd, runId, checkpoint))) throw new Error("That checkpoint isn't available any more.");
        const paths = await restoreTree(run.cwd, checkpoint);
        publish(runId, { t: "message", role: "system", text: paths.length ? `Restored ${paths.length} file${paths.length === 1 ? "" : "s"} to how they were before that turn.` : "Files already match that checkpoint." });
        return { paths };
      },

      "agents.interrupt": ({ runId }) => {
        instances.get(runId)?.interrupt();
      },

      "agents.compact": async ({ runId }) => {
        const run = runs.get(runId);
        const instance = instances.get(runId);
        if (!run) throw new Error("Unknown run");
        if (BUSY.has(run.state)) throw new Error("Wait for the agent to finish this turn first.");
        if (instance?.compact) {
          publish(runId, { t: "message", role: "system", text: "Compacting the conversation…" });
          run.state = "running";
          run.turnStartedAt = Date.now();
          update(run);
          instance.compact();
          return;
        }
        // No live session: Claude Code resumes and runs its own /compact; Codex needs its session running first.
        if (run.adapter === "claude") {
          await (self.handlers["agents.sendMessage"] as (p: { runId: string; text: string }) => Promise<void>)({ runId, text: "/compact" });
          return;
        }
        publish(runId, { t: "message", role: "system", text: "Send a message to reopen this session, then compact it." });
      },

      "agents.queued": ({ runId, id, action }) => {
        const run = runs.get(runId);
        const item = run?.queued?.find((q) => q.id === id);
        if (!run || !item) return;
        run.queued = run.queued!.filter((q) => q.id !== id);
        if (!run.queued.length) delete run.queued;
        const instance = instances.get(runId);
        if (action === "steer" && instance?.send) deliver(run, instance, item.text, BUSY.has(run.state));
        else update(run);
      },

      "agents.sendMessage": async ({ runId, text, mode }) => {
        const run = runs.get(runId);
        const instance = instances.get(runId);
        if (run && !instance) {
          // The live process is gone (Core restart / earlier crash). Resume from the provider's own saved session
          // when it supports that; otherwise say so. This is an explicit user action — never automatic.
          const prov = providerSessions.get(runId) ?? store?.providerSession(runId) ?? undefined;
          if (!prov) {
            publish(runId, {
              t: "message",
              role: "system",
              text: "This session can no longer be resumed (no provider session was saved). Start a new session.",
            });
            return;
          }
          const space = await ctx.requireSpace(run.spaceId);
          const spec = resolveModel(run.model ?? "");
          const harness = process.env.MELON_ENABLE_MOCK_AGENT && run.adapter === "mock" ? "mock" : spec.harness;
          const ssh = space.folder?.ssh;
          let resumed: AgentAdapter;
          try {
            resumed = adapterFor(harness, ssh ? { host: ssh, path: run.cwd } : null);
          } catch (e) {
            publish(runId, { t: "message", role: "system", text: (e as Error).message });
            return;
          }
          const prior = retiring.get(runId);
          if (prior) {
            await Promise.race([prior, new Promise((r) => setTimeout(r, 5000))]);
            retiring.delete(runId);
          }
          instances.set(runId, resumed);
          if (run.transcriptPath) transcripts.set(runId, createWriteStream(run.transcriptPath, { flags: "a" }));
          publish(runId, { t: "message", role: "user", text });
          run.state = "thinking";
          run.endedAt = undefined;
          run.turnStartedAt = Date.now();
          update(run);
          drive(
            run,
            resumed,
            {
              cwd: run.cwd,
              prompt: text,
              model: spec.modelArg,
              resumeSessionId: prov,
              extra: {
                env: agentEnvSecrets(ctx.config.home),
                permissionMode: run.permissionMode ?? "auto",
                ...(run.effort ? { effort: run.effort } : {}),
                ...(ssh ? { ssh, remotePath: run.cwd } : {}),
              },
            },
            space.id,
          );
          return;
        }
        if (!instance || !run) return;
        if (!instance.send) {
          ctx.bus.emit("notify", {
            level: "info",
            title: "Follow-up not supported",
            body: "This platform runs one-shot; start a new session to continue.",
          });
          return;
        }
        // While a turn runs, a follow-up waits in a visible queue (T3's default) unless the user steers it in.
        if (BUSY.has(run.state) && mode !== "steer") {
          run.queued = [...(run.queued ?? []), { id: randomUUID(), text, at: Date.now() }];
          update(run);
          return;
        }
        deliver(run, instance, text, BUSY.has(run.state));
      },

      "agents.setModel": ({ runId, model }) => {
        const instance = instances.get(runId);
        const run = runs.get(runId);
        if (!run) throw new RpcError("not_found", "That session is no longer available.");
        // A session keeps its platform (as in T3 Code): another platform's model needs a new session.
        const spec = resolveModel(model);
        // Only when the model's platform is certain (a listed model, or a Claude/OpenAI id): a detected id with an
        // unfamiliar name falls back to "claude" in resolveModel and must not be refused on a Cursor/OpenCode session.
        const certain = spec.label !== spec.id || /^(claude|anthropic|gpt|o\d|chatgpt|codex)/i.test(model);
        if (certain && spec.harness !== run.adapter)
          throw new RpcError("invalid_params", "This session can only switch between its own platform's models. Start a new session to use another one.");
        // A session that isn't live right now (restored after a restart) takes the model when it resumes.
        instance?.setModel?.(spec.modelArg);
        run.model = model;
        update(run);
      },

      "agents.setEffort": ({ runId, effort }) => {
        const run = runs.get(runId);
        if (!run) throw new RpcError("not_found", "That session is no longer available.");
        if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) throw new RpcError("invalid_params", "Unknown effort level.");
        // A session that isn't live right now takes it when it resumes; a live one from its next turn.
        instances.get(runId)?.setEffort?.(effort);
        run.effort = effort;
        update(run);
      },

      "agents.setPermission": ({ runId, mode }) => {
        const instance = instances.get(runId);
        const run = runs.get(runId);
        if (!instance || !run) return;
        instance.setPermissionMode?.(mode);
        run.permissionMode = mode;
        update(run);
      },

      // An image a tool returned (stored by `storeImages`), as a data URL.
      "agents.media": async ({ runId, ref }) => {
        if (!/^[\w.-]+$/.test(ref) || ref.startsWith(".")) throw new Error("bad media ref");
        const mime = imageMime(ref) ?? "application/octet-stream";
        const data = await readFile(join(mediaDir(runId), ref));
        return { dataUrl: `data:${mime};base64,${data.toString("base64")}` };
      },

      // An image the agent wrote or looked at outside the Space (screenshots in /tmp, ~/Desktop): image types only, capped.
      "agents.readImage": async ({ runId, path }) => {
        const run = runs.get(runId);
        if (!run) throw new Error("unknown run");
        const mime = imageMime(path);
        if (!mime) throw new Error("not an image");
        const abs = isAbsolute(path) ? path : join(run.cwd, path);
        if ((await stat(abs)).size > 25 * 1024 * 1024) throw new Error("image too large");
        return { dataUrl: `data:${mime};base64,${(await readFile(abs)).toString("base64")}` };
      },

      "agents.events": ({ runId, afterSeq }) => {
        if (!store) return { events: [], headSeq: 0 };
        return store.events(runId, afterSeq ?? 0);
      },

      "agents.history": async ({ runId }) => {
        const run = runs.get(runId);
        if (!run) return [];
        try {
          const raw = await readFile(run.transcriptPath, "utf8");
          const events: AgentEvent[] = [];
          for (const line of raw.split("\n")) {
            if (!line.trim()) continue;
            try {
              const { ts: _ts, ...event } = JSON.parse(line) as AgentEvent & { ts?: number };
              events.push(event as AgentEvent);
            } catch (e) {
              logDebug("agents", "skipping malformed transcript line", e);
            }
          }
          return events;
        } catch {
          return [];
        }
      },
    },
    dispose() {
      unsubscribe?.();
      unsubscribe = null;
    },
  };
  return self;
};
