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
import { computeGeo, paintComposition, type Annotation, type Pt, type FrameOpts } from "./editorCompose.js";

// ── Fonts (self-hosted in /public/fonts, linked from index.html → instant, offline) ─────────────────
const FONTS = [
  "Inter",
  "Poppins",
  "Playfair Display",
  "Bebas Neue",
  "Caveat",
  "Kalam",
  "Dancing Script",
  "Permanent Marker",
];
/** Force the canvas-needed faces to load, then repaint (canvas can only draw a LOADED font). */
function useFontsReady(onReady: () => void): void {
  useEffect(() => {
    let alive = true;
    const want = FONTS.flatMap((f) => [`400 24px "${f}"`, `700 24px "${f}"`]);
    Promise.all(want.map((s) => (document.fonts ? document.fonts.load(s).catch(() => {}) : Promise.resolve()))).then(
      () => {
        if (alive) onReady();
      },
    );
    document.fonts?.ready.then(() => {
      if (alive) onReady();
    });
    return () => {
      alive = false;
    };
  }, [onReady]);
}

// ── Model ───────────────────────────────────────────────────────────────────────────────────────────
type Tool = "crop" | "pen" | "highlight" | "arrow" | "rect";
type Crop = { x: number; y: number; w: number; h: number };
interface EditorState {
  annotations: Annotation[];
  crop: Crop | null;
}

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
interface Preset {
  name: string;
  ratio: number | null;
  exact?: [number, number];
}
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
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
  } catch {
    return {};
  }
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
                onClick={() => {
                  onChange(f);
                  setOpen(false);
                }}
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
  const [width, setWidth] = useState((prefs.width as number) ?? 7);

  // Frame — background defaults to NONE (transparent): padding gives a floating screenshot + shadow on
  // a transparent PNG. A gradient is opt-in.
  const [padding, setPadding] = useState((prefs.padding as number) ?? 0);
  const [gradient, setGradient] = useState<[string, string] | null>(
    (prefs.gradient as [string, string] | null) ?? null,
  );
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
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({ color, width, padding, gradient, titleFont, titleSize, captionFont, captionSize }),
      );
    } catch {
      /* ignore */
    }
  }, [color, width, padding, gradient, titleFont, titleSize, captionFont, captionSize]);

  // Editor state + history
  const [state, setState] = useState<EditorState>({ annotations: [], crop: null });
  const undoStack = useRef<EditorState[]>([]);
  const redoStack = useRef<EditorState[]>([]);
  const commit = useCallback(
    (next: EditorState) => {
      undoStack.current.push(state);
      redoStack.current = [];
      setState(next);
    },
    [state],
  );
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

  // SHARED composition with the video studio (editorCompose) → identical wrapping/spacing/grain.
  const frameOpts: FrameOpts = useMemo(
    () => ({
      padding,
      title,
      caption,
      titleFont,
      captionFont,
      titleSize,
      captionSize,
      gradient,
      ratio: preset.ratio ?? null,
    }),
    [padding, title, caption, titleFont, captionFont, titleSize, captionSize, gradient, preset],
  );
  const geo = useMemo(() => computeGeo(src.w || 1, src.h || 1, frameOpts), [src, frameOpts]);
  const framed = geo.framed;

  // ── Painter (shared with the video studio) ──────────────────────────────────────────────────────────
  const paint = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number) => {
      if (!img) return;
      void fontTick;
      paintComposition(ctx, scale, {
        geo,
        gradient,
        titleFont,
        captionFont,
        media: img,
        mediaW: src.w,
        mediaH: src.h,
        crop: src,
        annotations: state.annotations,
        draft,
      });
    },
    [img, geo, gradient, src, state.annotations, draft, titleFont, captionFont, fontTick],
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
      const iw = img.naturalWidth,
        ih = img.naturalHeight;
      const clampX = (v: number) => Math.max(0, Math.min(v, iw));
      const clampY = (v: number) => Math.max(0, Math.min(v, ih));
      // Clamp BOTH corners to the image bounds so a drag past any edge never extends beyond the picture.
      const x1 = clampX(Math.min(a.x, b.x) - geo.imgX + src.x);
      const y1 = clampY(Math.min(a.y, b.y) - geo.imgY + src.y);
      const x2 = clampX(Math.max(a.x, b.x) - geo.imgX + src.x);
      const y2 = clampY(Math.max(a.y, b.y) - geo.imgY + src.y);
      const w = x2 - x1,
        h = y2 - y1;
      // Enforce a 32×32 minimum — ignore anything smaller (an accidental click / sliver).
      if (w >= 32 && h >= 32) commit({ ...state, crop: { x: x1, y: y1, w, h } });
      setCropDraft(null);
      setTool("arrow");
      return;
    }
    if (draft) {
      const ok =
        draft.kind === "pen" || draft.kind === "highlight"
          ? draft.points.length > 1
          : Math.hypot(draft.a.x - draft.b.x, draft.a.y - draft.b.y) > 4;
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
    if (!blob) {
      flash("Save failed");
      return;
    }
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
            <Slider value={width} min={1} max={16} onChange={setWidth} />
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
            <div className="stu-hint">
              {padding === 0 && !title && !caption ? "No frame — raw screenshot" : `${padding}px`}
            </div>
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
              <input
                type="checkbox"
                checked={askWhereToSave}
                onChange={(e) => {
                  setAskWhereToSave(e.target.checked);
                  setAutosave(!e.target.checked);
                }}
              />
              <span>Ask where to save</span>
            </label>
            <div className="stu-hint">
              {askWhereToSave ? "A Save dialog opens (defaults to Downloads)." : "Saves straight to Downloads."}
            </div>
          </PanelSection>
        </aside>
      </div>
      {toast && <div className="mln-toast">{toast}</div>}
    </div>
  );
}

function cropStyle(c: { a: Pt; b: Pt }, scale: number): React.CSSProperties {
  return {
    left: Math.min(c.a.x, c.b.x) * scale,
    top: Math.min(c.a.y, c.b.y) * scale,
    width: Math.abs(c.b.x - c.a.x) * scale,
    height: Math.abs(c.b.y - c.a.y) * scale,
  };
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
