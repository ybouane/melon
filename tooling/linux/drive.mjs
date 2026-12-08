// Drives the shell UI of a Melon running on the VM through DevTools (tunnel: tooling/linux/tunnel.sh). Node 22+.
//   node drive.mjs eval '<js>'            evaluate in the shell page, print the result
//   node drive.mjs click X Y | key KEY | type TEXT | shot FILE | targets
const port = process.env.MELON_CDP_PORT || "19222";
const base = `http://127.0.0.1:${port}`;
const targets = await (await fetch(`${base}/json`)).json();
// MELON_CDP_URL picks a window (e.g. "window=private"); the default is the first normal window.
const shells = targets.filter((t) => t.type === "page" && t.url.startsWith("chrome://melon-shell"));
// MELON_CDP_PAGE=<substring of url or title> drives a page target instead (a web page or a tool tab); MELON_GESTURE=1 evaluates as a user gesture.
const page = process.env.MELON_CDP_PAGE ? targets.find((t) => t.type === "page" && (t.url + t.title).includes(process.env.MELON_CDP_PAGE)) : process.env.MELON_CDP_URL ? shells.find((t) => t.url.includes(process.env.MELON_CDP_URL)) : shells.find((t) => !t.url.includes("window=")) ?? shells[0];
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
  const r = await send("Runtime.evaluate", { expression: args[0], awaitPromise: true, returnByValue: true, userGesture: process.env.MELON_GESTURE === "1" });
  console.log(JSON.stringify(r.result?.result?.value ?? r.result));
} else if (cmd === "click") {
  const [x, y] = args.map(Number);
  await mouse("mouseMoved", x, y, { button: "none", clickCount: 0 }); await mouse("mousePressed", x, y); await mouse("mouseReleased", x, y);
} else if (cmd === "rclick") {
  const [x, y] = args.map(Number);
  await mouse("mouseMoved", x, y, { button: "none", clickCount: 0 }); await mouse("mousePressed", x, y, { button: "right" }); await mouse("mouseReleased", x, y, { button: "right" });
} else if (cmd === "key") {
  // key NAME [modifiers: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift]; punctuation uses the physical (OEM) virtual key codes.
  const k = args[0]; const mods = Number(args[1] || 0);
  const named = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, F11: 122, F12: 123, ",": 188, ".": 190, "/": 191, "[": 219, "]": 221, "\\": 220, ";": 186, "=": 187, "-": 189, "`": 192, "'": 222, " ": 32 };
  const vk = named[k] ?? (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0);
  const text = k.length === 1 && !(mods & 6) ? k : undefined;
  await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, code: k.length === 1 && /[a-z]/i.test(k) ? `Key${k.toUpperCase()}` : undefined, modifiers: mods, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, text });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, modifiers: mods, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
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
