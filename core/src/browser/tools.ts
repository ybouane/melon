/**
 * The MCP tools that let an agent use Melon's browser (docs/BROWSER-MCP.md). They sit on `BrowserBridge`: the shell only
 * lists/opens/closes tabs, evaluates script and takes screenshots; the snapshot/act/read logic is script from scripts.ts.
 *
 * Trust model: an agent works in tabs it opened itself ("agent tabs"). The person's own tabs, and raw script, need full
 * access. Anything from a page reaches the agent fenced as untrusted data (fence.ts). melon:// and chrome:// pages
 * (Melon's own tools and settings) are never listed or driven.
 */
import { RpcError } from "@melon/rpc-protocol";
import type { McpAccess } from "@melon/types";
import { mcpAccessRank } from "../capabilities.js";
import type { BrowserBridge, BrowserTab } from "./bridge.js";
import { clean, fence, freshNonce, inline, SECURITY_NOTE } from "./fence.js";
import { NO_CONSOLE, problemsText } from "./problems.js";
import { actScript, marksOff, marksOn, readScript, snapshotScript, stateScript, waitProbeScript, type ActKind } from "./scripts.js";
import { problemsIn, watchTab } from "./watch.js";

type Args = Record<string, unknown>;
type Json = Record<string, unknown>;

export interface BrowserToolEnv {
  identity: { clientId: string; label: string };
  browser?: BrowserBridge;
}

export interface BrowserToolOut {
  data: Json;
  text?: string;
  images?: { data: string; mimeType: string }[];
}

export interface BrowserToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  readOnly: boolean;
  destructive?: boolean;
  run(a: Args, env: BrowserToolEnv, access: McpAccess): Promise<BrowserToolOut>;
}

const MAX_OWNED_TABS = 12;
const MAX_TEXT = 30_000;

const bad = (m: string): RpcError => new RpcError("invalid_params", m);
const obj = (properties: Json, required: string[] = []): Json => ({ type: "object", properties, required, additionalProperties: false });

function str(a: Args, k: string, o: { required?: boolean; max?: number } = {}): string | undefined {
  const v = a[k];
  if (v === undefined || v === null || v === "") {
    if (o.required) throw bad(`${k} is required.`);
    return undefined;
  }
  if (typeof v !== "string") throw bad(`${k} must be text.`);
  if (o.max && v.length > o.max) throw bad(`${k} must be at most ${o.max} characters.`);
  return v;
}
function num(a: Args, k: string, min: number, max: number, dflt: number): number {
  const v = a[k];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v)) throw bad(`${k} must be a number.`);
  return Math.max(min, Math.min(max, v));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── what may be opened and driven ─────────────────────────────────────────────────────────────────────────────────

/** Pages an agent may navigate to. file: needs full access (it reads the person's disk); script/data/blob URLs, Melon's
 *  own pages and the browser's internal pages never. */
export function checkUrl(raw: string, access: McpAccess): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw bad(`"${raw.slice(0, 80)}" isn't a full web address (try https://…).`);
  }
  if (u.protocol === "http:" || u.protocol === "https:") return u.href;
  if (u.href === "about:blank") return u.href;
  if (u.protocol === "file:" && mcpAccessRank(access) >= mcpAccessRank("full-access")) return u.href;
  throw new RpcError("forbidden", `Agents can open http(s) pages${u.protocol === "file:" ? " (file: needs full access)" : ""}, not ${u.protocol}`);
}

/** Melon's own tool pages and the browser's internal pages are not the web: never listed, never driven. */
export function isWebTab(t: BrowserTab): boolean {
  return /^(https?:|about:blank|file:)/i.test(t.url) || t.url === "";
}

function bridge(env: BrowserToolEnv): BrowserBridge {
  if (!env.browser) throw new RpcError("unavailable", "Browser control isn't available in this Melon.");
  return env.browser;
}

async function tabsOf(env: BrowserToolEnv): Promise<BrowserTab[]> {
  return (await bridge(env).request<BrowserTab[]>("tabs.list")).filter(isWebTab);
}

