/**
 * Screenshot Studio, opened after a capture (melon://screenshot?shot=<id>[&kind=window|viewport|region|fullpage|
 * element][&radius=<px>]); the native shell stashes the PNG on the Core and we fetch /shot/<id>.
 *
 * Composition (shared with the video studio via editorCompose): the screenshot becomes a rounded card with a soft
 * layered shadow on a procedural background (studioBackgrounds), with an optional title/subtitle and watermark, grown
 * to an aspect or social size. The look starts from a preset (studioPresets); the first one, None, exports the raw
 * capture.
 * A window capture (kind=window) already has its own transparent rounded corners at `radius`: they're kept as-is and
 * the shadow follows them. Its see-through (glass) parts show the background BLURRED behind them, clipped to the
 * window's rounded rect, as macOS draws it (editorCompose `glass`); with no background the PNG stays as captured.
 *
 * Annotations (pen · highlighter · arrow · rectangle) and the crop are stored in SCREENSHOT pixels, so they stay pinned
 * to the shot whatever the frame does. The look (background, frame, fonts, ink) is remembered for the next capture.
 */
import { useHideMode } from "./HideSection.js";
import { HIDE_MODES, type HideMode } from "./hideRegions.js";
import { FindSensitive } from "./FindSensitive.js";
import { findSensitive } from "./sensitive.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { Icon, Segmented } from "@melon/ui";
import { paneParams } from "./util.js";
import { downloadBlob, fileStamp } from "./save.js";
import {
  computeGeo,
  paintAnnotations,
  paintComposition,
  paintGlass,
  paintHides,
  paintMedia,
  paintPlate,
  paintWatermark,
  rscaleFor,
  type Annotation,
  type FrameOpts,
  type Geo,
  type Pt,
} from "./editorCompose.js";
import { EDITOR_CONTROLS_CSS } from "./editorControls.js";
import { isTransparentBg } from "./studioBackgrounds.js";
import { aspectById, exportSize } from "./studioStyle.js";
import {
  FrameSection,
  PresetSection,
  Section,
  ensureStyleFonts,
  STUDIO_CSS,
  StudioBar,
  TextSection,
  BrushCursor,
  Toast,
  useFontsReady,
  useStudioStyle,
  useToast,
  type ToolDef,
} from "./studioUi.js";
import { t as tr } from "@melon/i18n";

type Tool = "crop" | "pen" | "highlight" | "arrow" | "rect" | "hide";
type Crop = { x: number; y: number; w: number; h: number };
interface EditorState {
  annotations: Annotation[];
  crop: Crop | null;
}

const TOOLS: ToolDef<Tool>[] = [
  { id: "crop", icon: "crop", get label() { return tr("Crop"); }, key: "C" },
  { id: "pen", icon: "pen", get label() { return tr("Pen"); }, key: "P" },
  { id: "highlight", icon: "highlight", get label() { return tr("Highlighter"); }, key: "H" },
  { id: "arrow", icon: "arrow", get label() { return tr("Arrow"); }, key: "A" },
  { id: "rect", icon: "rect", get label() { return tr("Rectangle"); }, key: "R" },
  { id: "hide", icon: "hide", get label() { return tr("Hide"); }, key: "B" },
];

/** Typing in an inspector field must not trigger editor shortcuts. */
export function isTyping(): boolean {
  const el = document.activeElement as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
}

