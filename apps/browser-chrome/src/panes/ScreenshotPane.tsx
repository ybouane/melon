/**
 * Screenshot editor (PLAN.md "easy screenshotting" → state-of-the-art, shareable). A web pane opened
 * as a native tool tab after a capture: the native shell stashes the PNG on the Core and opens
 * ?tool=screenshot&shot=<id>; we fetch /shot/<id> and edit it on a canvas.
 *
 * Features: size PRESETS (default = raw screenshot, or 1:1 / 16:9 / 9:16 / 4:3 / 3:4 + social sizes —
 * which reveal a gradient BACKGROUND + adjustable PADDING and a rounded, shadowed device-style frame);
 * CROP; freehand PEN with automatic SMOOTHING; ARROW whose head scales naturally with length+thickness;
 * RECTANGLE/HIGHLIGHT; TEXT with a choice of Google fonts; adjustable THICKNESS and COLOR. Export by
 * Copy (clipboard) or Download (PNG). Every control is a full-size clickable button.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { paneParams } from "./util.js";

// ── Fonts (loaded from Google Fonts; the engine has network) ────────────────────────────────────────
const FONTS = ["Inter", "Poppins", "Playfair Display", "Caveat", "Bebas Neue", "Roboto Mono"];
function useGoogleFonts(): void {
  useEffect(() => {
    const id = "melon-gfonts";
    if (document.getElementById(id)) return;
    const link = document.createElement("link");
    link.id = id;
    link.rel = "stylesheet";
    link.href =
      "https://fonts.googleapis.com/css2?" +
      FONTS.map((f) => `family=${f.replace(/ /g, "+")}:wght@400;600;700`).join("&") +
      "&display=swap";
    document.head.appendChild(link);
  }, []);
}

// ── Model ───────────────────────────────────────────────────────────────────────────────────────────
type Tool = "select" | "crop" | "pen" | "arrow" | "rect" | "text";
interface Pt { x: number; y: number }
type Annotation =
  | { kind: "pen"; color: string; width: number; points: Pt[] }
  | { kind: "arrow"; color: string; width: number; a: Pt; b: Pt }
  | { kind: "rect"; color: string; width: number; a: Pt; b: Pt }
  | { kind: "text"; color: string; size: number; font: string; pos: Pt; text: string };

interface Preset { name: string; ratio: number | null } // ratio = w/h; null = default (raw)
const PRESETS: Preset[] = [
  { name: "Default", ratio: null },
  { name: "1:1", ratio: 1 },
  { name: "16:9", ratio: 16 / 9 },
  { name: "9:16", ratio: 9 / 16 },
  { name: "4:3", ratio: 4 / 3 },
  { name: "3:4", ratio: 3 / 4 },
  { name: "X Post", ratio: 16 / 9 },
  { name: "IG Square", ratio: 1 },
  { name: "IG Story", ratio: 9 / 16 },
];
const GRADIENTS: [string, string][] = [
  ["#667eea", "#764ba2"],
  ["#f093fb", "#f5576c"],
  ["#4facfe", "#00f2fe"],
  ["#43e97b", "#38f9d7"],
  ["#fa709a", "#fee140"],
  ["#30cfd0", "#330867"],
  ["#1a1a1a", "#434343"],
  ["#e0e0e0", "#ffffff"],
];
const COLORS = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#007aff", "#5856d6", "#ffffff", "#1a1a1a"];

export function ScreenshotPane(props: IDockviewPanelProps): ReactNode {
  useGoogleFonts();
  const { resourceId } = paneParams(props);
  const shotId = new URLSearchParams(window.location.search).get("shot") ?? resourceId;

  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [tool, setTool] = useState<Tool>("arrow");
  const [color, setColor] = useState(COLORS[0]!);
  const [width, setWidth] = useState(6);
  const [font, setFont] = useState(FONTS[0]!);
  const [preset, setPreset] = useState<Preset>(PRESETS[0]!);
  const [padding, setPadding] = useState(64);
  const [gradient, setGradient] = useState<[string, string]>(GRADIENTS[0]!);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [crop, setCrop] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [cropDraft, setCropDraft] = useState<{ a: Pt; b: Pt } | null>(null);
  const [textEdit, setTextEdit] = useState<{ pos: Pt; value: string } | null>(null);
  const [toast, setToast] = useState("");

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const framed = preset.ratio != null;

  // Load the captured image from the Core's transient stash.
  useEffect(() => {
    if (!shotId) return;
    const im = new Image();
    im.onload = () => setImg(im);
    im.src = `/shot/${shotId}`;
  }, [shotId]);

  // The source rect after crop (image-space).
  const srcRect = useMemo(() => {
    if (!img) return { x: 0, y: 0, w: 0, h: 0 };
    return crop ?? { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight };
  }, [img, crop]);

  // Output dimensions: framed presets pad the cropped image to the chosen aspect ratio.
  const out = useMemo(() => {
    const iw = srcRect.w || 1;
    const ih = srcRect.h || 1;
    if (!framed) return { w: iw, h: ih, imgX: 0, imgY: 0, imgW: iw, imgH: ih };
    const pad = padding;
    const innerW = iw;
    const innerH = ih;
    // Grow the frame to the requested ratio around the padded image.
    let w = innerW + pad * 2;
    let h = innerH + pad * 2;
    const r = preset.ratio!;
    if (w / h < r) w = h * r;
    else h = w / r;
    return { w, h, imgX: (w - innerW) / 2, imgY: (h - innerH) / 2, imgW: innerW, imgH: innerH };
  }, [srcRect, framed, padding, preset]);

  // ── Drawing ─────────────────────────────────────────────────────────────────────────────────────
  const paint = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number) => {
      if (!img) return;
      ctx.save();
      ctx.scale(scale, scale);
      ctx.clearRect(0, 0, out.w, out.h);

      if (framed) {
        const g = ctx.createLinearGradient(0, 0, out.w, out.h);
        g.addColorStop(0, gradient[0]);
        g.addColorStop(1, gradient[1]);
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, out.w, out.h);
        // Rounded, shadowed "device" frame around the screenshot.
        ctx.save();
        ctx.shadowColor = "rgba(0,0,0,0.35)";
        ctx.shadowBlur = 40;
        ctx.shadowOffsetY = 18;
        roundRect(ctx, out.imgX, out.imgY, out.imgW, out.imgH, 14);
        ctx.fillStyle = "#000";
        ctx.fill();
        ctx.restore();
        roundRect(ctx, out.imgX, out.imgY, out.imgW, out.imgH, 14);
        ctx.clip();
      }
      ctx.drawImage(img, srcRect.x, srcRect.y, srcRect.w, srcRect.h, out.imgX, out.imgY, out.imgW, out.imgH);
      ctx.restore();

      // Annotations live in OUTPUT space (already offset by imgX/imgY at creation).
      ctx.save();
      ctx.scale(scale, scale);
      for (const a of annotations) drawAnnotation(ctx, a);
      if (draft) drawAnnotation(ctx, draft);
      ctx.restore();
    },
    [img, out, framed, gradient, srcRect, annotations, draft],
  );

  // Render to the on-screen canvas at a fit-to-wrapper scale.
  const [view, setView] = useState({ scale: 1, w: 0, h: 0 });
  useEffect(() => {
    const el = wrapRef.current;
    const cv = canvasRef.current;
    if (!el || !cv || !img) return;
    const fit = () => {
      const aw = el.clientWidth - 32;
      const ah = el.clientHeight - 32;
      const scale = Math.min(aw / out.w, ah / out.h, 1);
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(out.w * scale * dpr);
      cv.height = Math.round(out.h * scale * dpr);
      cv.style.width = `${out.w * scale}px`;
      cv.style.height = `${out.h * scale}px`;
      const ctx = cv.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(ctx, scale);
      setView({ scale, w: out.w * scale, h: out.h * scale });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [img, out, paint]);

  // ── Pointer → output coordinates ─────────────────────────────────────────────────────────────────
  const toOut = (e: React.PointerEvent): Pt => {
    const cv = canvasRef.current!;
    const r = cv.getBoundingClientRect();
    return { x: (e.clientX - r.left) / view.scale, y: (e.clientY - r.top) / view.scale };
  };

  const onDown = (e: React.PointerEvent) => {
    if (!img) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = toOut(e);
    if (tool === "crop") {
      setCropDraft({ a: p, b: p });
    } else if (tool === "text") {
      setTextEdit({ pos: p, value: "" });
    } else if (tool === "pen") {
      setDraft({ kind: "pen", color, width, points: [p] });
    } else if (tool === "arrow") {
      setDraft({ kind: "arrow", color, width, a: p, b: p });
    } else if (tool === "rect") {
      setDraft({ kind: "rect", color, width, a: p, b: p });
    }
  };
  const onMove = (e: React.PointerEvent) => {
    if (!img) return;
    const p = toOut(e);
    if (cropDraft) setCropDraft((c) => (c ? { ...c, b: p } : c));
    else if (draft?.kind === "pen") setDraft({ ...draft, points: [...draft.points, p] });
    else if (draft?.kind === "arrow") setDraft({ ...draft, b: p });
    else if (draft?.kind === "rect") setDraft({ ...draft, b: p });
  };
  const onUp = () => {
    if (cropDraft) {
      const { a, b } = cropDraft;
      // Convert the output-space crop rect back to IMAGE space (only meaningful unframed).
      const x = Math.min(a.x, b.x) - out.imgX;
      const y = Math.min(a.y, b.y) - out.imgY;
      const w = Math.abs(b.x - a.x);
      const h = Math.abs(b.y - a.y);
      if (w > 8 && h > 8) {
        const sx = srcRect.w / out.imgW;
        setCrop({ x: srcRect.x + x * sx, y: srcRect.y + y * sx, w: w * sx, h: h * sx });
      }
      setCropDraft(null);
      setTool("arrow");
      return;
    }
    if (draft) {
      if (draft.kind === "pen" && draft.points.length < 2) {
        // ignore stray dot
      } else if ((draft.kind === "arrow" || draft.kind === "rect") && dist(draft.a, draft.b) < 4) {
        // ignore tiny
      } else {
        setAnnotations((a) => [...a, draft]);
      }
      setDraft(null);
    }
  };

  const commitText = () => {
    if (textEdit && textEdit.value.trim()) {
      setAnnotations((a) => [
        ...a,
        { kind: "text", color, size: Math.max(16, width * 4), font, pos: textEdit.pos, text: textEdit.value },
      ]);
    }
    setTextEdit(null);
  };

  // ── Export ──────────────────────────────────────────────────────────────────────────────────────
  const renderFull = (): HTMLCanvasElement => {
    const c = document.createElement("canvas");
    c.width = Math.round(out.w);
    c.height = Math.round(out.h);
    const ctx = c.getContext("2d")!;
    paint(ctx, 1);
    return c;
  };
  const copy = async () => {
    try {
      const blob = await new Promise<Blob | null>((res) => renderFull().toBlob(res, "image/png"));
      if (blob && "clipboard" in navigator && "write" in navigator.clipboard) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        flash("Copied to clipboard");
      }
    } catch {
      flash("Copy failed");
    }
  };
  const download = () => {
    const url = renderFull().toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = `Melon Screenshot ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`;
    a.click();
    flash("Saved");
  };
  const flash = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(""), 1600);
  };

  const undo = () => setAnnotations((a) => a.slice(0, -1));

  // ── UI ──────────────────────────────────────────────────────────────────────────────────────────
  return (
    <div className="shot-root">
      <style>{CSS}</style>
      <div className="shot-toolbar">
        <div className="shot-group">
          {(["select", "crop", "pen", "arrow", "rect", "text"] as Tool[]).map((t) => (
            <button key={t} className={`shot-btn ${tool === t ? "on" : ""}`} onClick={() => setTool(t)} title={t}>
              {TOOL_ICON[t]}
            </button>
          ))}
        </div>
        <div className="shot-sep" />
        <div className="shot-group">
          {COLORS.map((c) => (
            <button
              key={c}
              className={`shot-swatch ${color === c ? "on" : ""}`}
              style={{ background: c }}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
        <div className="shot-sep" />
        <label className="shot-thick">
          <span>Thickness</span>
          <input type="range" min={2} max={28} value={width} onChange={(e) => setWidth(Number(e.target.value))} />
        </label>
        {tool === "text" && (
          <select className="shot-select" value={font} onChange={(e) => setFont(e.target.value)}>
            {FONTS.map((f) => (
              <option key={f} value={f} style={{ fontFamily: f }}>
                {f}
              </option>
            ))}
          </select>
        )}
        <div className="shot-spacer" />
        <button className="shot-btn wide" onClick={undo} disabled={!annotations.length} title="Undo">
          ⤺ Undo
        </button>
        <button className="shot-btn wide" onClick={copy} title="Copy">
          Copy
        </button>
        <button className="shot-btn wide primary" onClick={download} title="Save PNG">
          Save
        </button>
      </div>

      <div className="shot-body">
        <div className="shot-canvas-wrap" ref={wrapRef}>
          <div className="shot-stage" style={{ width: view.w, height: view.h }}>
            <canvas
              ref={canvasRef}
              className="shot-canvas"
              style={{ cursor: tool === "select" ? "default" : "crosshair" }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
            />
            {cropDraft && (
              <div
                className="shot-croprect"
                style={cropStyle(cropDraft, view.scale)}
              />
            )}
            {textEdit && (
              <input
                className="shot-textinput"
                autoFocus
                value={textEdit.value}
                style={{
                  left: textEdit.pos.x * view.scale,
                  top: textEdit.pos.y * view.scale,
                  color,
                  fontFamily: font,
                  fontSize: Math.max(16, width * 4) * view.scale,
                }}
                onChange={(e) => setTextEdit({ ...textEdit, value: e.target.value })}
                onBlur={commitText}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitText();
                  if (e.key === "Escape") setTextEdit(null);
                }}
              />
            )}
          </div>
          {!img && <div className="shot-loading">Loading capture…</div>}
        </div>

        <div className="shot-side">
          <div className="shot-side-title">Size</div>
          <div className="shot-presets">
            {PRESETS.map((p) => (
              <button
                key={p.name}
                className={`shot-preset ${preset.name === p.name ? "on" : ""}`}
                onClick={() => setPreset(p)}
              >
                {p.name}
              </button>
            ))}
          </div>
          {framed && (
            <>
              <div className="shot-side-title">Padding</div>
              <input
                className="shot-range"
                type="range"
                min={0}
                max={240}
                value={padding}
                onChange={(e) => setPadding(Number(e.target.value))}
              />
              <div className="shot-side-title">Background</div>
              <div className="shot-grads">
                {GRADIENTS.map((g, i) => (
                  <button
                    key={i}
                    className={`shot-grad ${gradient === g ? "on" : ""}`}
                    style={{ background: `linear-gradient(135deg, ${g[0]}, ${g[1]})` }}
                    onClick={() => setGradient(g)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </div>
      {toast && <div className="shot-toast">{toast}</div>}
    </div>
  );
}

// ── Canvas helpers ──────────────────────────────────────────────────────────────────────────────────
function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
function dist(a: Pt, b: Pt): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}
function drawAnnotation(ctx: CanvasRenderingContext2D, a: Annotation): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (a.kind === "pen") {
    ctx.strokeStyle = a.color;
    ctx.lineWidth = a.width;
    smoothStroke(ctx, a.points);
  } else if (a.kind === "rect") {
    ctx.strokeStyle = a.color;
    ctx.lineWidth = a.width;
    ctx.strokeRect(Math.min(a.a.x, a.b.x), Math.min(a.a.y, a.b.y), Math.abs(a.b.x - a.a.x), Math.abs(a.b.y - a.a.y));
  } else if (a.kind === "arrow") {
    drawArrow(ctx, a.a, a.b, a.color, a.width);
  } else if (a.kind === "text") {
    ctx.fillStyle = a.color;
    ctx.font = `600 ${a.size}px "${a.font}", sans-serif`;
    ctx.textBaseline = "top";
    ctx.fillText(a.text, a.pos.x, a.pos.y);
  }
}
/** Freehand stroke smoothed through midpoints (quadratic) — removes the jaggies. */
function smoothStroke(ctx: CanvasRenderingContext2D, pts: Pt[]): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < pts.length - 1; i++) {
    const mid = { x: (pts[i]!.x + pts[i + 1]!.x) / 2, y: (pts[i]!.y + pts[i + 1]!.y) / 2 };
    ctx.quadraticCurveTo(pts[i]!.x, pts[i]!.y, mid.x, mid.y);
  }
  ctx.lineTo(pts[pts.length - 1]!.x, pts[pts.length - 1]!.y);
  ctx.stroke();
}
/** Arrow whose head scales naturally with both the shaft length and the stroke width. */
function drawArrow(ctx: CanvasRenderingContext2D, a: Pt, b: Pt, color: string, width: number): void {
  const len = dist(a, b);
  const head = Math.min(len * 0.4, width * 3.2 + 10);
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const tip = b;
  const back = { x: b.x - Math.cos(ang) * head * 0.8, y: b.y - Math.sin(ang) * head * 0.8 };
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(back.x, back.y);
  ctx.stroke();
  const wing = head * 0.5;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - Math.cos(ang - 0.5) * head, tip.y - Math.sin(ang - 0.5) * head);
  ctx.lineTo(tip.x - Math.cos(ang) * head * 0.7, tip.y - Math.sin(ang) * head * 0.7);
  ctx.lineTo(tip.x - Math.cos(ang + 0.5) * head, tip.y - Math.sin(ang + 0.5) * head);
  ctx.closePath();
  ctx.fill();
  void wing;
}
function cropStyle(c: { a: Pt; b: Pt }, scale: number): React.CSSProperties {
  return {
    left: Math.min(c.a.x, c.b.x) * scale,
    top: Math.min(c.a.y, c.b.y) * scale,
    width: Math.abs(c.b.x - c.a.x) * scale,
    height: Math.abs(c.b.y - c.a.y) * scale,
  };
}