/** The tab a call works on: `tabId`, else the client's most recent agent tab. Another tab needs full access. */
export async function target(a: Args, env: BrowserToolEnv, access: McpAccess): Promise<BrowserTab> {
  const b = bridge(env);
  const tabs = await tabsOf(env);
  // Forget agent tabs the person closed.
  const live = new Set(tabs.map((t) => t.id));
  for (const id of b.ownedBy(env.identity.clientId)) if (!live.has(id)) b.disown(id);
  let id = str(a, "tabId");
  if (!id) {
    id = b.ownedBy(env.identity.clientId).at(-1);
    if (!id) throw new RpcError("not_found", "You have no tab open. Open one first: browser_tabs with action \"open\" and a url.");
  }
  const tab = tabs.find((t) => t.id === id);
  if (!tab) throw new RpcError("not_found", `There is no tab ${id.slice(0, 40)} (it may have been closed). browser_tabs lists them.`);
  if (!b.owns(env.identity.clientId, id) && mcpAccessRank(access) < mcpAccessRank("full-access"))
    throw new RpcError("forbidden", "That is one of the person's own tabs. Without full access you can only use tabs you opened yourself (browser_tabs → open).");
  return tab;
}

/** Why something failed in a page: the page can have written it (an option's name, an exception's text). */
const reported = (error: unknown): string => `${inline(String(error), freshNonce(), 600)}\n${SECURITY_NOTE}`;

async function evalIn<T = Json>(env: BrowserToolEnv, tabId: string, js: string, o: { gesture?: boolean; timeoutMs?: number } = {}): Promise<T> {
  const r = await bridge(env).request<{ value: T; error?: string }>("tab.eval", { tabId, js, gesture: !!o.gesture }, o.timeoutMs ?? 20_000);
  if (r && typeof r === "object" && "error" in r && r.error) throw new RpcError("internal", reported(r.error));
  return (r && typeof r === "object" && "value" in r ? r.value : (r as unknown)) as T;
}

/** Wait for the tab's document to finish loading (or `ms` to pass). */
async function settle(env: BrowserToolEnv, tabId: string, ms = 12_000): Promise<{ url: string; title: string; ready: string } | null> {
  const end = Date.now() + ms;
  let last: { url: string; title: string; ready: string } | null = null;
  await sleep(150);
  while (Date.now() < end) {
    try {
      last = await evalIn<{ url: string; title: string; ready: string }>(env, tabId, stateScript(), { timeoutMs: 5000 });
      if (last?.ready === "complete") return last;
    } catch {
      /* the page is between documents: try again */
    }
    await sleep(250);
  }
  return last;
}

const tabLine = (t: BrowserTab, nonce: string, mine: boolean): string =>
  `[${t.id}]${t.active ? " (front)" : ""}${mine ? " (yours)" : ""} ${inline(t.title, nonce, 100) || "(untitled)"} ${inline(t.url, nonce, 200)}`;

