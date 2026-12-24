/** Watching a tab for problems and reading what was found, for the agents' tools and the person's own report command. */
import { RpcError } from "@melon/rpc-protocol";
import type { BrowserBridge } from "./bridge.js";
import { problemsOf, type Problems } from "./problems.js";
import { markScript, problemsScript, watchScript } from "./scripts.js";

/** The shell runs scripts in the page's own world on macOS, and beside it elsewhere (apps/shell-ui browserAgent.ts). */
const own = process.platform === "darwin";

type Answer = { value?: unknown; error?: string } | null;

async function evalObject(
  b: BrowserBridge,
  tabId: string,
  js: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const r = await b.request<Answer>("tab.eval", { tabId, js, gesture: false }, timeoutMs);
  const v = r?.value;
  if (r?.error || !v || typeof v !== "object")
    throw new RpcError("unavailable", "The page didn't answer. It may still be loading.");
  return v as Record<string, unknown>;
}

/** Watch from now on, or (`reload`) from as early in a fresh load as script can get in. */
export async function watchTab(b: BrowserBridge, tabId: string, reload: boolean): Promise<void> {
  if (!reload) return void (await evalObject(b, tabId, watchScript({ own }), 10_000));
  await evalObject(b, tabId, markScript, 10_000);
  await b.request("tab.reload", { tabId });
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    // Refused by the document being left, and by none at all in between: asked until the new one takes it.
    const r = await evalObject(b, tabId, watchScript({ reloaded: true, own }), 3000).catch(() => null);
    if (r?.ok) return;
    await new Promise((done) => setTimeout(done, 40));
  }
  throw new RpcError("deadline_exceeded", "The page didn't reload in time.");
}

export async function problemsIn(b: BrowserBridge, tabId: string): Promise<Problems> {
  return problemsOf(await evalObject(b, tabId, problemsScript, 10_000));
}
