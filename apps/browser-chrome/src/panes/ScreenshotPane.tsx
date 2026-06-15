/**
 * Screenshot Studio (PLAN.md "easy screenshotting" → premium, shareable). Opened in a Little-Melon
 * modal after a capture (the native shell stashes the PNG on the Core; we fetch /shot/<id>).
 *
 * Composition: the screenshot keeps its OWN aspect ratio; an optional PADDING + GRADIENT background
 * frame surrounds it, with an optional TITLE above and CAPTION below (each with its own font + size).
 * The background is only dropped when padding is 0 AND there is no title AND no caption (then export is
 * the raw screenshot). Annotations (pen · arrow · rectangle · highlight) are stored in SCREENSHOT
 * coordinates, so they stay pinned to the shot when padding / title / caption change. Undo/redo via
 * ⌘Z / ⇧⌘Z (and toolbar). Export by Copy or Save (PNG). All controls come from the shared @melon/ui kit.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { Icon, IconButton, Slider, Swatch, TextButton, TextInput, PanelSection } from "@melon/ui";
import { paneParams } from "./util.js";
import { saveBlob, getAutosave, setAutosave } from "./save.js";

// ── Fonts (self-hosted in /public/fonts, linked from index.html → instant, offline) ─────────────────
const FONTS = ["Inter", "Poppins", "Playfair Display", "Bebas Neue", "Caveat", "Kalam", "Dancing Script", "Permanent Marker"];
/** Force the canvas-needed faces to load, then repaint (canvas can only draw a LOADED font). */
function useFontsReady(onReady: () => void): void {
  useEffect(() => {
    let alive = true;
    const want = FONTS.flatMap((f) => [`400 24px "${f}"`, `700 24px "${f}"`]);
    Promise.all(want.map((s) => (document.fonts ? document.fonts.load(s).catch(() => {}) : Promise.resolve())))
      .then(() => { if (alive) onReady(); });
    document.fonts?.ready.then(() => { if (alive) onReady(); });
    return () => { alive = false; };
  }, [onReady]);
}

// ── Model ───────────────────────────────────────────────────────────────────────────────────────────
type Tool = "crop" | "pen" | "highlight" | "arrow" | "rect";
interface Pt { x: number; y: number }
type Annotation =
  | { kind: "pen"; color: string; width: number; points: Pt[] }
  | { kind: "highlight"; color: string; width: number; points: Pt[] }
  | { kind: "arrow"; color: string; width: number; a: Pt; b: Pt }
  | { kind: "rect"; color: string; width: number; a: Pt; b: Pt };
type Crop = { x: number; y: number; w: number; h: number };
interface EditorState { annotations: Annotation[]; crop: Crop | null }

const GRADIENTS: [string, string][] = [
  ["#667eea", "#764ba2"],
  ["#f093fb", "#f5576c"],
  ["#4facfe", "#00f2fe"],
  ["#43e97b", "#38f9d7"],
  ["#fa709a", "#fee140"],
  ["#30cfd0", "#330867"],
  ["#0b0b0d", "#3a3a40"],
  ["#e2e2e7", "#ffffff"],
];
const COLORS = ["#ff3b30", "#ff9500", "#ffd60a", "#34c759", "#0a84ff", "#5e5ce6", "#ffffff", "#1c1c1e"];
// Output aspect-ratio presets (Default = keep the screenshot's own ratio). A preset grows the frame to
// that ratio with the (padded, titled) screenshot centered — for square/social exports.
// `ratio` grows the frame to that aspect ratio; `exact` (social) also fixes the EXPORT pixel size to
// the platform's real dimensions. Default keeps the screenshot's own ratio.
interface Preset { name: string; ratio: number | null; exact?: [number, number] }
const PRESETS: Preset[] = [
  { name: "Default", ratio: null },
  { name: "1:1", ratio: 1 },
  { name: "16:9", ratio: 16 / 9 },
  { name: "9:16", ratio: 9 / 16 },
  { name: "4:3", ratio: 4 / 3 },
  { name: "3:4", ratio: 3 / 4 },
];
const TOOLS: { id: Tool; icon: string; label: string }[] = [
  { id: "crop", icon: "crop", label: "Crop" },
  { id: "pen", icon: "pen", label: "Pen" },
  { id: "highlight", icon: "highlight", label: "Highlighter" },
  { id: "arrow", icon: "arrow", label: "Arrow" },
  { id: "rect", icon: "rect", label: "Rectangle" },
];