const TOOL_ICON: Record<Tool, string> = {
  select: "⤢",
  crop: "⛶",
  pen: "✎",
  arrow: "↗",
  rect: "▭",
  text: "T",
};

const CSS = `
.shot-root{position:absolute;inset:0;display:flex;flex-direction:column;background:#161719;color:#e6e7ea;font:13px/1.4 var(--font-sans,system-ui)}
.shot-toolbar{display:flex;align-items:center;gap:8px;padding:8px 12px;background:#1d1f22;border-bottom:1px solid #2a2c30;flex-wrap:wrap}
.shot-group{display:flex;gap:4px}
.shot-sep{width:1px;height:24px;background:#2f3236;margin:0 4px}
.shot-spacer{flex:1}
.shot-btn{min-width:38px;height:34px;padding:0 10px;border:1px solid #34373c;background:#26282c;color:#e6e7ea;border-radius:9px;cursor:pointer;font-size:15px;display:flex;align-items:center;justify-content:center}
.shot-btn.wide{font-size:13px}
.shot-btn:hover{background:#303338}
.shot-btn.on{background:#3b6ef5;border-color:#3b6ef5;color:#fff}
.shot-btn.primary{background:#34c759;border-color:#34c759;color:#06210f;font-weight:700}
.shot-btn:disabled{opacity:.4;cursor:default}
.shot-swatch{width:26px;height:26px;border-radius:7px;border:2px solid transparent;cursor:pointer}
.shot-swatch.on{border-color:#fff;box-shadow:0 0 0 2px #3b6ef5}
.shot-thick{display:flex;align-items:center;gap:8px;font-size:11px;color:#aeb2b8}
.shot-thick input{width:110px}
.shot-select{height:34px;border-radius:9px;background:#26282c;color:#e6e7ea;border:1px solid #34373c;padding:0 8px}
.shot-body{flex:1;display:flex;min-height:0}
.shot-canvas-wrap{flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;background:#0f1011;position:relative}
.shot-stage{position:relative}
.shot-canvas{display:block;border-radius:6px;box-shadow:0 8px 40px rgba(0,0,0,.5)}
.shot-croprect{position:absolute;border:1.5px dashed #fff;background:rgba(59,110,245,.12);pointer-events:none}
.shot-textinput{position:absolute;background:transparent;border:1px dashed rgba(255,255,255,.5);outline:none;padding:0 2px;min-width:40px;transform:translateY(-2px)}
.shot-loading{position:absolute;color:#8a8f96}
.shot-side{width:200px;background:#1a1c1f;border-left:1px solid #2a2c30;padding:14px;overflow:auto}
.shot-side-title{font-size:10px;font-weight:600;letter-spacing:.04em;color:#7b8088;text-transform:uppercase;margin:12px 0 8px}
.shot-side-title:first-child{margin-top:0}
.shot-presets{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.shot-preset{height:32px;border:1px solid #34373c;background:#26282c;color:#cfd2d6;border-radius:8px;cursor:pointer;font-size:12px}
.shot-preset:hover{background:#303338}
.shot-preset.on{background:#3b6ef5;border-color:#3b6ef5;color:#fff}
.shot-range{width:100%}
.shot-grads{display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:6px}
.shot-grad{height:30px;border-radius:8px;border:2px solid transparent;cursor:pointer}
.shot-grad.on{border-color:#fff;box-shadow:0 0 0 2px #3b6ef5}
.shot-toast{position:absolute;bottom:18px;left:50%;transform:translateX(-50%);background:#2b2e33;border:1px solid #3a3d42;padding:8px 16px;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.5)}
`;
