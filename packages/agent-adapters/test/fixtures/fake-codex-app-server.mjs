#!/usr/bin/env node
/**
 * A scripted `codex app-server` for tests: newline-delimited JSON-RPC over stdio, like the real one.
 *
 * FAKE_CODEX_SCENARIO = a JSON file: { busy?: boolean, staleSteer?: boolean, threadId?: string, turns: Step[][] } — `turns[n]` plays when
 * the n-th turn/start (or thread/compact/start) arrives. Steps:
 *   { "notify": method, "params": {...} }   send a notification ("$turn" / "$thread" are replaced)
 *   { "request": method, "params": {...} }  send a server request and wait for its answer (logged)
 *   { "resolve": true }                      send serverRequest/resolved for the last server request (no answer awaited)
 *   { "hold": true }                         wait for turn/steer or turn/interrupt (an interrupt ends the turn)
 *   { "complete": "completed" | "failed" | "interrupted", "error"?: string }
 *   { "crash": code }                        exit at once
 *   { "sleep": ms }
 * FAKE_CODEX_LOG = a file every received client message (and answers) is appended to, one JSON per line.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.env.FAKE_CODEX_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_CODEX_SCENARIO, "utf8")) : { turns: [] };
const log = (o) => process.env.FAKE_CODEX_LOG && appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ pid: process.pid, ...o }) + "\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");

let threadId = scenario.threadId ?? "019b0000-0000-7000-8000-00000000c0de";
let turnN = 0;
let activeTurn = null;
let nextServerId = 100;
const answers = new Map();
let holdResolve = null;
let lastServerId = null;

const sub = (v, turn) => JSON.parse(JSON.stringify(v ?? {}).replaceAll("$turn", turn ?? "").replaceAll("$thread", threadId));

async function play(steps, turnId) {
  for (const s of steps) {
    if (s.sleep) await new Promise((r) => setTimeout(r, s.sleep));
    else if (s.notify) send({ method: s.notify, params: sub(s.params, turnId) });
    else if (s.request) {
      const id = nextServerId++;
      lastServerId = id;
      const answered = new Promise((r) => answers.set(id, r));
      send({ id, method: s.request, params: sub(s.params, turnId) });
      if (!s.noWait) log({ answer: await answered, method: s.request });
    } else if (s.resolve) send({ method: "serverRequest/resolved", params: { threadId, requestId: lastServerId } });
    else if (s.hold) {
      const why = await new Promise((r) => (holdResolve = r));
      holdResolve = null;
      if (why === "interrupt") {
        activeTurn = null;
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, items: [], status: "interrupted", error: null, durationMs: 5 } } });
        return;
      }
    } else if (s.crash !== undefined) process.exit(s.crash);
    else if (s.complete) {
      activeTurn = null;
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, items: [], status: s.complete, error: s.error ? { message: s.error } : null, durationMs: s.durationMs ?? 1234 } } });
    }
  }
}

const thread = () => ({ id: threadId, path: `/tmp/fake-rollout-${threadId}.jsonl`, turns: [] });

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === undefined && msg.id !== undefined) {
    // An answer to one of our server requests.
    answers.get(msg.id)?.(msg.result ?? { error: msg.error });
    answers.delete(msg.id);
    return;
  }
  log({ method: msg.method, params: msg.params });
  const reply = (result) => msg.id !== undefined && send({ id: msg.id, result });
  const fail = (code, message) => send({ id: msg.id, error: { code, message } });
  switch (msg.method) {
    case "initialize":
      return reply({ userAgent: "fake-codex/0.0.1", codexHome: process.env.CODEX_HOME ?? "" });
    case "initialized":
      return;
    case "account/rateLimits/read":
      return reply({ rateLimits: { limitId: "codex", primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1900000000 } } });
    case "thread/start":
      reply({ thread: thread() });
      return send({ method: "thread/started", params: { thread: thread() } });
    case "thread/resume":
    case "thread/fork":
      if (scenario.busy) return fail(-32600, `thread ${msg.params.threadId} already has an active writer`);
      if (msg.method === "thread/fork") threadId = "019b0000-0000-7000-8000-00000000f0f0";
      else threadId = msg.params.threadId;
      return reply({ thread: thread() });
    case "turn/start":
    case "thread/compact/start": {
      const id = `turn-${++turnN}`;
      activeTurn = id;
      reply(msg.method === "turn/start" ? { turn: { id, items: [], status: "inProgress", error: null } } : {});
      send({ method: "turn/started", params: { threadId, turn: { id, items: [], status: "inProgress", error: null } } });
      void play(scenario.turns[turnN - 1] ?? [{ complete: "completed" }], id);
      return;
    }
    case "turn/steer":
      // staleSteer: the turn moved on between Melon's check and Codex's (the race a steer can lose).
      if (scenario.staleSteer) return fail(-32600, `expected active turn ${msg.params.expectedTurnId} but found turn-next`);
      if (!activeTurn || msg.params.expectedTurnId !== activeTurn) return fail(-32600, `expected active turn ${msg.params.expectedTurnId} but found ${activeTurn ?? "none"}`);
      reply({ turnId: activeTurn });
      send({ method: "item/started", params: { threadId, turnId: activeTurn, item: { type: "userMessage", id: `u-${Date.now()}`, clientId: msg.params.clientUserMessageId ?? null, content: msg.params.input } } });
      holdResolve?.("steer");
      return;
    case "turn/interrupt":
      reply({});
      holdResolve?.("interrupt");
      return;
    case "thread/unsubscribe":
      return reply({ status: "unsubscribed" });
    default:
      return fail(-32601, `unknown method ${msg.method}`);
  }
});