// Remembered style settings (fonts, background, sizes…) — persisted per Core origin so the editor
// reopens with your last choices.
const PREFS_KEY = "melon.shotStudio.prefs";
function loadPrefs(): Record<string, unknown> {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"); } catch { return {}; }
}

/** Font picker that renders the selected font AND every option in its own typeface (a real preview). */
function FontPicker({ value, onChange }: { value: string; onChange: (f: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div className="stu-fontpick">
      <button className="stu-fontbtn" style={{ fontFamily: `"${value}"` }} onClick={() => setOpen((o) => !o)}>
        <span>{value}</span>
        <span className="stu-fontchev">⌄</span>
      </button>
      {open && (
        <>
          <div className="stu-fontscrim" onClick={() => setOpen(false)} />
          <div className="stu-fontmenu mln-scroll">
            {FONTS.map((f) => (
              <button
                key={f}
                className={`stu-fontopt${f === value ? " is-on" : ""}`}
                style={{ fontFamily: `"${f}"` }}
                onClick={() => { onChange(f); setOpen(false); }}
              >
                {f}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export function ScreenshotPane(props: IDockviewPanelProps): ReactNode {
  const { resourceId } = paneParams(props);
  const shotId = new URLSearchParams(window.location.search).get("shot") ?? resourceId;

  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [fontTick, setFontTick] = useState(0);
  useFontsReady(useCallback(() => setFontTick((t) => t + 1), []));

  // Tools / style (style choices restored from the last session).
  const prefs = useMemo(loadPrefs, []);
  const [tool, setTool] = useState<Tool>("arrow");
  void fontTick;
  const [color, setColor] = useState((prefs.color as string) ?? COLORS[0]!);
  const [width, setWidth] = useState((prefs.width as number) ?? 14);

  // Frame — background defaults to NONE (transparent): padding gives a floating screenshot + shadow on
  // a transparent PNG. A gradient is opt-in.
  const [padding, setPadding] = useState((prefs.padding as number) ?? 0);
  const [gradient, setGradient] = useState<[string, string] | null>((prefs.gradient as [string, string] | null) ?? null);
  const [preset, setPreset] = useState<Preset>(PRESETS[0]!);
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [titleFont, setTitleFont] = useState((prefs.titleFont as string) ?? FONTS[1]!);
  const [titleSize, setTitleSize] = useState((prefs.titleSize as number) ?? 120);
  const [captionFont, setCaptionFont] = useState((prefs.captionFont as string) ?? FONTS[0]!);
  const [captionSize, setCaptionSize] = useState((prefs.captionSize as number) ?? 66);

  // Remember style choices for next time.
  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ color, width, padding, gradient, titleFont, titleSize, captionFont, captionSize }));
    } catch { /* ignore */ }
  }, [color, width, padding, gradient, titleFont, titleSize, captionFont, captionSize]);

  // Editor state + history
  const [state, setState] = useState<EditorState>({ annotations: [], crop: null });
  const undoStack = useRef<EditorState[]>([]);
  const redoStack = useRef<EditorState[]>([]);
  const commit = useCallback((next: EditorState) => {
    undoStack.current.push(state);
    redoStack.current = [];
    setState(next);
  }, [state]);
  const undo = useCallback(() => {
    const prev = undoStack.current.pop();
    if (!prev) return;
    redoStack.current.push(state);
    setState(prev);
  }, [state]);
  const redo = useCallback(() => {
    const next = redoStack.current.pop();
    if (!next) return;
    undoStack.current.push(state);
    setState(next);
  }, [state]);

  // Live (uncommitted) drawing
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [cropDraft, setCropDraft] = useState<{ a: Pt; b: Pt } | null>(null);
  const [toast, setToast] = useState("");
  const [askWhereToSave, setAskWhereToSave] = useState(!getAutosave());

  // Switching to the highlighter auto-selects yellow (the classic marker colour); other tools keep
  // the current colour.
  const pickTool = (t: Tool) => {
    setTool(t);
    if (t === "highlight") setColor("#ffd60a");
  };
  // Picking a colour background floats the screenshot — give it breathing room if there's none yet.
  const pickGradient = (g: [string, string] | null) => {
    setGradient(g);
    if (g && padding < 24) setPadding(96);
  };

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Load the captured image.
  useEffect(() => {
    if (!shotId) return;
    const im = new Image();
    im.onload = () => setImg(im);
    im.src = `/shot/${shotId}`;
  }, [shotId]);

  // ⌘Z / ⇧⌘Z.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.shiftKey ? redo() : undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  // Source rect after crop (image space).
  const src = useMemo<Crop>(() => {
    if (!img) return { x: 0, y: 0, w: 0, h: 0 };
    return state.crop ?? { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight };
  }, [img, state.crop]);

  // Sizes (fonts, brush, arrows) are stored RELATIVE to the image: the slider values are calibrated for
  // a 1200px-wide reference and scaled by the real capture width, so a tiny thumbnail and a huge
  // full-page capture both get a proportionate (never microscopic) title/stroke.
  const SIZE_REF = 1200;
  const rscale = useMemo(() => (src.w || SIZE_REF) / SIZE_REF, [src.w]);

  // A frame shows when there's padding, a title/caption, OR a forced aspect-ratio preset.
  const framed = padding > 0 || title.trim() !== "" || caption.trim() !== "" || preset.ratio != null;

  // Output geometry: a (wrapped, multi-line) title band + padded screenshot + caption band, optionally
  // grown to a preset aspect ratio with the content centered. Title sits a touch further from the shot;
  // the caption sits closer to it.
  const geo = useMemo(() => {
    const sw = src.w || 1;
    const sh = src.h || 1;
    const empty = { w: sw, h: sh, imgX: 0, imgY: 0, titleLines: [] as string[], captionLines: [] as string[], titleStartY: 0, captionStartY: 0, titleLineH: 0, captionLineH: 0, titlePx: 0, captionPx: 0 };
    if (!framed) return empty;
    const titlePx = titleSize * rscale;
    const captionPx = captionSize * rscale;
    const titleLineH = titlePx * 1.18;
    const captionLineH = captionPx * 1.32;
    const titleLines = wrapLines(title, `700 ${titlePx}px "${titleFont}", sans-serif`, sw);
    const captionLines = wrapLines(caption, `400 ${captionPx}px "${captionFont}", sans-serif`, sw);
    const titleGap = titleLines.length ? titlePx * 0.6 : 0; // space below the title (further from shot)
    const captionGap = captionLines.length ? captionPx * 0.72 : 0; // space above the caption
    const titleH = titleLines.length * titleLineH + titleGap;
    const captionH = captionLines.length * captionLineH + captionGap;
    const innerTop = padding + titleH;
    const innerBottom = padding + captionH;
    const baseW = sw + padding * 2;
    const baseH = sh + innerTop + innerBottom;
    let w = baseW;
    let h = baseH;
    if (preset.ratio != null) {
      if (baseW / baseH < preset.ratio) w = baseH * preset.ratio;
      else h = baseW / preset.ratio;
    }
    const ex = (w - baseW) / 2;
    const ey = (h - baseH) / 2;
    const imgY = innerTop + ey;
    return {
      w,
      h,
      imgX: padding + ex,
      imgY,
      titleLines,
      captionLines,
      titleLineH,
      captionLineH,
      titlePx,
      captionPx,
      titleStartY: padding + ey + titleLineH / 2,
      captionStartY: imgY + sh + captionGap + captionLineH / 2,
    };
  }, [src, framed, padding, title, caption, titleSize, captionSize, titleFont, captionFont, preset, rscale]);

  // ── Painter ───────────────────────────────────────────────────────────────────────────────────────
  const paint = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number) => {
      if (!img) return;
      void fontTick;
      ctx.save();
      ctx.scale(scale, scale);
      ctx.clearRect(0, 0, geo.w, geo.h);

      if (framed) {
        if (gradient) {
          const g = ctx.createLinearGradient(0, 0, geo.w, geo.h);
          g.addColorStop(0, gradient[0]);
          g.addColorStop(1, gradient[1]);
          ctx.fillStyle = g;
          ctx.fillRect(0, 0, geo.w, geo.h);
          // A whisper of film grain over the gradient stops it looking flat/banded (skipped for the
          // transparent frame, which has no fill to texture).
          drawGrain(ctx, geo.w, geo.h);
        }
        // else: leave the frame transparent (a floating screenshot with a drop shadow).
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        if (geo.titleLines.length) {
          ctx.fillStyle = pickInk(gradient);
          ctx.font = `700 ${geo.titlePx}px "${titleFont}", sans-serif`;
          geo.titleLines.forEach((ln, i) => ctx.fillText(ln, geo.w / 2, geo.titleStartY + i * geo.titleLineH));
        }
        if (geo.captionLines.length) {
          ctx.fillStyle = pickInk(gradient, 0.82);
          ctx.font = `400 ${geo.captionPx}px "${captionFont}", sans-serif`;
          geo.captionLines.forEach((ln, i) => ctx.fillText(ln, geo.w / 2, geo.captionStartY + i * geo.captionLineH));
        }
        // Rounded, shadowed screenshot.
        ctx.save();
        ctx.shadowColor = "rgba(0,0,0,0.34)";
        ctx.shadowBlur = 44;
        ctx.shadowOffsetY = 20;
        roundRect(ctx, geo.imgX, geo.imgY, src.w, src.h, 12);
        ctx.fillStyle = "#000";
        ctx.fill();
        ctx.restore();
      }

      ctx.save();
      if (framed) {
        roundRect(ctx, geo.imgX, geo.imgY, src.w, src.h, 12);
        ctx.clip();
      }
      ctx.drawImage(img, src.x, src.y, src.w, src.h, geo.imgX, geo.imgY, src.w, src.h);
      // Annotations are in ORIGINAL image space → offset into the placed (cropped) screenshot.
      ctx.translate(geo.imgX - src.x, geo.imgY - src.y);
      for (const a of state.annotations) drawAnnotation(ctx, a);
      if (draft) drawAnnotation(ctx, draft);
      ctx.restore();

      ctx.restore();
    },
    [img, geo, framed, gradient, src, state.annotations, draft, title, caption, titleFont, titleSize, captionFont, captionSize, fontTick],
  );

  // Fit-to-wrapper render.
  const [view, setView] = useState({ scale: 1, w: 0, h: 0 });
  useEffect(() => {
    const el = wrapRef.current;
    const cv = canvasRef.current;
    if (!el || !cv || !img) return;
    const fit = () => {
      const aw = el.clientWidth - 48;
      const ah = el.clientHeight - 48;
      const scale = Math.min(aw / geo.w, ah / geo.h, 1);
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(geo.w * scale * dpr);
      cv.height = Math.round(geo.h * scale * dpr);
      cv.style.width = `${geo.w * scale}px`;
      cv.style.height = `${geo.h * scale}px`;
      const ctx = cv.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(ctx, scale);
      setView({ scale, w: geo.w * scale, h: geo.h * scale });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [img, geo, paint]);

  // ── Pointer → ORIGINAL image coords ────────────────────────────────────────────────────────────────
  const toOut = (e: React.PointerEvent): Pt => {
    const cv = canvasRef.current!;
    const r = cv.getBoundingClientRect();
    return { x: (e.clientX - r.left) / view.scale, y: (e.clientY - r.top) / view.scale };
  };
  const toImg = (e: React.PointerEvent): Pt => {
    const o = toOut(e);
    return { x: o.x - geo.imgX + src.x, y: o.y - geo.imgY + src.y };
  };

  const onDown = (e: React.PointerEvent) => {
    if (!img) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    if (tool === "crop") {
      setCropDraft({ a: toOut(e), b: toOut(e) });
      return;
    }
    const p = toImg(e);
    // Stroke widths are stored in image pixels, scaled to the capture so they read the same on any size.
    const w = width * rscale;
    if (tool === "pen") setDraft({ kind: "pen", color, width: w, points: [p] });
    else if (tool === "highlight") setDraft({ kind: "highlight", color, width: w * 2.4, points: [p] });
    else if (tool === "arrow") setDraft({ kind: "arrow", color, width: w, a: p, b: p });
    else if (tool === "rect") setDraft({ kind: "rect", color, width: w, a: p, b: p });
  };
  const onMove = (e: React.PointerEvent) => {
    if (!img) return;
    if (cropDraft) setCropDraft((c) => (c ? { ...c, b: toOut(e) } : c));
    else if (draft && (draft.kind === "pen" || draft.kind === "highlight"))
      setDraft({ ...draft, points: [...draft.points, toImg(e)] });
    else if (draft && (draft.kind === "arrow" || draft.kind === "rect")) setDraft({ ...draft, b: toImg(e) });
  };
  const onUp = () => {
    if (cropDraft && img) {
      const { a, b } = cropDraft;
      // Crop rect in ORIGINAL image space (out-space → image-space).
      const iw = img.naturalWidth, ih = img.naturalHeight;
      const clampX = (v: number) => Math.max(0, Math.min(v, iw));
      const clampY = (v: number) => Math.max(0, Math.min(v, ih));
      // Clamp BOTH corners to the image bounds so a drag past any edge never extends beyond the picture.
      const x1 = clampX(Math.min(a.x, b.x) - geo.imgX + src.x);
      const y1 = clampY(Math.min(a.y, b.y) - geo.imgY + src.y);
      const x2 = clampX(Math.max(a.x, b.x) - geo.imgX + src.x);
      const y2 = clampY(Math.max(a.y, b.y) - geo.imgY + src.y);
      const w = x2 - x1, h = y2 - y1;
      // Enforce a 32×32 minimum — ignore anything smaller (an accidental click / sliver).
      if (w >= 32 && h >= 32) commit({ ...state, crop: { x: x1, y: y1, w, h } });
      setCropDraft(null);
      setTool("arrow");
      return;
    }
    if (draft) {
      const ok =
        (draft.kind === "pen" || draft.kind === "highlight") ? draft.points.length > 1 : dist(draft.a, draft.b) > 4;
      if (ok) commit({ ...state, annotations: [...state.annotations, draft] });
      setDraft(null);
    }
  };

  // ── Export ──────────────────────────────────────────────────────────────────────────────────────
  const renderFull = (): HTMLCanvasElement => {
    const c = document.createElement("canvas");
    if (preset.exact) {
      // Export at the platform's exact pixel size (the frame ratio already matches the preset).
      [c.width, c.height] = preset.exact;
      paint(c.getContext("2d")!, c.width / geo.w);
    } else {
      c.width = Math.round(geo.w);
      c.height = Math.round(geo.h);
      paint(c.getContext("2d")!, 1);
    }
    return c;
  };
  const flash = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(""), 1500);
  };
  const copy = async () => {
    try {
      const blob = await new Promise<Blob | null>((r) => renderFull().toBlob(r, "image/png"));
      if (blob) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        flash("Copied to clipboard");
      }
    } catch {
      flash("Copy failed");
    }
  };
  const download = async () => {
    const blob = await new Promise<Blob | null>((r) => renderFull().toBlob(r, "image/png"));
    if (!blob) { flash("Save failed"); return; }
    const ok = await saveBlob(blob, `Melon ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`);
    if (ok) flash("Saved");
  };

  // ── UI ──────────────────────────────────────────────────────────────────────────────────────────
  return (
    <div className="stu-root">
      <style>{CSS}</style>

      <div className="mln-toolbar stu-toolbar">
        <div className="mln-row">
          {TOOLS.map((t) => (
            <IconButton key={t.id} on={tool === t.id} title={t.label} onClick={() => pickTool(t.id)}>
              <Icon name={t.icon} />
            </IconButton>
          ))}
        </div>
        <div className="mln-sep" />
        <div className="mln-row" style={{ gap: 6 }}>
          {COLORS.map((c) => (
            <Swatch key={c} color={c} on={color === c} onClick={() => setColor(c)} />
          ))}
        </div>
        <div className="mln-sep" />
        <div className="stu-thick">
          <span className="mln-label">Size</span>
          <div style={{ width: 110 }}>
            <Slider value={width} min={2} max={30} onChange={setWidth} />
          </div>
        </div>
        <div style={{ flex: 1 }} />
        <IconButton title="Undo (⌘Z)" disabled={!undoStack.current.length} onClick={undo}>
          <Icon name="undo" />
        </IconButton>
        <IconButton title="Redo (⇧⌘Z)" disabled={!redoStack.current.length} onClick={redo}>
          <Icon name="redo" />
        </IconButton>
        <div className="mln-sep" />
        <TextButton onClick={copy} title="Copy to clipboard">
          <Icon name="copy" size={15} /> Copy
        </TextButton>
        <TextButton variant="primary" onClick={download} title="Save PNG">
          <Icon name="download" size={15} /> Save
        </TextButton>
      </div>

      <div className="stu-body">
        <div className="stu-stage mln-scroll" ref={wrapRef}>
          <div className="stu-frame" style={{ width: view.w, height: view.h }}>
            <canvas
              ref={canvasRef}
              className="stu-canvas"
              style={{ cursor: "crosshair" }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
            />
            {cropDraft && <div className="stu-croprect" style={cropStyle(cropDraft, view.scale)} />}
          </div>
          {!img && <div className="stu-loading">Loading capture…</div>}
        </div>

        <aside className="stu-side mln-scroll">
          <PanelSection label="Size">
            <div className="stu-presets">
              {PRESETS.map((p) => (
                <button
                  key={p.name}
                  className={`stu-preset${preset.name === p.name ? " is-on" : ""}`}
                  onClick={() => setPreset(p)}
                >
                  {p.name}
                </button>
              ))}
            </div>
          </PanelSection>

          <PanelSection label="Background">
            <div className="stu-grads">
              {/* None = transparent (default): a floating screenshot + drop shadow, alpha PNG. */}
              <button
                className={`stu-grad stu-grad--none${gradient === null ? " is-on" : ""}`}
                title="Transparent"
                onClick={() => setGradient(null)}
              />
              {GRADIENTS.map((g, i) => (
                <button
                  key={i}
                  className={`stu-grad${gradient === g ? " is-on" : ""}`}
                  style={{ background: `linear-gradient(135deg, ${g[0]}, ${g[1]})` }}
                  onClick={() => pickGradient(g)}
                />
              ))}
            </div>
          </PanelSection>

          <PanelSection label="Padding">
            <Slider value={padding} min={0} max={260} onChange={setPadding} />
            <div className="stu-hint">{padding === 0 && !title && !caption ? "No frame — raw screenshot" : `${padding}px`}</div>
          </PanelSection>

          <PanelSection label="Title">
            <TextInput value={title} onChange={setTitle} placeholder="Add a title above…" />
            {title.trim() !== "" && (
              <div className="stu-textopts">
                <FontPicker value={titleFont} onChange={setTitleFont} />
                <div className="stu-sizerow">
                  <span className="mln-label">Size</span>
                  <Slider value={titleSize} min={40} max={260} onChange={setTitleSize} />
                </div>
              </div>
            )}
          </PanelSection>

          <PanelSection label="Caption">
            <TextInput value={caption} onChange={setCaption} placeholder="Add a caption below…" />
            {caption.trim() !== "" && (
              <div className="stu-textopts">
                <FontPicker value={captionFont} onChange={setCaptionFont} />
                <div className="stu-sizerow">
                  <span className="mln-label">Size</span>
                  <Slider value={captionSize} min={20} max={160} onChange={setCaptionSize} />
                </div>
              </div>
            )}
          </PanelSection>

          {state.crop && (
            <TextButton variant="ghost" onClick={() => commit({ ...state, crop: null })}>
              Reset crop
            </TextButton>
          )}

          <PanelSection label="Save">
            <label className="stu-check">
              <input type="checkbox" checked={askWhereToSave} onChange={(e) => { setAskWhereToSave(e.target.checked); setAutosave(!e.target.checked); }} />
              <span>Ask where to save</span>
            </label>
            <div className="stu-hint">{askWhereToSave ? "A Save dialog opens (defaults to Downloads)." : "Saves straight to Downloads."}</div>
          </PanelSection>
        </aside>
      </div>
      {toast && <div className="mln-toast">{toast}</div>}
    </div>
  );
}

