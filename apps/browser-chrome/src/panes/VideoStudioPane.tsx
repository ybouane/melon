/**
 * Video Studio — the screen-recording counterpart of the Screenshot Studio, opened in a Little-Melon
 * modal after a recording. It reuses the SAME frame composition (size preset · transparent/gradient
 * background · padding · title · caption) but around a VIDEO, plus a TRIM timeline. Preview and export
 * share one canvas paint loop: the canvas continuously draws the current video frame inside the frame;
 * Save records that canvas (canvas.captureStream → MediaRecorder) over the trimmed range to a .webm.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { Icon, IconButton, Slider, TextButton, TextInput, PanelSection } from "@melon/ui";
import { paneParams } from "./util.js";

const FONTS = ["Inter", "Poppins", "Playfair Display", "Caveat", "Bebas Neue", "Roboto Mono"];
interface Preset { name: string; ratio: number | null }
const PRESETS: Preset[] = [
  { name: "Default", ratio: null },
  { name: "1:1", ratio: 1 },
  { name: "16:9", ratio: 16 / 9 },
  { name: "9:16", ratio: 9 / 16 },
  { name: "4:3", ratio: 4 / 3 },
  { name: "3:4", ratio: 3 / 4 },
];
const GRADIENTS: [string, string][] = [
  ["#667eea", "#764ba2"], ["#f093fb", "#f5576c"], ["#4facfe", "#00f2fe"], ["#43e97b", "#38f9d7"],
  ["#fa709a", "#fee140"], ["#30cfd0", "#330867"], ["#0b0b0d", "#3a3a40"], ["#e2e2e7", "#ffffff"],
];

export function VideoStudioPane(props: IDockviewPanelProps): ReactNode {
  const { resourceId } = paneParams(props);
  const clipId = new URLSearchParams(window.location.search).get("clip") ?? resourceId;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const [ready, setReady] = useState(false);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [trim, setTrim] = useState<[number, number]>([0, 0]);

  const [preset, setPreset] = useState<Preset>(PRESETS[0]!);
  const [padding, setPadding] = useState(48);
  const [gradient, setGradient] = useState<[string, string] | null>(null);
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [titleSize] = useState(40);
  const [captionSize] = useState(22);
  const [exporting, setExporting] = useState(false);
  const [toast, setToast] = useState("");

  // Build the offscreen <video> once.
  useEffect(() => {
    if (!clipId) return;
    const v = document.createElement("video");
    v.src = `/clip/${clipId}`;
    v.crossOrigin = "anonymous";
    v.muted = false;
    v.playsInline = true;
    v.onloadedmetadata = () => {
      setDuration(v.duration || 0);
      setTrim([0, v.duration || 0]);
      setReady(true);
    };
    v.ontimeupdate = () => setCur(v.currentTime);
    videoRef.current = v;
    return () => { v.pause(); v.src = ""; };
  }, [clipId]);

  const sw = videoRef.current?.videoWidth || 1280;
  const sh = videoRef.current?.videoHeight || 720;
  const framed = padding > 0 || title.trim() !== "" || caption.trim() !== "" || preset.ratio != null;

  const geo = useMemo(() => {
    if (!framed) return { w: sw, h: sh, imgX: 0, imgY: 0, titleY: 0, captionY: 0 };
    const titleH = title.trim() ? titleSize * 1.5 : 0;
    const captionH = caption.trim() ? captionSize * 1.6 : 0;
    const innerTop = padding + titleH;
    const baseW = sw + padding * 2;
    const baseH = sh + innerTop + padding + captionH;
    let w = baseW, h = baseH;
    if (preset.ratio != null) {
      if (baseW / baseH < preset.ratio) w = baseH * preset.ratio;
      else h = baseW / preset.ratio;
    }
    const ex = (w - baseW) / 2, ey = (h - baseH) / 2;
    return { w, h, imgX: padding + ex, imgY: innerTop + ey, titleY: padding + titleH / 2 + ey, captionY: innerTop + sh + padding + captionH / 2 + ey };
  }, [sw, sh, framed, padding, title, caption, titleSize, captionSize, preset]);

  // Single paint used by both preview and export.
  const paint = useCallback((ctx: CanvasRenderingContext2D, scale: number) => {
    const v = videoRef.current;
    if (!v) return;
    ctx.save();
    ctx.scale(scale, scale);
    ctx.clearRect(0, 0, geo.w, geo.h);
    if (framed) {
      if (gradient) {
        const g = ctx.createLinearGradient(0, 0, geo.w, geo.h);
        g.addColorStop(0, gradient[0]); g.addColorStop(1, gradient[1]);
        ctx.fillStyle = g; ctx.fillRect(0, 0, geo.w, geo.h);
      }
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      if (title.trim()) { ctx.fillStyle = ink(gradient); ctx.font = `700 ${titleSize}px Poppins, sans-serif`; ctx.fillText(title, geo.w / 2, geo.titleY); }
      if (caption.trim()) { ctx.fillStyle = ink(gradient, 0.82); ctx.font = `400 ${captionSize}px Inter, sans-serif`; ctx.fillText(caption, geo.w / 2, geo.captionY); }
      ctx.save(); ctx.shadowColor = "rgba(0,0,0,.34)"; ctx.shadowBlur = 44; ctx.shadowOffsetY = 20;
      roundRect(ctx, geo.imgX, geo.imgY, sw, sh, 12); ctx.fillStyle = "#000"; ctx.fill(); ctx.restore();
      ctx.save(); roundRect(ctx, geo.imgX, geo.imgY, sw, sh, 12); ctx.clip();
      ctx.drawImage(v, geo.imgX, geo.imgY, sw, sh); ctx.restore();
    } else {
      ctx.drawImage(v, 0, 0, sw, sh);
    }
    ctx.restore();
  }, [geo, framed, gradient, title, caption, titleSize, captionSize, sw, sh]);

  // Preview loop.
  const [view, setView] = useState({ scale: 1, w: 0, h: 0 });
  useEffect(() => {
    const el = wrapRef.current, cv = canvasRef.current;
    if (!el || !cv || !ready) return;
    let raf = 0;
    const fit = () => {
      const scale = Math.min((el.clientWidth - 48) / geo.w, (el.clientHeight - 48) / geo.h, 1);
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(geo.w * scale * dpr); cv.height = Math.round(geo.h * scale * dpr);
      cv.style.width = `${geo.w * scale}px`; cv.style.height = `${geo.h * scale}px`;
      setView({ scale, w: geo.w * scale, h: geo.h * scale });
    };
    fit();
    const ro = new ResizeObserver(fit); ro.observe(el);
    const loop = () => {
      const cx = cv.getContext("2d")!;
      const dpr = window.devicePixelRatio || 1;
      const scale = cv.width / dpr / geo.w;
      cx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(cx, scale);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [ready, geo, paint]);

  // Loop playback within the trim range.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onTime = () => { if (v.currentTime >= trim[1]) { v.currentTime = trim[0]; if (!playing) v.pause(); } };
    v.addEventListener("timeupdate", onTime);
    return () => v.removeEventListener("timeupdate", onTime);
  }, [trim, playing]);

  const togglePlay = () => {
    const v = videoRef.current; if (!v) return;
    if (v.paused) { if (v.currentTime < trim[0] || v.currentTime >= trim[1]) v.currentTime = trim[0]; void v.play(); setPlaying(true); }
    else { v.pause(); setPlaying(false); }
  };
  const seek = (t: number) => { const v = videoRef.current; if (v) { v.currentTime = t; setCur(t); } };

  const flash = (m: string) => { setToast(m); window.setTimeout(() => setToast(""), 1800); };

  // Export: record the canvas over the trimmed range to a .webm.
  const save = async () => {
    const v = videoRef.current, cv = canvasRef.current;
    if (!v || !cv || exporting) return;
    setExporting(true);
    try {
      // Render at full output resolution into an offscreen canvas.
      const out = document.createElement("canvas");
      out.width = Math.round(geo.w); out.height = Math.round(geo.h);
      const octx = out.getContext("2d")!;
      const stream = out.captureStream(30);
      const rec = new MediaRecorder(stream, { mimeType: pickMime(), videoBitsPerSecond: 8_000_000 });
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const done = new Promise<void>((res) => { rec.onstop = () => res(); });
      v.pause(); v.currentTime = trim[0];
      await new Promise((r) => { v.onseeked = () => r(null); });
      rec.start();
      void v.play();
      let raf = 0;
      const draw = () => { paint(octx, 1); if (v.currentTime < trim[1] && !v.paused) raf = requestAnimationFrame(draw); else { cancelAnimationFrame(raf); v.pause(); rec.stop(); } };
      raf = requestAnimationFrame(draw);
      await done;
      const blob = new Blob(chunks, { type: "video/webm" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `Melon Recording ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.webm`;
      a.click();
      flash("Saved");
    } catch {
      flash("Export failed");
    } finally {
      setExporting(false);
      setPlaying(false);
    }
  };

  return (
    <div className="stu-root">
      <style>{CSS}</style>
      <div className="mln-toolbar stu-toolbar">
        <IconButton on={playing} title={playing ? "Pause" : "Play"} onClick={togglePlay}>
          <Icon name={playing ? "stop" : "play"} filled />
        </IconButton>
        <span className="stu-time">{fmt(cur)} / {fmt(duration)}</span>
        <div style={{ flex: 1 }} />
        <TextButton variant="primary" onClick={save} disabled={exporting} title="Export trimmed video">
          <Icon name="download" size={15} /> {exporting ? "Exporting…" : "Save"}
        </TextButton>
      </div>

      <div className="stu-body">
        <div className="stu-stage mln-scroll" ref={wrapRef}>
          <div className="stu-frame" style={{ width: view.w, height: view.h }}>
            <canvas ref={canvasRef} className="stu-canvas" />
          </div>
          {!ready && <div className="stu-loading">Loading recording…</div>}
        </div>

        <aside className="stu-side mln-scroll">
          <PanelSection label="Trim">
            <div className="vid-trim">
              <label className="mln-label">Start {fmt(trim[0])}</label>
              <Slider value={trim[0]} min={0} max={duration || 1} step={0.05} onChange={(t) => { setTrim([Math.min(t, trim[1] - 0.1), trim[1]]); seek(t); }} />
              <label className="mln-label">End {fmt(trim[1])}</label>
              <Slider value={trim[1]} min={0} max={duration || 1} step={0.05} onChange={(t) => setTrim([trim[0], Math.max(t, trim[0] + 0.1)])} />
            </div>
          </PanelSection>
          <PanelSection label="Size">
            <div className="stu-presets">
              {PRESETS.map((p) => (
                <button key={p.name} className={`stu-preset${preset.name === p.name ? " is-on" : ""}`} onClick={() => setPreset(p)}>{p.name}</button>
              ))}
            </div>
          </PanelSection>
          <PanelSection label="Background">
            <div className="stu-grads">
              <button className={`stu-grad stu-grad--none${gradient === null ? " is-on" : ""}`} title="Transparent" onClick={() => setGradient(null)} />
              {GRADIENTS.map((g, i) => (
                <button key={i} className={`stu-grad${gradient === g ? " is-on" : ""}`} style={{ background: `linear-gradient(135deg, ${g[0]}, ${g[1]})` }} onClick={() => setGradient(g)} />
              ))}
            </div>
          </PanelSection>
          <PanelSection label="Padding">
            <Slider value={padding} min={0} max={260} onChange={setPadding} />
          </PanelSection>
          <PanelSection label="Title"><TextInput value={title} onChange={setTitle} placeholder="Add a title above…" /></PanelSection>
          <PanelSection label="Caption"><TextInput value={caption} onChange={setCaption} placeholder="Add a caption below…" /></PanelSection>
        </aside>
      </div>
      {toast && <div className="mln-toast">{toast}</div>}
    </div>
  );
}

function pickMime(): string {
  for (const m of ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
  }
  return "video/webm";
}
function fmt(t: number): string {
  if (!isFinite(t)) return "0:00";
  const s = Math.floor(t % 60), m = Math.floor(t / 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
function ink(g: [string, string] | null, a = 1): string {
  if (!g) return `rgba(255,255,255,${a})`;
  const lum = (h: string) => { const n = parseInt(h.slice(1), 16); return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255; };
  return (lum(g[0]) + lum(g[1])) / 2 < 0.55 ? `rgba(255,255,255,${a})` : `rgba(20,20,22,${a})`;
}
function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath(); ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr); ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr); ctx.arcTo(x, y, x + w, y, rr); ctx.closePath();
}

const CSS = `
.stu-root{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:13px/1.4 var(--font-ui)}
.stu-time{font:600 12px/1 var(--font-mono);color:var(--text-muted);margin-left:6px}
.stu-body{flex:1;display:flex;min-height:0}
.stu-stage{flex:1;display:flex;align-items:center;justify-content:center;overflow:auto;background:radial-gradient(circle at 50% 0%, #1f2024, var(--bg-sunken));padding:24px;position:relative}
.stu-frame{position:relative;background-image:
  linear-gradient(45deg,rgba(255,255,255,.06) 25%,transparent 25%,transparent 75%,rgba(255,255,255,.06) 75%),
  linear-gradient(45deg,rgba(255,255,255,.06) 25%,transparent 25%,transparent 75%,rgba(255,255,255,.06) 75%);
  background-size:18px 18px;background-position:0 0,9px 9px;background-color:#2b2c31;border-radius:8px}
.stu-canvas{display:block;border-radius:8px}
.stu-loading{position:absolute;color:var(--text-faint)}
.stu-side{width:248px;background:var(--bg-panel);border-left:1px solid var(--border-subtle);padding:16px;overflow-y:auto}
.stu-presets{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px}
.stu-preset{height:30px;border:1px solid var(--border);background:var(--bg-raised);color:var(--text-muted);border-radius:8px;cursor:pointer;font:600 11.5px/1 var(--font-ui)}
.stu-preset.is-on{background:var(--accent-grad);border-color:transparent;color:#fff}
.stu-grads{display:grid;grid-template-columns:repeat(4,1fr);gap:7px}
.stu-grad{height:34px;border-radius:9px;border:2px solid transparent;cursor:pointer}
.stu-grad.is-on{border-color:var(--bg-panel);box-shadow:0 0 0 2px var(--accent)}
.stu-grad--none{background:
  linear-gradient(45deg,#3a3b40 25%,transparent 25%,transparent 75%,#3a3b40 75%) 0 0/12px 12px,
  linear-gradient(45deg,#3a3b40 25%,#222327 25%,#222327 75%,#3a3b40 75%) 6px 6px/12px 12px,#222327}
.vid-trim{display:flex;flex-direction:column;gap:4px}
`;