export function ScreenshotPane(props: IDockviewPanelProps): ReactNode {
  const { resourceId } = paneParams(props);
  const q = new URLSearchParams(window.location.search);
  const shotId = q.get("shot") ?? resourceId;
  const kind = q.get("kind") ?? "";
  // A window capture's own corner radius, in image pixels (its corners are transparent in the PNG).
  const windowRadius = kind === "window" ? Math.max(0, Number(q.get("radius") ?? "0") || 0) : 0;
  // A window capture may be see-through (glass): over a background it shows that background blurred beneath it,
  // like macOS. Its pixels per point: the shell's `scale` when given, else this display's.
  const glassPxPerPt = kind === "window" ? Number(q.get("scale") ?? "") || window.devicePixelRatio || 2 : 0;

  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadTick, setLoadTick] = useState(0);
  const [fontTick, setFontTick] = useState(0);
  useFontsReady(useCallback(() => setFontTick((t) => t + 1), []));

  const [style, update] = useStudioStyle();
  const [tool, setTool] = useState<Tool>("arrow");
  const [hideMode, setHideMode] = useHideMode();
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [toast, flash] = useToast();

  // Editor state + history
  const [state, setState] = useState<EditorState>({ annotations: [], crop: null });
  const stateRef = useRef(state);
  stateRef.current = state;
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

  // What is being dragged lives in refs and is drawn straight to the canvas: a React render per pointer move lags.
  const draftRef = useRef<Annotation | null>(null);
  const cropDraft = useRef<{ a: Pt; b: Pt } | null>(null);
  const cropEl = useRef<HTMLDivElement>(null);

  // Switching to the highlighter auto-selects yellow (the classic marker colour); other tools keep the colour.
  const pickTool = (t: Tool) => {
    setTool(t);
    if (t === "highlight") update({ annColor: "#ffd60a" });
  };

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Load the captured image.
  useEffect(() => {
    if (!shotId) return;
    setLoadError(false);
    const im = new Image();
    im.onload = () => setImg(im);
    im.onerror = () => setLoadError(true);
    im.src = `/shot/${shotId}`;
  }, [shotId, loadTick]);

  // Source rect after crop (image space).
  const src = useMemo<Crop>(() => {
    if (!img) return { x: 0, y: 0, w: 0, h: 0 };
    return state.crop ?? { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight };
  }, [img, state.crop]);
  const rscale = rscaleFor(src.w);
  // A pen or highlighter shows a ring as wide as its stroke (the highlighter's is 2.4x), in its colour.
  const brush = tool === "pen" || tool === "highlight";
  const brushWidth = style.annWidth * rscale * (tool === "highlight" ? 2.4 : 1);

  // A crop cuts the window's own corners away → then it's an ordinary rectangle that gets the chosen radius.
  const ownCorners = windowRadius > 0 && !state.crop;
  const aspect = aspectById(style.aspect);
  const frameOpts: FrameOpts = useMemo(
    () => ({
      style,
      title,
      caption,
      ratio: aspect.ratio,
      mediaRadius: ownCorners ? windowRadius : 0,
      ownCorners,
      glass: glassPxPerPt ? { pxPerPt: glassPxPerPt } : null,
    }),
    // fontTick: re-wrap text once web fonts have loaded (measurement depends on them).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [style, title, caption, aspect, ownCorners, windowRadius, glassPxPerPt, fontTick],
  );
  const geo = useMemo(() => computeGeo(src.w || 1, src.h || 1, frameOpts), [src, frameOpts]);
  const out = exportSize(geo.w, geo.h, aspect);

  const paintArgs = useCallback(
    (g: Geo) => ({
      geo: g,
      opts: frameOpts,
      media: img!,
      mediaW: src.w,
      mediaH: src.h,
      crop: src,
      annotations: state.annotations,
    }),
    [img, frameOpts, src, state.annotations],
  );

  // Fit-to-stage render. The backdrop and the picture (with its hidden areas) are painted once into layers; a frame
  // while drawing only copies those and adds the marks.
  const [view, setView] = useState({ scale: 1, w: 0, h: 0 });
  const [stage, setStage] = useState("");
  const layers = useRef<{ under: HTMLCanvasElement; media: HTMLCanvasElement; scratch: HTMLCanvasElement; k: number } | null>(null);
  const frame = useRef(0);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage(`${el.clientWidth}x${el.clientHeight}`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const draw = useCallback(() => {
    const cv = canvasRef.current;
    const l = layers.current;
    if (!cv || !l || !img) return;
    const ctx = cv.getContext("2d")!;
    const a = paintArgs(geo);
    const draft = draftRef.current;
    let media = l.media;
    if (draft?.kind === "hide") {
      // Live preview of the area being hidden, on a copy of the picture's layer.
      const sc = l.scratch.getContext("2d")!;
      sc.setTransform(1, 0, 0, 1, 0, 0);
      sc.clearRect(0, 0, l.scratch.width, l.scratch.height);
      sc.drawImage(l.media, 0, 0);
      sc.setTransform(l.k, 0, 0, l.k, 0, 0);
      if (geo.clip) {
        sc.save();
        sc.beginPath();
        sc.roundRect(geo.imgX, geo.imgY, a.mediaW, a.mediaH, geo.radius);
        sc.clip();
        paintHides(sc, a, [draft]);
        sc.restore();
      } else paintHides(sc, a, [draft]);
      media = l.scratch;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(l.under, 0, 0);
    ctx.drawImage(media, 0, 0);
    ctx.setTransform(l.k, 0, 0, l.k, 0, 0);
    paintAnnotations(ctx, { ...a, draft });
    paintWatermark(ctx, geo, frameOpts, l.k);
  }, [img, geo, frameOpts, paintArgs]);
  const redraw = () => {
    frame.current ||= requestAnimationFrame(() => {
      frame.current = 0;
      drawRef.current();
    });
  };
  const drawRef = useRef(draw);
  drawRef.current = draw;
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    const cv = canvasRef.current;
    if (!el || !cv || !img) return;
    const m = el.clientWidth < 700 ? 28 : 48;
    const scale = Math.min((el.clientWidth - m * 2) / geo.w, (el.clientHeight - m * 2) / geo.h, 1.5);
    const dpr = window.devicePixelRatio || 1;
    const k = scale * dpr;
    cv.width = Math.max(1, Math.round(geo.w * k));
    cv.height = Math.max(1, Math.round(geo.h * k));
    cv.style.width = `${geo.w * scale}px`;
    cv.style.height = `${geo.h * scale}px`;
    const layer = () => Object.assign(document.createElement("canvas"), { width: cv.width, height: cv.height });
    const l = { under: layer(), media: layer(), scratch: layer(), k };
    const uc = l.under.getContext("2d")!;
    uc.scale(k, k);
    paintPlate(uc, geo, frameOpts, src.w, src.h, k);
    paintGlass(uc, geo, frameOpts, src.w, src.h, k);
    const mc = l.media.getContext("2d")!;
    mc.scale(k, k);
    paintMedia(mc, paintArgs(geo));
    layers.current = l;
    drawRef.current();
    setView((v) => (v.scale === scale && v.w === geo.w * scale && v.h === geo.h * scale ? v : { scale, w: geo.w * scale, h: geo.h * scale }));
  }, [img, geo, frameOpts, src, paintArgs, stage]);

  // ── Pointer → ORIGINAL image coords ──────────────────────────────────────────────────────────────
  const toOut = (e: React.PointerEvent): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / view.scale, y: (e.clientY - r.top) / view.scale };
  };
  const toImg = (e: React.PointerEvent): Pt => {
    const o = toOut(e);
    return { x: o.x - geo.imgX + src.x, y: o.y - geo.imgY + src.y };
  };
  const showCrop = () => {
    const el = cropEl.current;
    const c = cropDraft.current;
    if (!el) return;
    el.style.display = c ? "" : "none";
    if (c) Object.assign(el.style, cropStyle(c, view.scale));
  };

  const onDown = (e: React.PointerEvent) => {
    if (!img || e.button !== 0) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    if (tool === "crop") {
      cropDraft.current = { a: toOut(e), b: toOut(e) };
      showCrop();
      return;
    }
    const p = toImg(e);
    // Stroke widths are stored in image pixels, scaled to the capture so they read the same on any size.
    const w = style.annWidth * rscale;
    const color = style.annColor;
    if (tool === "pen") draftRef.current = { kind: "pen", color, width: w, points: [p] };
    else if (tool === "highlight") draftRef.current = { kind: "highlight", color, width: w * 2.4, points: [p] };
    else if (tool === "arrow") draftRef.current = { kind: "arrow", color, width: w, a: p, b: p };
    else if (tool === "rect") draftRef.current = { kind: "rect", color, width: w, a: p, b: p };
    else if (tool === "hide") draftRef.current = { kind: "hide", mode: hideMode, a: p, b: p };
    redraw();
  };
  const onMove = (e: React.PointerEvent) => {
    if (!img) return;
    if (cropDraft.current) {
      cropDraft.current.b = toOut(e);
      showCrop();
      return;
    }
    const draft = draftRef.current;
    if (!draft) return;
    if (draft.kind === "pen" || draft.kind === "highlight") draft.points.push(toImg(e));
    else draft.b = toImg(e);
    redraw();
  };
  const onUp = () => {
    if (cropDraft.current && img) {
      const { a, b } = cropDraft.current;
      const iw = img.naturalWidth,
        ih = img.naturalHeight;
      const clampX = (v: number) => Math.max(0, Math.min(v, iw));
      const clampY = (v: number) => Math.max(0, Math.min(v, ih));
      // Clamp BOTH corners to the image so a drag past any edge never extends beyond the picture.
      const x1 = clampX(Math.min(a.x, b.x) - geo.imgX + src.x);
      const y1 = clampY(Math.min(a.y, b.y) - geo.imgY + src.y);
      const x2 = clampX(Math.max(a.x, b.x) - geo.imgX + src.x);
      const y2 = clampY(Math.max(a.y, b.y) - geo.imgY + src.y);
      const w = x2 - x1,
        h = y2 - y1;
      // Enforce a 32×32 minimum — ignore anything smaller (an accidental click / sliver).
      if (w >= 32 && h >= 32) commit({ ...state, crop: { x: x1, y: y1, w, h } });
      cropDraft.current = null;
      showCrop();
      setTool("arrow");
      return;
    }
    const draft = draftRef.current;
    if (!draft) return;
    draftRef.current = null;
    const ok =
      draft.kind === "pen" || draft.kind === "highlight"
        ? draft.points.length > 1
        : Math.hypot(draft.a.x - draft.b.x, draft.a.y - draft.b.y) > 4;
    if (ok) commit({ ...state, annotations: [...state.annotations, draft] });
    else redraw();
  };

  // ── Export ──────────────────────────────────────────────────────────────────────────────────────
  const renderFull = async (): Promise<HTMLCanvasElement> => {
    // The PNG must use the chosen face: wait for it, and re-measure the text if it only just loaded.
    const late = await ensureStyleFonts(style);
    const g = late ? computeGeo(src.w || 1, src.h || 1, frameOpts) : geo;
    const o = late ? exportSize(g.w, g.h, aspect) : out;
    const c = document.createElement("canvas");
    c.width = o.w;
    c.height = o.h;
    paintComposition(c.getContext("2d")!, o.scale, paintArgs(g));
    return c;
  };
  const toBlob = async () => {
    const c = await renderFull();
    return new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
  };
  const copy = async () => {
    try {
      // Hand the clipboard a promise so the write starts inside the user gesture (Chromium requires it).
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": toBlob().then((b) => b ?? Promise.reject(new Error("render"))) }),
      ]);
      flash(tr("Copied to clipboard"));
    } catch {
      flash(tr("Couldn't copy the image"), "error");
    }
  };
  const download = async () => {
    const blob = await toBlob();
    if (!blob) {
      flash(tr("Couldn't render the image"), "error");
      return;
    }
    downloadBlob(blob, `Melon ${fileStamp()}.png`);
    flash(tr("Downloaded"));
  };

  // Keyboard: ⌘Z / ⇧⌘Z, ⌘C copy, ⌘S save, tool letters.
  const keyRef = useRef({ undo, redo, copy, download, pickTool });
  keyRef.current = { undo, redo, copy, download, pickTool };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping()) return;
      const k = e.key.toLowerCase();
      const r = keyRef.current;
      if (e.metaKey || e.ctrlKey) {
        if (k === "z") {
          e.preventDefault();
          if (e.shiftKey) r.redo();
          else r.undo();
        } else if (k === "c" && !window.getSelection()?.toString()) {
          e.preventDefault();
          void r.copy();
        } else if (k === "s") {
          e.preventDefault();
          void r.download();
        }
        return;
      }
      if (e.altKey) return;
      const t = TOOLS.find((x) => x.key?.toLowerCase() === k);
      if (t) r.pickTool(t.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const clear = isTransparentBg(style.bg);

  return (
    <div className="sx-root">
      <style>{STUDIO_CSS + EDITOR_CONTROLS_CSS}</style>

      <StudioBar
        tools={TOOLS}
        tool={tool}
        onTool={pickTool}
        color={style.annColor}
        width={style.annWidth}
        onColor={(c) => update({ annColor: c })}
        onWidth={(w) => update({ annWidth: w })}
        canUndo={undoStack.current.length > 0}
        canRedo={redoStack.current.length > 0}
        onUndo={undo}
        onRedo={redo}
        options={
          // Stays mounted while another tool is picked, so a running search isn't cancelled.
          <div className="sx-hideopts" style={tool === "hide" ? undefined : { display: "none" }}>
            <Segmented<HideMode> options={HIDE_MODES} value={hideMode} onChange={setHideMode} />
            <FindSensitive
              inline
              onNote={flash}
              what="this screenshot"
              task={async (recognize, progress, signal) => {
                if (!img) return 0;
                const c = document.createElement("canvas");
                c.width = img.naturalWidth;
                c.height = img.naturalHeight;
                c.getContext("2d")!.drawImage(img, 0, 0);
                progress(0, 1);
                const lines = await recognize(c);
                if (signal.aborted) throw new DOMException("canceled", "AbortError");
                const pad = 3;
                const hides: Annotation[] = findSensitive(lines).map((f) => ({
                  kind: "hide",
                  mode: hideMode,
                  a: { x: Math.max(0, f.box.x0 - pad), y: Math.max(0, f.box.y0 - pad) },
                  b: { x: Math.min(c.width, f.box.x1 + pad), y: Math.min(c.height, f.box.y1 + pad) },
                }));
                if (hides.length) {
                  const cur = stateRef.current;
                  undoStack.current.push(cur);
                  redoStack.current = [];
                  setState({ ...cur, annotations: [...cur.annotations, ...hides] });
                }
                return hides.length;
              }}
            />
          </div>
        }
        ink={tool !== "hide"}
      >
        <button className="mln-btn sx-act" onClick={copy} disabled={!img} title={tr("Copy image (⌘C)")}>
          <Icon name="copy" size={15} />{" "}{tr("Copy")}</button>
        <button className="mln-btn mln-btn--primary sx-act" onClick={download} disabled={!img} title={tr("Save PNG (⌘S)")}>
          <Icon name="download" size={15} />{" "}{tr("Save")}</button>
      </StudioBar>

      <div className="sx-body">
        <div className="sx-stage" ref={wrapRef}>
          <div
            className={`sx-frame${clear ? " is-clear" : ""}`}
            style={{ width: view.w, height: view.h, display: img ? undefined : "none" }}
          >
            <canvas
              ref={canvasRef}
              className="sx-canvas"
              style={{ cursor: brush ? "none" : "crosshair" }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
            />
            <BrushCursor
              target={canvasRef}
              active={brush}
              diameter={brushWidth * view.scale}
              color={style.annColor}
              translucent={tool === "highlight"}
            />
            <div ref={cropEl} className="sx-croprect" style={{ display: "none" }} />
          </div>
          {!img && !loadError && (
            <div className="sx-skel" aria-label={tr("Loading capture")}>
              <span className="mln-skeleton" />
            </div>
          )}
          {loadError && (
            <div className="mln-empty">
              <div className="mln-empty__icon">
                <Icon name="viewport" />
              </div>
              <div className="mln-empty__title">{tr("This capture couldn't be loaded")}</div>
              <div className="mln-empty__hint">{tr("It may have expired. Try again, or take a new screenshot.")}</div>
              <button className="mln-btn" onClick={() => setLoadTick((t) => t + 1)}>{tr("Try again")}</button>
            </div>
          )}
        </div>

        <aside className="sx-insp mln-scroll" aria-label={tr("Style")}>
          <PresetSection style={style} onChange={(s) => update(s)} />
          <FrameSection
            style={style}
            update={update}
            ownCorners={ownCorners}
            outputLabel={img ? `${out.w} × ${out.h}` : undefined}
          />
          <TextSection
            title={title}
            caption={caption}
            setTitle={setTitle}
            setCaption={setCaption}
            style={style}
            update={update}
          />
          {state.crop && (
            <Section title={tr("Crop")}>
              <button className="mln-btn sx-act" onClick={() => commit({ ...state, crop: null })}>
                <Icon name="crop" size={15} />{" "}{tr("Reset crop")}</button>
            </Section>
          )}
        </aside>
      </div>
      <Toast toast={toast} />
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
