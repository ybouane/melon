// node render4k.mjs <worker> <workers>  — 4K60 frames with 8-sample 180° motion blur, 2× supersampled (8K) + Lanczos.
import { open } from "./cdp.mjs";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const [w, W] = process.argv.slice(2).map(Number);
const FPS = 60, SAMPLES = 8, SHUTTER = 0.5;            // 180° shutter = half a frame interval
const tl = JSON.parse(fs.readFileSync("tl.json", "utf8"));
const N = Math.ceil(tl.END * FPS);
const per = Math.ceil(N / W), f0 = w * per, f1 = Math.min(N, f0 + per);
fs.mkdirSync("f4k", { recursive: true }); fs.mkdirSync(`ss${w}`, { recursive: true });
const p = await open({ width: 1920, height: 1080, scale: 4, port: 9400 + w });
await p.goto("file:///tmp/promo/v2/anim-built.html", 2000); await p.eval("window.ready");
const t0 = Date.now();
for (let f = f0; f < f1; f++) {
  const out = `f4k/f${String(f).padStart(5, "0")}.jpg`;
  if (fs.existsSync(out)) continue;
  if (!String(await p.eval("location.href")).includes("anim-built.html")) { console.log(`w${w} page drifted at ${f}, reloading`); await p.goto("file:///tmp/promo/v2/anim-built.html", 2000); await p.eval("window.ready"); }
  const ins = [];
  for (let k = 0; k < SAMPLES; k++) {
    const t = Math.max(0, (f + SHUTTER * ((k + 0.5) / SAMPLES - 0.5)) / FPS);   // centred on the frame time
    await p.eval(`render(${t})`);
    const s = `ss${w}/s${k}.jpg`; await p.shot(s, { format: "jpeg", quality: 95 }); ins.push("-i", s);
  }
  const fc = `${Array.from({length: SAMPLES}, (_, k) => `[${k}]`).join("")}mix=inputs=${SAMPLES}:weights=${Array(SAMPLES).fill(1).join(" ")},scale=3840:2160:flags=lanczos+accurate_rnd+full_chroma_int`;
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...ins, "-filter_complex", fc, "-q:v", "1", "-qmin", "1", out]);
  if (r.status !== 0) { console.error(String(r.stderr)); process.exit(1); }
  if ((f - f0) % 25 === 0) console.log(`w${w} ${f - f0}/${f1 - f0} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}
for (let k = 0; k < SAMPLES; k++) try { fs.unlinkSync(`ss${w}/s${k}.jpg`); } catch {}
console.log(`w${w} DONE`); await p.close();
