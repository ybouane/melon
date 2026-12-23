// Checks element_shot.js (Screenshot ▸ Element) pixel by pixel in a headless Chrome with a throwaway profile: it picks
// with real mouse events, takes the viewport pictures it asks for, puts them together as the app does, and compares
// the result with what was picked. `node tooling/test-element-shot.mjs [case …]` (Node 22+; CHROME=<path> to override).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync, crc32 } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = readFileSync(join(root, "engine/overlay/melon/desktop_shell/shell/element_shot.js"), "utf8");
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const out = process.env.SHOT_OUT; // a directory: keep each result as <case>.png

// MARK: pages

// A block of 20px cells, each with a colour of its own place (so a shifted, repeated or missing part shows).
const cells = `
function color(c, r) { return [40 + (c % 8) * 26, 30 + (r % 16) * 14, 40 + (Math.floor(r / 16) % 8) * 28]; }
function cells(w, h, first = 0) {
  const d = document.createElement('div');
  d.style.cssText = 'position:relative;width:' + w + 'px;height:' + h + 'px;background:#fff';
  let html = '';
  for (let r = 0; r < h / 20; r++) for (let c = 0; c < w / 20; c++)
    html += '<i style="position:absolute;pointer-events:none;left:' + c * 20 + 'px;top:' + r * 20 + 'px;width:20px;height:20px;background:rgb(' + color(c, r + first) + ')"></i>';
  d.innerHTML = html;
  return d;
}`;
const page = (body, css = "") =>
  `<!doctype html><meta charset=utf-8><style>body{margin:0;background:#777;font:12px sans-serif}${css}</style><body><script>${cells}\n${body}</script>`;
const bar = (css) => `{const b=document.createElement('div');b.style.cssText='${css};background:#000;z-index:5';document.body.append(b)}`;
const spacer = (h) => `{const s=document.createElement('div');s.style.height='${h}px';document.body.append(s)}`;
// X.com's timeline: rows placed by translateY, only those near the window in the DOM.
const virtual = (heights) => `
const H = ${JSON.stringify(heights)};
const list = document.createElement('div');
list.id = 'list';
list.style.cssText = 'position:relative;width:400px;margin-left:100px;height:' + H.reduce((a, b) => a + b, 0) + 'px';
document.body.append(list);
const live = new Map();
function render() {
  let top = 0, first = 0;
  H.forEach((h, i) => {
    const y = list.getBoundingClientRect().top + top, near = y + h > -100 && y < innerHeight + 100;
    if (near && !live.has(i)) { const e = cells(400, h, first); e.id = 'item' + i; e.style.position = 'absolute'; e.style.transform = 'translateY(' + top + 'px)'; e.style.top = '0'; list.append(e); live.set(i, e); }
    if (!near && live.has(i)) { live.get(i).remove(); live.delete(i); }
    top += h; first += h / 20;
  });
}
addEventListener('scroll', render, { passive: true }); render();`;