// ── Canvas helpers ──────────────────────────────────────────────────────────────────────────────────
const _measure: CanvasRenderingContext2D | null =
  typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
/** Word-wrap `text` to `maxWidth` at the given canvas `font`, honoring explicit newlines. */
function wrapLines(text: string, font: string, maxWidth: number): string[] {
  if (!text.trim()) return [];
  if (!_measure) return text.split("\n");
  _measure.font = font;
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) { lines.push(""); continue; }
    let cur = words[0]!;
    for (let i = 1; i < words.length; i++) {
      const test = cur + " " + words[i];
      if (_measure.measureText(test).width > maxWidth) { lines.push(cur); cur = words[i]!; }
      else cur = test;
    }
    lines.push(cur);
  }
  return lines;
}
// A cached, tileable monochrome-noise tile, generated once and reused as a canvas pattern. Drawing
// per-pixel noise across a big frame every repaint is far too slow; a 128px tile at low opacity reads
// as fine film grain when stretched over the gradient.
let _grainTile: HTMLCanvasElement | null = null;
function grainTile(): HTMLCanvasElement {
  if (_grainTile) return _grainTile;
  const t = document.createElement("canvas");
  t.width = t.height = 128;
  const tctx = t.getContext("2d")!;
  const id = tctx.createImageData(128, 128);
  for (let i = 0; i < id.data.length; i += 4) {
    const v = (Math.random() * 255) | 0;
    id.data[i] = id.data[i + 1] = id.data[i + 2] = v;
    id.data[i + 3] = 255;
  }
  tctx.putImageData(id, 0, 0);
  _grainTile = t;
  return t;
}
/** Overlay subtle film grain across (0,0,w,h) using a tiled noise pattern at low opacity. */
function drawGrain(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const pat = ctx.createPattern(grainTile(), "repeat");
  if (!pat) return;
  ctx.save();
  ctx.globalAlpha = 0.045;
  ctx.globalCompositeOperation = "overlay";
  ctx.fillStyle = pat;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}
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
  if (a.kind === "pen" || a.kind === "highlight") {
    ctx.save();
    if (a.kind === "highlight") {
      // A real marker: flat (butt) ends, translucent, and "multiply" so text shows through. Drawing the
      // whole stroke as ONE path at a fixed layer alpha avoids the muddy double-darkening you get when
      // each segment composites separately.
      ctx.lineCap = "butt";
      ctx.globalAlpha = 0.4;
      ctx.globalCompositeOperation = "multiply";
    }
    ctx.strokeStyle = a.color;
    ctx.lineWidth = a.width;
    smoothStroke(ctx, a.points);
    ctx.restore();
  } else if (a.kind === "rect") {
    ctx.strokeStyle = a.color;
    ctx.lineWidth = a.width;
    roundRect(ctx, Math.min(a.a.x, a.b.x), Math.min(a.a.y, a.b.y), Math.abs(a.b.x - a.a.x), Math.abs(a.b.y - a.a.y), 6);
    ctx.stroke();
  } else if (a.kind === "arrow") {
    drawArrow(ctx, a.a, a.b, a.color, a.width);
  }
}
/** Freehand stroke smoothed through midpoints (quadratic). */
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
/** Arrow whose head scales naturally with shaft length + stroke width. */
function drawArrow(ctx: CanvasRenderingContext2D, a: Pt, b: Pt, color: string, width: number): void {
  const len = dist(a, b);
  const head = Math.min(len * 0.42, width * 3.2 + 10);
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const back = { x: b.x - Math.cos(ang) * head * 0.82, y: b.y - Math.sin(ang) * head * 0.82 };
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(back.x, back.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x - Math.cos(ang - 0.5) * head, b.y - Math.sin(ang - 0.5) * head);
  ctx.lineTo(b.x - Math.cos(ang) * head * 0.7, b.y - Math.sin(ang) * head * 0.7);
  ctx.lineTo(b.x - Math.cos(ang + 0.5) * head, b.y - Math.sin(ang + 0.5) * head);
  ctx.closePath();
  ctx.fill();
}
function cropStyle(c: { a: Pt; b: Pt }, scale: number): React.CSSProperties {
  return {
    left: Math.min(c.a.x, c.b.x) * scale,
    top: Math.min(c.a.y, c.b.y) * scale,
    width: Math.abs(c.b.x - c.a.x) * scale,
    height: Math.abs(c.b.y - c.a.y) * scale,
  };
}
/** Choose readable ink (dark or light) for text over a gradient; white over a transparent frame. */
function pickInk(g: [string, string] | null, alpha = 1): string {
  if (!g) return `rgba(255,255,255,${alpha})`;
  const lum = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  };
  const dark = (lum(g[0]) + lum(g[1])) / 2 < 0.55;
  return dark ? `rgba(255,255,255,${alpha})` : `rgba(20,20,22,${alpha})`;
}

