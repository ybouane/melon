/**
 * Browser module: the shell's end of agent browser control (core/src/browser, docs/BROWSER-MCP.md). The shell long-polls
 * `browser.next` for work and answers with `browser.respond`; the MCP tools queue the work. `browser.watchPage` and
 * `browser.reportPage` are the person's own Report a Broken Page, on any web tab of theirs.
 */
import { randomUUID } from "node:crypto";
import { RpcError } from "@melon/rpc-protocol";
import { BrowserBridge, POLL_MS, type BrowserTab } from "../browser/bridge.js";
import { fence, freshNonce, SECURITY_NOTE } from "../browser/fence.js";
import { problemsText, reportMarkdown, reportTitle } from "../browser/problems.js";
import { isWebTab } from "../browser/tools.js";
import { problemsIn, watchTab } from "../browser/watch.js";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";

export const browserModule: ModuleFactory = (ctx: CoreContext): CoreModule => {
  const bridge = (ctx.runtime.browser ??= new BrowserBridge());
  /** The last few reports, for `browser.savedReport`. */
  const reports = new Map<string, { title: string; text: string }>();
  const webTab = async (tabId: unknown): Promise<string> => {
    const tab = (await bridge.request<BrowserTab[]>("tabs.list")).find((t) => t.id === tabId);
    if (!tab || !isWebTab(tab)) throw new RpcError("not_found", "Only a website that is open can be reported.");
    return tab.id;
  };
  return {
    name: "browser",
    handlers: {
      "browser.next": async ({ wait }) => {
        const w = typeof wait === "number" && Number.isFinite(wait) ? wait : POLL_MS;
        return await bridge.next(w);
      },
      "browser.watchPage": async ({ tabId }) => {
        await watchTab(bridge, await webTab(tabId), true);
        return { watching: true as const };
      },
      "browser.reportPage": async ({ tabId }) => {
        const p = await problemsIn(bridge, await webTab(tabId));
        const report = { id: randomUUID(), title: reportTitle(p), markdown: reportMarkdown(p), watched: p.watching, ...(/^https?:/.test(p.url) ? { url: p.url } : {}) };
        reports.set(report.id, { title: report.title, text: `${fence(problemsText(p).slice(0, 20_000), freshNonce())}\n${SECURITY_NOTE}` });
        if (reports.size > 10) reports.delete(reports.keys().next().value!);
        return report;
      },
      "browser.savedReport": ({ id }) => {
        const r = reports.get(id);
        if (!r) throw new RpcError("not_found", "That report is no longer at hand. Its note is still in Notes.");
        return r;
      },
      "browser.respond": ({ id, ok, result, error }) => {
        if (typeof id !== "string") return;
        bridge.respond(id, ok ? { ok: true, result } : { ok: false, error: typeof error === "string" ? error.slice(0, 2000) : "The browser failed." });
      },
    },
    dispose: () => bridge.dispose(),
  };
};