// pick: [x,y] in the viewport; expect: {w,h} of the element in CSS px, its cells counted from row `first`.
const cases = {
  "scrolled-document": {
    html: page(`${spacer(900)}const t=cells(400,300);t.id='t';t.style.marginLeft='100px';document.body.append(t);${spacer(2000)}`),
    setup: "scrollTo(0,800)", pick: [150, 150], expect: { w: 400, h: 300 },
  },
  "taller-than-window-with-fixed-and-sticky": {
    html: page(`${bar("position:fixed;left:0;top:0;width:100%;height:60px")}${bar("position:sticky;top:60px;height:30px")}${spacer(100)}
      const t=cells(400,1800);t.style.marginLeft='100px';document.body.append(t);
      ${bar("position:fixed;left:0;bottom:0;width:100%;height:50px")}${spacer(900)}`),
    setup: "scrollTo(0,400)", pick: [150, 300], expect: { w: 400, h: 1800 },
  },
  "fixed-header-over-small-element": {
    html: page(`${bar("position:fixed;left:0;top:0;width:100%;height:80px")}${spacer(400)}const t=cells(400,200);t.style.marginLeft='100px';document.body.append(t);${spacer(900)}`),
    setup: "scrollTo(0,350)", pick: [150, 200], expect: { w: 400, h: 200 },
  },
  "inside-fixed-panel-on-scrolled-page": {
    html: page(`${spacer(3000)}const p=document.createElement('div');p.style.cssText='position:fixed;left:200px;top:100px';p.append(cells(200,200));document.body.append(p)`),
    setup: "scrollTo(0,1000)", pick: [250, 150], expect: { w: 200, h: 200 },
  },
  "inner-scroller": {
    html: page(`const s=document.createElement('div');s.id='s';s.style.cssText='position:absolute;left:50px;top:80px;width:500px;height:400px;overflow:auto';
      const a=document.createElement('div');a.style.height='300px';const t=cells(400,1400);const b=document.createElement('div');b.style.height='500px';
      s.append(a,t,b);document.body.append(s);${bar("position:absolute;left:0;top:0;width:100%;height:80px")}`, "html,body{height:100%;overflow:hidden}"),
    setup: "s.scrollTop=500", pick: [150, 300], expect: { w: 400, h: 1400 }, after: "s.scrollTop===500",
  },
  "scroller-below-the-fold": {
    html: page(`${spacer(350)}const s=document.createElement('div');s.style.cssText='margin-left:50px;width:500px;height:500px;overflow:auto';
      s.append(cells(400,1200));document.body.append(s);${spacer(900)}`),
    pick: [150, 450], expect: { w: 400, h: 1200 }, after: "scrollY===0",
  },
  "wide-and-tall-in-scroller": {
    html: page(`const s=document.createElement('div');s.style.cssText='margin:40px;width:500px;height:300px;overflow:auto';s.append(cells(1200,800));document.body.append(s)`),
    pick: [150, 150], expect: { w: 1200, h: 800 },
  },
  "virtual-list-item": {
    html: page(`${bar("position:fixed;left:0;top:0;width:100%;height:53px")}${virtual([200, 260, 1600, 300, 240, 400, 300, 500])}${spacer(800)}`),
    setup: "scrollTo(0,600)", pick: [200, 300], expect: { w: 400, h: 1600, first: 23 },
  },
  "virtual-list-whole-column": {
    html: page(`${virtual([300, 500, 400, 600, 300, 500, 400])}`),
    setup: "scrollTo(0,500)", pickScript: "[105, 300]", pickId: "list", expect: { w: 400, h: 3000 },
  },
  "wheel-then-click-without-moving": {
    html: page(`${spacer(100)}for(let i=0;i<8;i++){const t=cells(400,200,i*10);t.style.marginLeft='100px';document.body.append(t)}${spacer(900)}`),
    pick: [150, 150], wheel: 400, expect: { w: 400, h: 200, first: 20 },
  },
  "scaled-ancestor": {
    html: page(`const s=document.createElement('div');s.style.cssText='margin:40px;width:600px;height:400px;overflow:auto';
      const z=document.createElement('div');z.style.cssText='width:600px;height:1500px';const y=document.createElement('div');y.style.cssText='transform:scale(1.5);transform-origin:0 0;width:400px';
      y.append(cells(400,1000));z.append(y);s.append(z);document.body.append(s)`),
    pick: [100, 100], expect: { w: 400, h: 1000, zoom: 1.5 },
  },
  "pinch-zoomed": {
    html: page(`${spacer(300)}const t=cells(400,900);t.style.marginLeft='20px';document.body.append(t);${spacer(900)}`),
    setup: "scrollTo(0,300)", pinch: 2, pick: [200, 300], expect: { w: 400, h: 900 },
  },
  "partly-above-the-window": {
    html: page(`${spacer(400)}const t=cells(400,400);t.style.marginLeft='100px';document.body.append(t);${spacer(1900)}`),
    setup: "scrollTo(0,600)", pick: [150, 100], expect: { w: 400, h: 400 }, after: "scrollY===600",
  },
  "shadow-dom": {
    html: page(`${spacer(200)}const h=document.createElement('div');h.style.marginLeft='100px';const r=h.attachShadow({mode:'open'});r.append(cells(400,900));document.body.append(h);${spacer(900)}`),
    setup: "scrollTo(0,300)", pick: [150, 300], expect: { w: 400, h: 900 },
  },
  "same-origin-iframe": {
    html: page(`const f=document.createElement('iframe');f.style.cssText='margin:100px;width:500px;height:400px;border:0';document.body.append(f);
      const d=f.contentDocument;d.body.style.margin='0';const sp=d.createElement('div');sp.style.height='100px';d.body.append(sp);const t=cells(400,900);d.body.append(d.adoptNode(t));`),
    pick: [150, 300], expect: { w: 400, h: 900 },
  },
  "cross-origin-iframe-is-taken-whole": {
    html: page(`const f=document.createElement('iframe');f.src='data:text/html,<body style="margin:0;background:rgb(1,200,3)"><a href="about:blank" style="display:block;height:300px"></a>';
      f.style.cssText='margin:100px;width:400px;height:300px;border:0';document.body.append(f)`),
    pick: [200, 200], expect: { w: 400, h: 300, solid: [1, 200, 3] },
  },
  "strict-csp": {
    csp: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
    html: page(`const s=document.createElement('div');s.style.cssText='margin:40px;width:500px;height:300px;overflow:auto';s.append(cells(400,800));document.body.append(s)`),
    pick: [100, 100], expect: { w: 400, h: 800 },
  },
};
// Device scale factors, and page zoom (which to the page is a smaller window with more device pixels per CSS px).
const screens = { "1x": [900, 700, 1], "2x": [900, 700, 2], "zoom150-2x": [600, 467, 3], "zoom90": [1000, 778, 0.9] };

