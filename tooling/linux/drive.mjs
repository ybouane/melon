// Drives the shell UI of a Melon running on the VM through DevTools (tunnel: tooling/linux/tunnel.sh). Node 22+.
//   node drive.mjs eval '<js>'            evaluate in the shell page, print the result
//   node drive.mjs click X Y | key KEY | type TEXT | shot FILE | targets
const port = process.env.MELON_CDP_PORT || "19222";
const base = `http://127.0.0.1:${port}`;
const targets = await (await fetch(`${base}/json`)).json();
const page = targets.find((t) => t.type === "page" && t.url.includes(process.env.MELON_CDP_URL || "chrome://melon-shell"));
const [cmd, ...args] = process.argv.slice(2);
if (cmd === "targets") { console.log(targets.map((t) => `${t.type}\t${t.title}\t${t.url}`).join("\n")); process.exit(0); }
if (!page) throw new Error("no shell page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const wait = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); wait.get(d.id)?.(d); };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const mouse = async (type, x, y, extra = {}) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
if (cmd === "eval") {
  const r = await send("Runtime.evaluate", { expression: args[0], awaitPromise: true, returnByValue: true });
  console.log(JSON.stringify(r.result?.result?.value ?? r.result));
} else if (cmd === "click") {
  const [x, y] = args.map(Number);
  await mouse("mouseMoved", x, y, { button: "none", clickCount: 0 }); await mouse("mousePressed", x, y); await mouse("mouseReleased", x, y);
} else if (cmd === "rclick") {
  const [x, y] = args.map(Number);
  await mouse("mouseMoved", x, y, { button: "none", clickCount: 0 }); await mouse("mousePressed", x, y, { button: "right" }); await mouse("mouseReleased", x, y, { button: "right" });
} else if (cmd === "key") {
  const k = args[0]; const mods = Number(args[1] || 0);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, modifiers: mods, windowsVirtualKeyCode: k.length === 1 ? k.toUpperCase().charCodeAt(0) : ({ Enter: 13, Escape: 27, Tab: 9 })[k] ?? 0 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, modifiers: mods });
} else if (cmd === "type") {
  await send("Input.insertText", { text: args[0] });
} else if (cmd === "cdp") {
  const r = await send(args[0], JSON.parse(args[1] || "{}"));
  console.log(JSON.stringify(r.result ?? r.error));
} else if (cmd === "shot") {
  const r = await send("Page.captureScreenshot", { format: "png" });
  (await import("node:fs")).writeFileSync(args[0], Buffer.from(r.result.data, "base64"));
}
ws.close();