const CSS = `
.stu-root{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:13px/1.4 var(--font-ui)}
.stu-toolbar{flex-wrap:wrap;row-gap:8px}
.stu-thick{display:flex;align-items:center;gap:10px}
.stu-body{flex:1;display:flex;min-height:0}
.stu-stage{flex:1;display:flex;align-items:center;justify-content:center;overflow:auto;background:
  radial-gradient(circle at 50% 0%, #1f2024, var(--bg-sunken));padding:24px;position:relative}
.stu-frame{position:relative}
.stu-canvas{display:block;border-radius:8px}
.stu-croprect{position:absolute;border:1.5px dashed #fff;background:rgba(10,132,255,.14);pointer-events:none;border-radius:4px}
.stu-loading{position:absolute;color:var(--text-faint)}
.stu-side{width:248px;background:var(--bg-panel);border-left:1px solid var(--border-subtle);padding:16px;overflow-y:auto}
.stu-grads{display:grid;grid-template-columns:repeat(4,1fr);gap:7px}
.stu-grad{height:34px;border-radius:9px;border:2px solid transparent;cursor:pointer;transition:transform .14s var(--ease)}
.stu-grad:hover{transform:scale(1.06)}
.stu-grad.is-on{border-color:var(--bg-panel);box-shadow:0 0 0 2px var(--accent)}
.stu-grad--none{background:
  linear-gradient(45deg,#3a3b40 25%,transparent 25%,transparent 75%,#3a3b40 75%) 0 0/12px 12px,
  linear-gradient(45deg,#3a3b40 25%,#222327 25%,#222327 75%,#3a3b40 75%) 6px 6px/12px 12px,#222327}
/* Transparency checkerboard sits ONLY behind the exported image (the frame), not the whole stage. */
.stu-frame{background-image:
  linear-gradient(45deg,rgba(255,255,255,.06) 25%,transparent 25%,transparent 75%,rgba(255,255,255,.06) 75%),
  linear-gradient(45deg,rgba(255,255,255,.06) 25%,transparent 25%,transparent 75%,rgba(255,255,255,.06) 75%);
  background-size:18px 18px;background-position:0 0,9px 9px;background-color:#2b2c31;border-radius:8px}
.stu-presets{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px}
.stu-socials{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.stu-preset{height:30px;padding:0 4px;border:1px solid var(--border);background:var(--bg-raised);color:var(--text-muted);border-radius:8px;cursor:pointer;font:600 11.5px/1 var(--font-ui);transition:all .14s var(--ease)}
.stu-preset:hover{background:var(--bg-hover);color:var(--text)}
.stu-preset.is-on{background:var(--accent-grad);border-color:transparent;color:#fff}
.stu-fontpick{position:relative}
.stu-fontbtn{width:100%;height:var(--control-h);display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 10px;background:var(--bg-sunken);border:1px solid var(--border);border-radius:var(--radius-lg);color:var(--text);cursor:pointer;font-size:14px}
.stu-fontbtn:hover{border-color:var(--border-strong)}
.stu-fontchev{font-size:13px;color:var(--text-faint)}
.stu-fontscrim{position:fixed;inset:0;z-index:40}
.stu-fontmenu{position:absolute;z-index:41;top:calc(var(--control-h) + 6px);left:0;right:0;max-height:280px;overflow-y:auto;background:var(--bg-raised);border:1px solid var(--border);border-radius:var(--radius-lg);box-shadow:var(--shadow-lg);padding:5px}
.stu-fontopt{display:block;width:100%;text-align:left;padding:8px 10px;border:0;background:transparent;color:var(--text);border-radius:8px;cursor:pointer;font-size:17px;line-height:1}
.stu-fontopt:hover{background:var(--bg-hover)}
.stu-fontopt.is-on{background:var(--accent-soft);color:var(--text)}
.stu-hint{margin-top:7px;font-size:11px;color:var(--text-faint)}
.stu-check{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--text);cursor:pointer;user-select:none}
.stu-check input{accent-color:var(--accent);width:14px;height:14px}
.stu-textopts{margin-top:9px;display:flex;flex-direction:column;gap:9px}
.stu-sizerow{display:flex;align-items:center;gap:10px}
`;