// MARK: PNG

function decode(png) {
  let w, h, type, o = 8;
  const data = [];
  while (o < png.length) {
    const n = png.readUInt32BE(o), name = png.toString("latin1", o + 4, o + 8), body = png.subarray(o + 8, o + 8 + n);
    if (name === "IHDR") { w = body.readUInt32BE(0); h = body.readUInt32BE(4); type = body[9]; }
    if (name === "IDAT") data.push(body);
    o += 12 + n;
  }
  const bpp = type === 6 ? 4 : 3, raw = inflateSync(Buffer.concat(data)), line = w * bpp;
  const px = Buffer.alloc(w * h * 4, 255), prev = Buffer.alloc(line), cur = Buffer.alloc(line);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (line + 1)];
    for (let i = 0; i < line; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = raw[y * (line + 1) + 1 + i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) cur.copy(px, (y * w + x) * 4, x * bpp, x * bpp + bpp);
    cur.copy(prev);
  }
  return { w, h, px };
}
function encode({ w, h, px }) {
  const chunk = (name, body) => {
    const b = Buffer.concat([Buffer.from(name), body]), head = Buffer.alloc(4), tail = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    tail.writeUInt32BE(crc32(b) >>> 0);
    return Buffer.concat([head, b, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
// As ScreenshotCapture.swift part/compose and capture.cc OnElementFrame/FinishElement.
function part(shot, t) {
  const k = shot.w / t.vw, r = Math.round;
  const x = Math.max(0, r(t.sx * k)), y = Math.max(0, r(t.sy * k));
  const w = Math.min(shot.w, r((t.sx + t.sw) * k)) - x, h = Math.min(shot.h, r((t.sy + t.sh) * k)) - y;
  return { shot, x, y, w, h, at: [x - r((t.sx - t.dx) * k), y - r((t.sy - t.dy) * k)] };
}
function compose(parts) {
  const l = Math.min(...parts.map((p) => p.at[0])), t = Math.min(...parts.map((p) => p.at[1]));
  const w = Math.max(...parts.map((p) => p.at[0] + p.w)) - l, h = Math.max(...parts.map((p) => p.at[1] + p.h)) - t;
  const px = Buffer.alloc(w * h * 4);
  for (const p of parts)
    for (let y = 0; y < p.h; y++)
      p.shot.px.copy(px, ((p.at[1] - t + y) * w + p.at[0] - l) * 4, ((p.y + y) * p.shot.w + p.x) * 4, ((p.y + y) * p.shot.w + p.x + p.w) * 4);
  return { w, h, px };
}
function check(img, expect, scale) {
  scale *= expect.zoom ?? 1;   // the element's own CSS scale
  const w = Math.round(expect.w * scale), h = Math.round(expect.h * scale);
  if (Math.abs(img.w - w) > 2 || Math.abs(img.h - h) > 2) return `size ${img.w}x${img.h}, expected ${w}x${h}`;
  let bad = 0, total = 0, first = "";
  for (let r = 0; r < expect.h / 20; r++)
    for (let c = 0; c < expect.w / 20; c++) {
      const row = r + (expect.first ?? 0);
      const want = expect.solid ?? [40 + (c % 8) * 26, 30 + (row % 16) * 14, 40 + (Math.floor(row / 16) % 8) * 28];
      // Four points well inside the cell: a shift of a few pixels shows.
      for (const [fx, fy] of [[5, 5], [15, 5], [5, 15], [15, 15]]) {
        const x = Math.min(img.w - 1, Math.floor((c * 20 + fx) * scale)), y = Math.min(img.h - 1, Math.floor((r * 20 + fy) * scale));
        const got = [...img.px.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4)];
        total++;
        if (got[3] !== 255 || want.some((v, i) => Math.abs(v - got[i]) > 6)) {
          bad++;
          first ||= `at cell ${c},${r}: got ${got} want ${want}`;
        }
      }
    }
  return bad ? `${bad}/${total} samples wrong, ${first}` : "";
}

// MARK: Chrome

const server = createServer((req, res) => {
  const c = cases[req.url.slice(1)];
  res.writeHead(c ? 200 : 404, { "content-type": "text/html", ...(c?.csp ? { "content-security-policy": c.csp } : {}) });
  res.end(c?.html ?? "");
}).listen(0);
const profile = mkdtempSync(join(tmpdir(), "element-shot-"));
const browser = spawn(chrome, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--use-mock-keychain", "--force-color-profile=srgb", "--hide-scrollbars", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const endpoint = await new Promise((resolve, reject) => {
  let log = "";
  browser.stderr.on("data", (d) => {
    log += d;
    const m = log.match(/DevTools listening on (ws:\S+)/);
    if (m) resolve(m[1]);
  });
  browser.on("exit", () => reject(new Error("Chrome exited: " + log)));
});
const ws = new WebSocket(endpoint);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const waiting = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (waiting.has(m.id)) {
    const [resolve, reject] = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    waiting.set(++seq, [resolve, reject]);
    ws.send(JSON.stringify({ id: seq, method, params, sessionId }));
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(name, c, screen) {
  const [width, height, dsf] = screens[screen];
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  const run = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  try {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dsf, mobile: false });
    await cdp("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/${name}` });
    await sleep(500);
    if (c.setup) await run(c.setup);
    if (c.pinch) await cdp("Emulation.setPageScaleFactor", { pageScaleFactor: c.pinch });
    await sleep(150);
    const before = await run("JSON.stringify([scrollX,scrollY,document.documentElement.outerHTML.length,document.adoptedStyleSheets.length])");
    await run(script);
    const [x, y] = c.pick ?? (await run(c.pickScript));
    const mouse = (type, extra) => cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
    await mouse("mouseMoved", { button: "none" });
    if (c.wheel) {
      await mouse("mouseWheel", { deltaX: 0, deltaY: c.wheel });
      await sleep(600);
    }
    if (c.pickId) {
      // The column itself has no pixels of its own to point at: the pick is made on it directly.
      await run(`document.elementFromPoint=()=>document.getElementById('${c.pickId}')`);
    }
    await mouse("mousePressed");
    await mouse("mouseReleased");
    if (c.pickId) await run("delete document.elementFromPoint");
    const parts = [];
    for (let i = 0; i < 400; i++) {
      const reply = await run("window.__melonShot.step()");
      if (reply.done || reply.cancel) break;
      if (reply.wait) await sleep(reply.wait);
      if (reply.tile) {
        const { data } = await cdp("Page.captureScreenshot", { format: "png", fromSurface: true });
        parts.push(part(decode(Buffer.from(data, "base64")), reply.tile));
      }
    }
    if (!parts.length) return "nothing captured";
    const img = compose(parts);
    if (out) writeFileSync(join(out, `${name}-${screen}.png`), encode(img));
    const wrong = check(img, c.expect, dsf * (c.pinch ?? 1));
    if (wrong) return `${wrong} (${parts.length} parts)`;
    if (c.after && !(await run(c.after))) return "the page wasn't put back: " + c.after;
    if (c.wheel) return "";
    const now = await run("JSON.stringify([scrollX,scrollY,document.documentElement.outerHTML.length,document.adoptedStyleSheets.length])");
    // The scroll position and the style sheets (the markup's length changes as a virtualised list re-renders).
    const same = (s) => [0, 1, 3].map((i) => JSON.parse(s)[i]).join();
    return same(before) === same(now) ? "" : `the page wasn't put back: ${before} → ${now}`;
  } finally {
    await send("Target.closeTarget", { targetId });
  }
}

let failed = 0;
const only = process.argv.slice(2);
try {
  for (const [name, c] of Object.entries(cases)) {
    if (only.length && !only.includes(name)) continue;
    for (const screen of Object.keys(screens)) {
      const wrong = await run(name, c, screen).catch((e) => e.message);
      if (wrong) failed++;
      console.log(`${wrong ? "FAIL" : "ok  "} ${name} @${screen}${wrong ? ": " + wrong : ""}`);
    }
  }
} finally {
  browser.kill();
  server.close();
  ws.close();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
