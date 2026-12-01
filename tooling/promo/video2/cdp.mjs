// Minimal Chrome DevTools Protocol driver (no dependencies). import { open } from "./cdp.mjs"
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
const CH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export async function open({ width = 1920, height = 1080, scale = 1, port = 9333 } = {}) {
  const proc = spawn(CH, ["--headless=new", `--remote-debugging-port=${port}`, "--hide-scrollbars", `--user-data-dir=/tmp/promo/v2/chrome-prof-${port}`, `--window-size=${width},${height}`, "--force-color-profile=srgb", "--force-gpu-mem-available-mb=16384", "--enable-gpu-rasterization", "about:blank"], { stdio: "ignore" });
  let tabs; for (let i = 0; i < 50; i++) { try { tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (tabs.length) break; } catch {} await sleep(200); }
  const ws = new WebSocket(tabs.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => ws.onopen = r);
  let id = 0; const wait = new Map(); const events = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } else events.push(d); };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; wait.set(i, d => d.error ? rej(new Error(method + ": " + d.error.message)) : res(d.result)); ws.send(JSON.stringify({ id: i, method, params })); });
  await send("Page.enable"); await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
  const api = {
    send,
    async goto(url, settle = 2000) { await send("Page.navigate", { url }); await sleep(settle); },
    async eval(expr) { const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }); return r.result?.value; },
    async shot(path, opts = {}) { const r = await send("Page.captureScreenshot", { format: opts.format || "png", quality: opts.quality, captureBeyondViewport: false, ...(opts.clip ? { clip: { ...opts.clip, scale: 1 } } : {}) }); const fs = await import("node:fs"); fs.writeFileSync(path, Buffer.from(r.data, "base64")); },
    async close() { try { ws.close(); } catch {} proc.kill(); },
  };
  return api;
}
