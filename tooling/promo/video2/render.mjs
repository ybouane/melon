// node render.mjs preview t1,t2,...   |   node render.mjs frames <fps>
import { open } from "./cdp.mjs";
import fs from "node:fs";
const [mode, arg] = process.argv.slice(2);
const tl = fs.readFileSync("tl.json", "utf8");
fs.writeFileSync("anim-built.html", fs.readFileSync("anim.html", "utf8").replace("TIMELINE", tl));
const p = await open({ width: 1920, height: 1080, scale: 1 });
await p.goto("file:///tmp/promo/v2/anim-built.html", 1500);
console.log("ready", await p.eval("window.ready"));
const err = await p.eval("window.__err||''"); if (err) console.log(err);
if (mode === "preview") {
  fs.mkdirSync("prev", { recursive: true });
  for (const t of arg.split(",").map(Number)) { await p.eval(`render(${t})`); await p.shot(`prev/t${t.toFixed(2)}.jpg`, { format: "jpeg", quality: 85 }); }
} else {
  const fps = +arg || 30, END = JSON.parse(tl).END, n = Math.ceil(END * fps);
  fs.mkdirSync("frames", { recursive: true });
  const t0 = Date.now();
  for (let i = 0; i < n; i++) { await p.eval(`render(${(i / fps).toFixed(4)})`); await p.shot(`frames/f${String(i).padStart(5, "0")}.jpg`, { format: "jpeg", quality: 93 }); if (i % 100 === 0) console.log(i, "/", n, ((Date.now() - t0) / 1000).toFixed(0) + "s"); }
}
await p.close();