// ── the tools ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const BROWSER_TOOLS: BrowserToolDef[] = [
  {
    name: "browser_tabs",
    title: "Browser tabs",
    description:
      "Your tabs in Melon's browser. action: list (default), open (url; background by default), close (tabId), select (tabId: bring it to the front). " +
      "You work in tabs you open yourself; with full access `list` also shows the person's own tabs. Opening a tab returns its tabId and waits for the page to load.",
    inputSchema: obj({
      action: { type: "string", enum: ["list", "open", "close", "select"] },
      url: { type: "string", description: "open: the page to load (https://…)." },
      tabId: { type: "string" },
      foreground: { type: "boolean", description: "open: show the tab to the person right away (default false)." },
    }),
    readOnly: false,
    async run(a, env, access) {
      const b = bridge(env);
      const action = str(a, "action") ?? "list";
      const nonce = freshNonce();
      if (action === "open") {
        const url = checkUrl(str(a, "url", { required: true, max: 4000 }) as string, access);
        const mine = b.ownedBy(env.identity.clientId);
        if (mine.length >= MAX_OWNED_TABS) throw new RpcError("rate_limited", `You have ${mine.length} tabs open (the most is ${MAX_OWNED_TABS}). Close some first.`);
        const r = await b.request<{ id: string }>("tab.open", { url, foreground: a.foreground === true });
        b.own(env.identity.clientId, r.id);
        const st = await settle(env, r.id);
        return {
          data: { tabId: r.id, loaded: st?.ready === "complete" },
          text: `Opened tab ${r.id}. ${st ? `${inline(st.title, nonce)} ${inline(st.url, nonce, 200)}` : "It is still loading."}\n${SECURITY_NOTE}`,
        };
      }
      if (action === "close" || action === "select") {
        const tab = await target(a, env, access);
        if (action === "close" && !b.owns(env.identity.clientId, tab.id)) throw new RpcError("forbidden", "You can only close tabs you opened.");
        await b.request(action === "close" ? "tab.close" : "tab.select", { tabId: tab.id });
        if (action === "close") b.disown(tab.id);
        return { data: { tabId: tab.id, [action === "close" ? "closed" : "selected"]: true }, text: `${action === "close" ? "Closed" : "Selected"} tab ${tab.id}.` };
      }
      if (action !== "list") throw bad("action must be list, open, close or select.");
      const tabs = await tabsOf(env);
      const live = new Set(tabs.map((t) => t.id));
      for (const id of b.ownedBy(env.identity.clientId)) if (!live.has(id)) b.disown(id);
      const full = mcpAccessRank(access) >= mcpAccessRank("full-access");
      const shown = tabs.filter((t) => b.owns(env.identity.clientId, t.id) || full);
      const lines = shown.map((t) => tabLine(t, nonce, b.owns(env.identity.clientId, t.id)));
      return {
        data: { count: shown.length, tabIds: shown.map((t) => t.id) },
        text: shown.length ? `${lines.join("\n")}\n${SECURITY_NOTE}` : full ? "No web tabs are open." : "You have no tabs open. Open one with browser_tabs action \"open\".",
      };
    },
  },
  {
    name: "browser_navigate",
    title: "Navigate a tab",
    description: "Load a url in a tab, or go back / forward / reload. Waits for the page to load. Defaults to your most recent tab.",
    inputSchema: obj({
      tabId: { type: "string" },
      url: { type: "string" },
      direction: { type: "string", enum: ["back", "forward", "reload"] },
    }),
    readOnly: false,
    async run(a, env, access) {
      const tab = await target(a, env, access);
      const b = bridge(env);
      const url = str(a, "url", { max: 4000 });
      const dir = str(a, "direction");
      if (!url && !dir) throw bad("Give a url or a direction (back, forward, reload).");
      if (url) await b.request("tab.navigate", { tabId: tab.id, url: checkUrl(url, access) });
      else if (dir === "back" || dir === "forward" || dir === "reload") await b.request(`tab.${dir}` as "tab.back", { tabId: tab.id });
      else throw bad("direction must be back, forward or reload.");
      const st = await settle(env, tab.id);
      const nonce = freshNonce();
      return {
        data: { tabId: tab.id, loaded: st?.ready === "complete" },
        text: `${st ? `Now at ${inline(st.title, nonce)} ${inline(st.url, nonce, 200)}` : "Still loading."}\n${SECURITY_NOTE}`,
      };
    },
  },
  {
    name: "browser_snapshot",
    title: "Snapshot a page",
    description:
      "What is on the page: its interactive elements, each with a ref (e1, e2, …) for browser_act, and the visible text. Take a new snapshot after the page changes: refs belong to the snapshot that made them. " +
      "selector limits it to part of the page.",
    inputSchema: obj({
      tabId: { type: "string" },
      selector: { type: "string", description: "A CSS selector to snapshot just that part." },
      maxElements: { type: "number", description: "Default 150, at most 400." },
    }),
    readOnly: true,
    async run(a, env, access) {
      const tab = await target(a, env, access);
      const max = Math.floor(num(a, "maxElements", 10, 400, 150));
      const r = await evalIn<Json>(env, tab.id, snapshotScript({ selector: str(a, "selector", { max: 500 }), maxElements: max, maxText: 6000 }));
      if (r.error) throw bad(reported(r.error));
      const nonce = freshNonce();
      const els = (r.elements as Json[]) ?? [];
      const lines = els.map((e) => {
        const bits = [`${e.ref} ${e.role}`, e.name ? JSON.stringify(e.name) : "", e.type && e.type !== "text" ? `type=${e.type}` : "", e.value !== undefined && e.value !== "" ? `value=${JSON.stringify(e.value)}` : "", e.checked !== undefined ? (e.checked ? "checked" : "unchecked") : "", e.disabled ? "disabled" : "", e.required ? "required" : "", e.expanded !== undefined ? (e.expanded ? "expanded" : "collapsed") : "", e.selected ? "selected" : "", e.href ? `→ ${e.href}` : "", Array.isArray(e.options) ? `options: ${(e.options as string[]).join(" | ")}` : ""];
        return bits.filter(Boolean).join(" ");
      });
      const head = `${r.title} — ${r.url}\nviewport ${(r.viewport as number[]).join("×")}, scrolled ${(r.scroll as number[]).join(",")}, page ${(r.page as number[]).join("×")}`;
      const body = `${head}\n\nInteractive elements (${els.length}${r.truncated ? ", more not shown: pass a selector or maxElements" : ""}${Number(r.hiddenElements) ? `, ${r.hiddenElements} off-screen/hidden skipped` : ""}):\n${lines.join("\n") || "(none)"}\n\nVisible text:\n${r.text}`;
      return {
        data: { tabId: tab.id, elements: els.length, truncated: !!r.truncated },
        text: `Tab ${tab.id}\n${fence(body.slice(0, MAX_TEXT), nonce)}\n${SECURITY_NOTE}`,
      };
    },
  },
  {
    name: "browser_act",
    title: "Click, type or press on a page",
    description:
      "Do one thing on the page. action: click, dblclick, fill (value = the text; replaces what is there), select (value = option), check, uncheck, press (value = a key such as Enter, Tab, Escape, ArrowDown), hover, focus, scroll (value = down, up, top, bottom, left, right, optionally :pixels). " +
      "Name the element by ref (from browser_snapshot) or by CSS selector. Reports where the tab ended up; take a new snapshot after a change.",
    inputSchema: obj(
      {
        tabId: { type: "string" },
        action: { type: "string", enum: ["click", "dblclick", "fill", "select", "check", "uncheck", "press", "hover", "focus", "scroll"] },
        ref: { type: "string", description: "An element ref from the latest browser_snapshot, like e12." },
        selector: { type: "string", description: "A CSS selector, when there is no ref." },
        value: { type: "string" },
      },
      ["action"],
    ),
    readOnly: false,
    destructive: true,
    async run(a, env, access) {
      const tab = await target(a, env, access);
      const kind = str(a, "action", { required: true }) as ActKind;
      if (!["click", "dblclick", "fill", "select", "check", "uncheck", "press", "hover", "focus", "scroll"].includes(kind)) throw bad("Unknown action.");
      const ref = str(a, "ref", { max: 16 });
      if (ref && !/^e\d{1,5}$/.test(ref)) throw bad("ref looks like e12 (from browser_snapshot).");
      const value = typeof a.value === "string" ? a.value : a.value === undefined || a.value === null ? "" : String(a.value);
      if (value.length > 20_000) throw bad("value is too long.");
      const before = await evalIn<{ url: string; title: string; ready?: string }>(env, tab.id, stateScript(), { timeoutMs: 5000 }).catch(() => null);
      const r = await evalIn<{ ok: boolean; error?: string; note?: string; scroll?: number[] }>(env, tab.id, actScript({ kind, ref, selector: str(a, "selector", { max: 500 }), value }), {
        gesture: kind === "click" || kind === "dblclick" || kind === "press",
      });
      if (!r.ok) throw new RpcError("conflict", r.error ? reported(r.error) : "The action didn't work.");
      await sleep(kind === "click" || kind === "press" || kind === "dblclick" ? 400 : 120);
      let after = await evalIn<{ url: string; title: string; ready: string }>(env, tab.id, stateScript(), { timeoutMs: 5000 }).catch(() => null);
      if (after && after.ready !== "complete") after = (await settle(env, tab.id, 8000)) ?? after;
      const nonce = freshNonce();
      const moved = before && after && before.url !== after.url;
      return {
        data: { tabId: tab.id, done: true, navigated: !!moved },
        text:
          `Did ${kind}${ref ? ` on ${ref}` : ""}.${r.note ? ` ${inline(String(r.note), nonce, 400)}` : ""}` +
          (after ? ` The tab is ${moved ? "now" : "still"} at ${inline(after.title, nonce)} ${inline(after.url, nonce, 200)}.` : "") +
          (moved ? " The page changed: take a new snapshot." : "") +
          `\n${SECURITY_NOTE}`,
      };
    },
  },
  {
    name: "browser_read",
    title: "Read a page",
    description: "The page's readable text (the main content when there is one) with links as [text](url). Better than browser_snapshot for articles and documents. selector limits it.",
    inputSchema: obj({
      tabId: { type: "string" },
      selector: { type: "string" },
      maxChars: { type: "number", description: "Default 12000, at most 30000." },
      links: { type: "boolean", description: "Keep link addresses (default true)." },
    }),
    readOnly: true,
    async run(a, env, access) {
      const tab = await target(a, env, access);
      const max = Math.floor(num(a, "maxChars", 500, MAX_TEXT, 12_000));
      const r = await evalIn<Json>(env, tab.id, readScript({ selector: str(a, "selector", { max: 500 }), maxChars: max, links: a.links !== false }));
      if (r.error) throw bad(reported(r.error));
      const nonce = freshNonce();
      return {
        data: { tabId: tab.id, length: r.length, truncated: !!r.truncated },
        text: `Tab ${tab.id}\n${fence(`${r.title} — ${r.url}\n\n${r.text}`, nonce)}${r.truncated ? `\n(cut at ${max} characters of ${r.length}: pass selector or a larger maxChars)` : ""}\n${SECURITY_NOTE}`,
      };
    },
  },
  {
    name: "browser_problems",
    title: "Problems on a page",
    description:
      "What is going wrong on the page. action read (default): its failed requests, and, once watched, console errors and warnings, exceptions and what was clicked. " +
      "action watch: reload the page and note all of that from the start (reload: false starts without reloading); then use the page and read. Watching ends when the tab loads another page. Passwords, cookies and tokens are taken out; request and response contents are never collected.",
    inputSchema: obj({
      tabId: { type: "string" },
      action: { type: "string", enum: ["read", "watch"] },
      reload: { type: "boolean", description: "watch: reload the page first (default true). What was typed into it is lost." },
    }),
    readOnly: false,
    async run(a, env, access) {
      const tab = await target(a, env, access);
      const action = str(a, "action") ?? "read";
      if (action !== "read" && action !== "watch") throw bad("action must be read or watch.");
      if (action === "watch") {
        await watchTab(bridge(env), tab.id, a.reload !== false);
        if (a.reload !== false) await settle(env, tab.id);
      }
      const p = await problemsIn(bridge(env), tab.id);
      return {
        data: { tabId: tab.id, watching: p.watching, failedRequests: p.requests.length, console: p.log.length },
        text:
          `Tab ${tab.id}\n${fence(problemsText(p).slice(0, MAX_TEXT), freshNonce())}\n` +
          (p.watching ? `Watching since ${p.since} s into the page${p.missed ? `; ${p.missed} older entries dropped` : ""}. Errors before that aren't here.${p.console ? "" : ` ${NO_CONSOLE}`}` : "The page isn't being watched, so its console isn't here: call this with action \"watch\".") +
          `\n${SECURITY_NOTE}`,
      };
    },
  },
  {
    name: "browser_screenshot",
    title: "Screenshot a tab",
    description: "A picture of the tab's page as it looks now. marks: draw the numbers of the last snapshot's refs on it (take a snapshot first). scale 0.25–1 shrinks it (default 0.6).",
    inputSchema: obj({
      tabId: { type: "string" },
      marks: { type: "boolean" },
      scale: { type: "number" },
    }),
    readOnly: true,
    async run(a, env, access) {
      const tab = await target(a, env, access);
      const scale = num(a, "scale", 0.25, 1, 0.6);
      let drawn = 0;
      if (a.marks === true) drawn = (await evalIn<{ drawn: number }>(env, tab.id, marksOn).catch(() => ({ drawn: 0 }))).drawn;
      try {
        const r = await bridge(env).request<{ png: string; width: number; height: number; mime?: string }>("tab.screenshot", { tabId: tab.id, scale }, 30_000);
        if (!r?.png) throw new RpcError("internal", "The browser couldn't capture that tab.");
        return {
          data: { tabId: tab.id, width: r.width, height: r.height, marks: drawn },
          text: `Screenshot of tab ${tab.id}, ${r.width}×${r.height}${drawn ? `, ${drawn} element numbers drawn` : ""}.`,
          images: [{ data: r.png, mimeType: r.mime === "image/jpeg" ? "image/jpeg" : "image/png" }],
        };
      } finally {
        if (a.marks === true) await evalIn(env, tab.id, marksOff).catch(() => undefined);
      }
    },
  },
  {
    name: "browser_wait",
    title: "Wait for the page",
    description: "Wait until text appears, a selector exists, the url contains something, or for ms milliseconds. Gives up after timeoutMs (default 15000, at most 60000).",
    inputSchema: obj({
      tabId: { type: "string" },
      text: { type: "string" },
      selector: { type: "string" },
      urlContains: { type: "string" },
      ms: { type: "number" },
      timeoutMs: { type: "number" },
    }),
    readOnly: true,
    async run(a, env, access) {
      const tab = await target(a, env, access);
      const ms = a.ms === undefined ? undefined : num(a, "ms", 0, 30_000, 0);
      const text = str(a, "text", { max: 500 });
      const selector = str(a, "selector", { max: 500 });
      const urlContains = str(a, "urlContains", { max: 500 });
      if (ms === undefined && !text && !selector && !urlContains) throw bad("Give text, selector, urlContains or ms.");
      if (ms !== undefined && !text && !selector && !urlContains) {
        await sleep(ms);
        return { data: { tabId: tab.id, waited: ms }, text: `Waited ${ms} ms.` };
      }
      const end = Date.now() + num(a, "timeoutMs", 500, 60_000, 15_000);
      const probe = waitProbeScript({ text, selector, urlContains });
      for (;;) {
        const r = await evalIn<Json>(env, tab.id, probe, { timeoutMs: 5000 }).catch(() => null);
        const ok = r && (text === undefined || r.text === true) && (selector === undefined || r.selector === true) && (urlContains === undefined || r.url_ === true);
        if (ok) return { data: { tabId: tab.id, met: true }, text: "The page matches." };
        if (Date.now() >= end) throw new RpcError("deadline_exceeded", "That didn't happen in time. browser_snapshot shows what the page is doing.");
        await sleep(300);
      }
    },
  },
  {
    name: "browser_eval",
    title: "Run script in a tab",
    description:
      "Run JavaScript in the page and get its JSON result (an expression or statements ending in return-able value; wrap in an IIFE for several statements). Needs full access: the script runs with the page's own permissions and the person's logins.",
    inputSchema: obj({ tabId: { type: "string" }, code: { type: "string" } }, ["code"]),
    readOnly: false,
    destructive: true,
    async run(a, env, access) {
      if (mcpAccessRank(access) < mcpAccessRank("full-access")) throw new RpcError("forbidden", "browser_eval needs full access.");
      const tab = await target(a, env, access);
      const code = str(a, "code", { required: true, max: 20_000 }) as string;
      const value = await evalIn<unknown>(env, tab.id, `(() => { try { return { value: (0, eval)(${JSON.stringify(code)}) }; } catch (e) { return { error: String(e && e.message || e) }; } })()`);
      const r = value as { value?: unknown; error?: string };
      if (r && r.error) throw new RpcError("conflict", r.error);
      const nonce = freshNonce();
      const json = JSON.stringify(r?.value ?? null) ?? "null";
      return { data: { tabId: tab.id }, text: `${fence(json.slice(0, MAX_TEXT), nonce)}${json.length > MAX_TEXT ? "\n(cut)" : ""}\n${SECURITY_NOTE}` };
    },
  },
];

export { clean };
