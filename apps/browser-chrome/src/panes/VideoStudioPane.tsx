/**
 * Video Studio — the screen-recording counterpart of the Screenshot Studio, opened in a Little-Melon
 * modal after a recording. It reuses the SAME frame composition (size preset · transparent/gradient
 * background · padding · title · caption) but around a VIDEO, plus a TRIM timeline. Preview and export
 * share one canvas paint loop: the canvas continuously draws the current video frame inside the frame;
 * Save records that canvas (canvas.captureStream → MediaRecorder) over the trimmed range to a .webm.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { Icon, IconButton, Slider, Swatch, TextButton, TextInput, PanelSection } from "@melon/ui";
import { paneParams } from "./util.js";
import { saveBlob, getAutosave, setAutosave } from "./save.js";
import { computeGeo, paintComposition, rscaleFor, type Annotation, type Pt, type FrameOpts } from "./editorCompose.js";
import { FontPicker, EDITOR_CONTROLS_CSS } from "./editorControls.js";

interface Preset {
  name: string;
  ratio: number | null;
}
const PRESETS: Preset[] = [
  { name: "Default", ratio: null },
  { name: "1:1", ratio: 1 },
  { name: "16:9", ratio: 16 / 9 },
  { name: "9:16", ratio: 9 / 16 },
  { name: "4:3", ratio: 4 / 3 },
  { name: "3:4", ratio: 3 / 4 },
];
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
type Tool = "none" | "pen" | "highlight" | "arrow" | "rect";
const TOOLS: { id: Tool; icon: string; label: string }[] = [
  { id: "pen", icon: "pen", label: "Pen" },
  { id: "highlight", icon: "highlight", label: "Highlighter" },
  { id: "arrow", icon: "arrow", label: "Arrow" },
  { id: "rect", icon: "rect", label: "Rectangle" },
];
export function VideoStudioPane(props: IDockviewPanelProps): ReactNode {
  const { resourceId } = paneParams(props);
  const clipId = new URLSearchParams(window.location.search).get("clip") ?? resourceId;
  // The webcam, recorded beside the screen (its own clip), and how many seconds after the screen it started.
  const camId = new URLSearchParams(window.location.search).get("cam");
  const camOffset = Number(new URLSearchParams(window.location.search).get("camOffset") ?? "0") || 0;
  // A recorded window's corner radius, in the video's pixels: its corners are drawn round, as on screen.
  const mediaRadius = Number(new URLSearchParams(window.location.search).get("radius") ?? "0") || 0;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const [ready, setReady] = useState(false);
  const [firstFrame, setFirstFrame] = useState(false);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [trim, setTrim] = useState<[number, number]>([0, 0]);

  const [preset, setPreset] = useState<Preset>(PRESETS[0]!);
  const [padding, setPadding] = useState(48);
  const [gradient, setGradient] = useState<[string, string] | null>(null);
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [titleSize, setTitleSize] = useState(120);
  const [captionSize, setCaptionSize] = useState(66);
  const [titleFont, setTitleFont] = useState("Poppins");
  const [captionFont, setCaptionFont] = useState("Inter");
  const [exporting, setExporting] = useState(false);
  const [toast, setToast] = useState("");
  const [filmstrip, setFilmstrip] = useState<string | null>(null);
  const [askWhereToSave, setAskWhereToSave] = useState(!getAutosave());
  // The camera bubble over the recording: its shape, size (share of the video's shorter side) and corner.
  const [camShape, setCamShape] = useState<CamShape>("circle");
  const [camSize, setCamSize] = useState(24);
  const [camCorner, setCamCorner] = useState<CamCorner>("bl");
  const camRef = useRef<HTMLVideoElement | null>(null);

  // Annotations (static overlay drawn on every frame — the screenshot tools brought into video).
  const [tool, setTool] = useState<Tool>("none");
  const [color, setColor] = useState(COLORS[0]!);
  const [width, setWidth] = useState(7);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [redo, setRedo] = useState<Annotation[]>([]);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const doUndo = () =>
    setAnnotations((a) => {
      if (!a.length) return a;
      setRedo((r) => [...r, a[a.length - 1]!]);
      return a.slice(0, -1);
    });
  const doRedo = () =>
    setRedo((r) => {
      if (!r.length) return r;
      setAnnotations((a) => [...a, r[r.length - 1]!]);
      return r.slice(0, -1);
    });
  const pickTool = (t: Tool) => {
    setTool(t);
    if (t === "highlight") setColor("#ffd60a");
  };

  // Build the offscreen <video> once.
  useEffect(() => {
    if (!clipId) return;
    setReady(false);
    setFirstFrame(false);
    const v = document.createElement("video");
    v.src = `/clip/${clipId}`;
    v.crossOrigin = "anonymous";
    v.muted = false;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadedmetadata = () => {
      setDuration(v.duration || 0);
      setTrim([0, v.duration || 0]);
      setReady(true);
      // A paused video at t=0 hasn't decoded a frame yet → the preview would be BLACK. Nudge the
      // playhead a hair to force the first frame to decode; the paint loop then shows it.
      try {
        v.currentTime = Math.min(0.1, (v.duration || 1) * 0.01);
      } catch {
        /* ignore */
      }
    };
    // First decoded frame is ready → drop the spinner.
    v.onseeked = () => setFirstFrame(true);
    v.oncanplay = () => setFirstFrame(true);
    v.ontimeupdate = () => setCur(v.currentTime);
    videoRef.current = v;
    return () => {
      v.pause();
      v.src = "";
    };
  }, [clipId]);

  // The camera's own <video>, kept in step with the recording's while previewing.
  useEffect(() => {
    if (!camId) return;
    const c = document.createElement("video");
    c.src = `/clip/${camId}`;
    c.crossOrigin = "anonymous";
    c.muted = true;
    c.playsInline = true;
    c.preload = "auto";
    camRef.current = c;
    return () => {
      c.pause();
      c.src = "";
      camRef.current = null;
    };
  }, [camId]);

  const sw = videoRef.current?.videoWidth || 1280;
  const sh = videoRef.current?.videoHeight || 720;

  // Build a filmstrip (sampled thumbnails) for the timeline, from a SEPARATE offscreen video so it
  // doesn't fight the preview/playback video for the playhead.
  useEffect(() => {
    if (!clipId || !ready || duration <= 0) return;
    let canceled = false;
    const fv = document.createElement("video");
    fv.src = `/clip/${clipId}`;
    fv.muted = true;
    fv.crossOrigin = "anonymous";
    fv.playsInline = true;
    const N = 14,
      thumbH = 56;
    const thumbW = Math.max(40, Math.round(thumbH * (sw / sh)));
    const strip = document.createElement("canvas");
    strip.width = thumbW * N;
    strip.height = thumbH;
    const sctx = strip.getContext("2d")!;
    let i = 0;
    const next = () => {
      if (canceled) return;
      if (i >= N) {
        setFilmstrip(strip.toDataURL("image/jpeg", 0.6));
        return;
      }
      fv.currentTime = Math.min(Math.max(0, duration - 0.05), ((i + 0.5) / N) * duration);
    };
    fv.onseeked = () => {
      if (canceled) return;
      try {
        sctx.drawImage(fv, i * thumbW, 0, thumbW, thumbH);
      } catch {
        /* not decodable yet */
      }
      i++;
      next();
    };
    fv.onloadeddata = () => next();
    return () => {
      canceled = true;
      fv.src = "";
    };
  }, [clipId, ready, duration, sw, sh]);
  // SHARED composition with the screenshot studio (editorCompose) → identical wrapping/spacing/grain.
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
  const geo = useMemo(() => computeGeo(sw, sh, frameOpts), [sw, sh, frameOpts]);

  // Single paint used by both preview and export. `vid` lets export drive a SEPARATE offscreen video so
  // the on-screen preview doesn't visibly play during export.
  const paint = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number, vid?: HTMLVideoElement, cam?: HTMLVideoElement | null) => {
      const v = vid ?? videoRef.current;
      if (!v) return;
      paintComposition(ctx, scale, {
        geo,
        gradient,
        titleFont,
        captionFont,
        media: v,
        mediaW: sw,
        mediaH: sh,
        crop: null,
        annotations,
        draft,
        mediaRadius,
      });
      const c = cam === undefined ? camRef.current : cam;
      if (c && camShape !== "off") {
        // Preview: the camera follows the recording (play, pause, seek). Export drives its own pair.
        if (cam === undefined) followVideo(c, v, camOffset);
        paintCamera(ctx, scale, c, { x: geo.imgX, y: geo.imgY, w: sw, h: sh }, camShape, camSize / 100, camCorner);
      }
    },
    [geo, gradient, titleFont, captionFont, sw, sh, annotations, draft, camShape, camSize, camCorner, camOffset, mediaRadius],
  );

  // Preview render. The rAF loop and the canvas sizing are SEPARATE effects, and the loop reads the
  // latest paint/geo through refs — so editing (annotations, padding, title…) never tears down and
  // recreates the loop, which previously blanked the canvas for a frame on every change (the flicker).
  const [view, setView] = useState({ scale: 1, w: 0, h: 0 });
  const paintRef = useRef(paint);
  paintRef.current = paint;
  const geoRef = useRef(geo);
  geoRef.current = geo;

  // Sizing only (when geo changes or the stage resizes); repaint immediately so the resize never shows
  // a blank frame.
  useEffect(() => {
    const el = wrapRef.current,
      cv = canvasRef.current;
    if (!el || !cv || !ready) return;
    const fit = () => {
      const g = geoRef.current;
      const scale = Math.min((el.clientWidth - 48) / g.w, (el.clientHeight - 48) / g.h, 1);
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.round(g.w * scale * dpr);
      cv.height = Math.round(g.h * scale * dpr);
      cv.style.width = `${g.w * scale}px`;
      cv.style.height = `${g.h * scale}px`;
      const cx = cv.getContext("2d")!;
      cx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintRef.current(cx, scale);
      setView({ scale, w: g.w * scale, h: g.h * scale });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ready, geo]);

  // The continuous draw loop — set up ONCE per recording, persists across edits.
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || !ready) return;
    let raf = 0;
    const loop = () => {
      const cx = cv.getContext("2d")!;
      const dpr = window.devicePixelRatio || 1;
      const scale = cv.width / dpr / geoRef.current.w;
      cx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintRef.current(cx, scale);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [ready]);

  // Loop playback within the trim range.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onTime = () => {
      if (v.currentTime >= trim[1]) {
        v.currentTime = trim[0];
        if (!playing) v.pause();
      }
    };
    v.addEventListener("timeupdate", onTime);
    return () => v.removeEventListener("timeupdate", onTime);
  }, [trim, playing]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      if (v.currentTime < trim[0] || v.currentTime >= trim[1]) v.currentTime = trim[0];
      void v.play();
      setPlaying(true);
    } else {
      v.pause();
      setPlaying(false);
    }
  };
  const seek = (t: number) => {
    const v = videoRef.current;
    if (v) {
      v.currentTime = t;
      setCur(t);
    }
  };

  // Annotation drawing (coords in VIDEO-pixel space, offset by the video's placement in the frame).
  const toImg = (e: React.PointerEvent): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / view.scale - geo.imgX, y: (e.clientY - r.top) / view.scale - geo.imgY };
  };
  const onDown = (e: React.PointerEvent) => {
    if (tool === "none") return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = toImg(e);
    const w = width * rscaleFor(sw); // stroke widths in video pixels, scaled to the recording resolution
    if (tool === "pen") setDraft({ kind: "pen", color, width: w, points: [p] });
    else if (tool === "highlight") setDraft({ kind: "highlight", color, width: w * 2.4, points: [p] });
    else if (tool === "arrow") setDraft({ kind: "arrow", color, width: w, a: p, b: p });
    else if (tool === "rect") setDraft({ kind: "rect", color, width: w, a: p, b: p });
  };
  const onMove = (e: React.PointerEvent) => {
    if (!draft) return;
    const p = toImg(e);
    if (draft.kind === "pen" || draft.kind === "highlight") setDraft({ ...draft, points: [...draft.points, p] });
    else setDraft({ ...draft, b: p });
  };
  const onUp = () => {
    if (draft) {
      setAnnotations((a) => [...a, draft]);
      setRedo([]);
      setDraft(null);
    }
  };

  const flash = (m: string) => {
    setToast(m);
    window.setTimeout(() => setToast(""), 1800);
  };

  // Export: record the composed canvas over the trimmed range. Drives a SEPARATE offscreen <video> so
  // the on-screen preview stays put (it used to visibly auto-play the preview during export).
  const save = async () => {
    if (exporting || !clipId) return;
    setExporting(true);
    const ev = document.createElement("video");
    let cev: HTMLVideoElement | null = null;
    ev.src = `/clip/${clipId}`;
    ev.muted = true;
    ev.crossOrigin = "anonymous";
    ev.playsInline = true;
    try {
      await new Promise<void>((res, rej) => {
        ev.onloadeddata = () => res();
        ev.onerror = () => rej(new Error("load"));
      });
      const out = document.createElement("canvas");
      out.width = Math.round(geo.w);
      out.height = Math.round(geo.h);
      const octx = out.getContext("2d")!;
      const stream = out.captureStream(30);
      const { mime, ext } = pickMime();
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      const done = new Promise<void>((res) => {
        rec.onstop = () => res();
      });
      ev.currentTime = trim[0];
      await new Promise((r) => {
        ev.onseeked = () => r(null);
      });
      if (camId && camShape !== "off") {
        cev = document.createElement("video");
        cev.src = `/clip/${camId}`;
        cev.muted = true;
        cev.crossOrigin = "anonymous";
        cev.playsInline = true;
        const c = cev;
        await new Promise<void>((res) => {
          c.onloadeddata = () => res();
          c.onerror = () => res(); // no camera then, rather than no export
        });
        if (c.readyState >= 2) {
          c.currentTime = Math.max(0, trim[0] - camOffset);
          await new Promise((r) => {
            c.onseeked = () => r(null);
            window.setTimeout(() => r(null), 1500);
          });
        } else cev = null;
      }
      // Start PLAYING before recording — otherwise the first rAF runs while ev.paused is still true
      // (play() is async) and the loop stopped instantly → an EMPTY file. Use a timeslice so chunks
      // flush periodically, and end on `ended`/trim-end (not `paused`).
      await ev.play().catch(() => {});
      if (cev && ev.currentTime >= camOffset) await cev.play().catch(() => {});
      paint(octx, 1, ev, cev); // prime a frame so the captured stream isn't blank
      rec.start(200);
      const end = Math.max(trim[1], trim[0] + 0.1);
      let raf = 0;
      const draw = () => {
        if (cev) followVideo(cev, ev, camOffset);
        paint(octx, 1, ev, cev);
        if (!ev.ended && ev.currentTime < end) raf = requestAnimationFrame(draw);
        else {
          cancelAnimationFrame(raf);
          ev.pause();
          if (rec.state !== "inactive") rec.stop();
        }
      };
      raf = requestAnimationFrame(draw);
      await done;
      const blob = new Blob(chunks, { type: mime.split(";")[0] });
      await saveBlob(blob, `Melon Recording ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${ext}`);
      flash("Saved");
    } catch {
      flash("Export failed");
    } finally {
      ev.src = "";
      if (cev) cev.src = "";
      setExporting(false);
    }
  };

  return (
    <div className="stu-root">
      <style>{CSS + EDITOR_CONTROLS_CSS}</style>
      <div className="mln-toolbar stu-toolbar" style={{ flexWrap: "wrap", rowGap: 8 }}>
        {TOOLS.map((t) => (
          <IconButton
            key={t.id}
            on={tool === t.id}
            title={t.label}
            onClick={() => pickTool(tool === t.id ? "none" : t.id)}
          >
            <Icon name={t.icon} />
          </IconButton>
        ))}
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
            <Slider value={width} min={1} max={20} onChange={setWidth} />
          </div>
        </div>
        <div style={{ flex: 1 }} />
        <IconButton title="Undo" disabled={!annotations.length} onClick={doUndo}>
          <Icon name="undo" />
        </IconButton>
        <IconButton title="Redo" disabled={!redo.length} onClick={doRedo}>
          <Icon name="redo" />
        </IconButton>
        <div className="mln-sep" />
        <TextButton variant="primary" onClick={save} disabled={exporting} title="Export trimmed video">
          <Icon name="download" size={15} /> {exporting ? "Exporting…" : "Save"}
        </TextButton>
      </div>

      <div className="stu-body">
        <div className="stu-stage mln-scroll" ref={wrapRef}>
          <div className="stu-frame" style={{ width: view.w, height: view.h }}>
            <canvas
              ref={canvasRef}
              className="stu-canvas"
              style={{ cursor: tool === "none" ? "default" : "crosshair" }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
            />
          </div>
          {(!ready || !firstFrame) && (
            <div className="stu-loading">
              <span className="stu-spinner" /> Loading recording…
            </div>
          )}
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
          {camId && (
            <PanelSection label="Camera">
              <div className="stu-presets">
                {CAM_SHAPES.map((c) => (
                  <button key={c.id} className={`stu-preset${camShape === c.id ? " is-on" : ""}`} onClick={() => setCamShape(c.id)}>
                    {c.label}
                  </button>
                ))}
              </div>
              {camShape !== "off" && (
                <>
                  <div className="edsizerow">
                    <span className="mln-label">Size</span>
                    <Slider value={camSize} min={10} max={50} onChange={setCamSize} />
                  </div>
                  <div className="stu-corners" role="radiogroup" aria-label="Camera position">
                    {CAM_CORNERS.map((c) => (
                      <button
                        key={c.id}
                        role="radio"
                        aria-checked={camCorner === c.id}
                        aria-label={c.label}
                        title={c.label}
                        className={`stu-corner stu-corner--${c.id}${camCorner === c.id ? " is-on" : ""}`}
                        onClick={() => setCamCorner(c.id)}
                      >
                        <span />
                      </button>
                    ))}
                  </div>
                </>
              )}
            </PanelSection>
          )}
          <PanelSection label="Background">
            <div className="stu-grads">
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
                  onClick={() => setGradient(g)}
                />
              ))}
            </div>
          </PanelSection>
          <PanelSection label="Padding">
            <Slider value={padding} min={0} max={260} onChange={setPadding} />
          </PanelSection>
          <PanelSection label="Title">
            <TextInput value={title} onChange={setTitle} placeholder="Add a title above…" />
            {title.trim() !== "" && (
              <div className="edtextopts">
                <FontPicker value={titleFont} onChange={setTitleFont} />
                <div className="edsizerow">
                  <span className="mln-label">Size</span>
                  <Slider value={titleSize} min={40} max={260} onChange={setTitleSize} />
                </div>
              </div>
            )}
          </PanelSection>
          <PanelSection label="Caption">
            <TextInput value={caption} onChange={setCaption} placeholder="Add a caption below…" />
            {caption.trim() !== "" && (
              <div className="edtextopts">
                <FontPicker value={captionFont} onChange={setCaptionFont} />
                <div className="edsizerow">
                  <span className="mln-label">Size</span>
                  <Slider value={captionSize} min={20} max={160} onChange={setCaptionSize} />
                </div>
              </div>
            )}
          </PanelSection>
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

      <Timeline
        duration={duration}
        cur={cur}
        trim={trim}
        playing={playing}
        filmstrip={filmstrip}
        onTogglePlay={togglePlay}
        onSeek={seek}
        onTrim={(t) => setTrim(t)}
      />
      {toast && <div className="mln-toast">{toast}</div>}
    </div>
  );
}

/** Premium bottom timeline: filmstrip track, draggable trim handles, a live playhead, play/pause and a
 * centisecond timecode. Scrubbing stays inside the trimmed range. */
function Timeline({
  duration,
  cur,
  trim,
  playing,
  filmstrip,
  onTogglePlay,
  onSeek,
  onTrim,
}: {
  duration: number;
  cur: number;
  trim: [number, number];
  playing: boolean;
  filmstrip: string | null;
  onTogglePlay: () => void;
  onSeek: (t: number) => void;
  onTrim: (t: [number, number]) => void;
}): ReactNode {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<null | "start" | "end" | "scrub">(null);
  const dur = duration || 1;
  const pct = (t: number) => `${Math.max(0, Math.min(100, (t / dur) * 100))}%`;
  const timeAt = (clientX: number): number => {
    const r = trackRef.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * dur;
  };
  const apply = (mode: "start" | "end" | "scrub", t: number) => {
    if (mode === "start") onTrim([Math.min(t, trim[1] - 0.1), trim[1]]);
    else if (mode === "end") onTrim([trim[0], Math.max(t, trim[0] + 0.1)]);
    else onSeek(Math.min(Math.max(t, trim[0]), trim[1]));
  };
  const down = (mode: "start" | "end" | "scrub") => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = mode;
    apply(mode, timeAt(e.clientX));
  };
  const onMove = (e: React.PointerEvent) => {
    if (dragRef.current) apply(dragRef.current, timeAt(e.clientX));
  };
  const onUp = () => {
    dragRef.current = null;
  };
  const selW = `${Math.max(0, ((trim[1] - trim[0]) / dur) * 100)}%`;

  return (
    <div className="vid-timeline">
      <button className="vid-play" onClick={onTogglePlay} title={playing ? "Pause" : "Play"}>
        <Icon name={playing ? "stop" : "play"} filled size={14} />
      </button>
      <span className="vid-tc">
        {fmtMs(cur)}
        <span className="vid-tc-dim"> / {fmtMs(dur)}</span>
      </span>
      <div className="vid-track" ref={trackRef} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp}>
        <div
          className="vid-strip"
          style={filmstrip ? { backgroundImage: `url(${filmstrip})` } : undefined}
          onPointerDown={down("scrub")}
        />
        <div className="vid-dim" style={{ left: 0, width: pct(trim[0]) }} />
        <div className="vid-dim" style={{ left: pct(trim[1]), right: 0 }} />
        <div className="vid-sel" style={{ left: pct(trim[0]), width: selW }} />
        <div className="vid-handle" style={{ left: pct(trim[0]) }} onPointerDown={down("start")}>
          <span />
        </div>
        <div className="vid-handle" style={{ left: pct(trim[1]) }} onPointerDown={down("end")}>
          <span />
        </div>
        <div className="vid-playhead" style={{ left: pct(cur) }} />
      </div>
    </div>
  );
}

type CamShape = "circle" | "rounded" | "off";
type CamCorner = "tl" | "tr" | "bl" | "br";
const CAM_SHAPES: { id: CamShape; label: string }[] = [
  { id: "circle", label: "Circle" },
  { id: "rounded", label: "Rounded" },
  { id: "off", label: "Hidden" },
];
const CAM_CORNERS: { id: CamCorner; label: string }[] = [
  { id: "tl", label: "Top left" },
  { id: "tr", label: "Top right" },
  { id: "bl", label: "Bottom left" },
  { id: "br", label: "Bottom right" },
];

/** Keep the camera's <video> on the recording's clock: `offset` seconds after the screen began. Before the camera
 *  started (or after it ended) it waits on its first (or last) frame. */
function followVideo(cam: HTMLVideoElement, main: HTMLVideoElement, offset: number): void {
  if (cam.readyState < 1) return;
  const target = main.currentTime - offset;
  const inRange = target >= 0 && (!cam.duration || target < cam.duration);
  if (Math.abs(cam.currentTime - Math.max(0, target)) > 0.25) {
    try {
      cam.currentTime = Math.max(0, Math.min(target, (cam.duration || target) - 0.05));
    } catch {
      /* not seekable yet */
    }
  }
  if (!main.paused && inRange) {
    if (cam.paused) void cam.play().catch(() => {});
  } else if (!cam.paused) cam.pause();
}

/** The camera bubble over the video area (`box`, in composition pixels): a square cut from the middle of the camera's
 *  picture, mirrored like a mirror, in a circle or a rounded square with a thin light ring and a soft shadow. */
export function paintCamera(
  ctx: CanvasRenderingContext2D,
  scale: number,
  cam: HTMLVideoElement,
  box: { x: number; y: number; w: number; h: number },
  shape: "circle" | "rounded",
  size: number,
  corner: CamCorner,
): void {
  const vw = cam.videoWidth,
    vh = cam.videoHeight;
  if (!vw || !vh) return;
  const short = Math.min(box.w, box.h);
  const d = short * size;
  const m = short * 0.035;
  const x = box.x + (corner.endsWith("l") ? m : box.w - m - d);
  const y = box.y + (corner.startsWith("t") ? m : box.h - m - d);
  const r = shape === "circle" ? d / 2 : d * 0.16;
  const side = Math.min(vw, vh);
  ctx.save();
  ctx.scale(scale, scale);
  const path = new Path2D();
  path.roundRect(x, y, d, d, r);
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.35)";
  ctx.shadowBlur = d * 0.08;
  ctx.shadowOffsetY = d * 0.02;
  ctx.fillStyle = "#111";
  ctx.fill(path);
  ctx.restore();
  ctx.save();
  ctx.clip(path);
  ctx.translate(x + d, y);
  ctx.scale(-1, 1); // a mirror image, as the camera preview showed while recording
  ctx.drawImage(cam, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, d, d);
  ctx.restore();
  ctx.lineWidth = Math.max(2, d * 0.018);
  ctx.strokeStyle = "rgba(255,255,255,0.85)";
  ctx.stroke(path);
  ctx.restore();
}

// Prefer MP4 (H.264) so exports play everywhere; fall back to WebM only if the engine can't mux MP4.
function pickMime(): { mime: string; ext: string } {
  const mp4 = ["video/mp4;codecs=h264", "video/mp4;codecs=avc1.42E01E", "video/mp4"];
  for (const m of mp4)
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return { mime: m, ext: "mp4" };
  for (const m of ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return { mime: m, ext: "webm" };
  }
  return { mime: "video/webm", ext: "webm" };
}
/** m:ss.cs timecode (centiseconds) for the timeline. */
function fmtMs(t: number): string {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const cs = Math.floor((t * 100) % 100);
  return `${m}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

const CSS = `
.stu-root{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:13px/1.4 var(--font-ui)}
.stu-time{font:600 12px/1 var(--font-mono);color:var(--text-muted);margin-left:6px}
.stu-thick{display:flex;align-items:center;gap:10px}
.stu-body{flex:1;display:flex;min-height:0}
.stu-stage{flex:1;display:flex;align-items:center;justify-content:center;overflow:auto;background:radial-gradient(circle at 50% 0%, #1f2024, var(--bg-sunken));padding:24px;position:relative}
.stu-frame{position:relative;background-image:
  linear-gradient(45deg,rgba(255,255,255,.06) 25%,transparent 25%,transparent 75%,rgba(255,255,255,.06) 75%),
  linear-gradient(45deg,rgba(255,255,255,.06) 25%,transparent 25%,transparent 75%,rgba(255,255,255,.06) 75%);
  background-size:18px 18px;background-position:0 0,9px 9px;background-color:#2b2c31;border-radius:8px}
.stu-canvas{display:block;border-radius:8px}
.stu-loading{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:8px;color:var(--text-faint);font-size:12px}
.stu-spinner{width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.18);border-top-color:rgba(255,255,255,.85);animation:stu-spin .7s linear infinite;display:inline-block}
@keyframes stu-spin{to{transform:rotate(360deg)}}
.stu-side{width:248px;background:var(--bg-panel);border-left:1px solid var(--border-subtle);padding:16px;overflow-y:auto}
.stu-presets{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px}
.stu-corners{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:10px}
.stu-corner{position:relative;height:30px;border-radius:8px;border:1px solid var(--border);background:var(--bg-panel);cursor:pointer}
.stu-corner:hover{background:var(--bg-hover)}
.stu-corner.is-on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.stu-corner span{position:absolute;width:9px;height:9px;border-radius:50%;background:var(--text-muted)}
.stu-corner.is-on span{background:var(--accent)}
.stu-corner--tl span{top:5px;left:6px}.stu-corner--tr span{top:5px;right:6px}
.stu-corner--bl span{bottom:5px;left:6px}.stu-corner--br span{bottom:5px;right:6px}
.stu-preset{height:30px;border:1px solid var(--border);background:var(--bg-raised);color:var(--text-muted);border-radius:8px;cursor:pointer;font:600 11.5px/1 var(--font-ui)}
.stu-preset.is-on{background:var(--accent-grad);border-color:transparent;color:#fff}
.stu-grads{display:grid;grid-template-columns:repeat(4,1fr);gap:7px}
.stu-grad{height:34px;border-radius:9px;border:2px solid transparent;cursor:pointer}
.stu-grad.is-on{border-color:var(--bg-panel);box-shadow:0 0 0 2px var(--accent)}
.stu-grad--none{background:
  linear-gradient(45deg,#3a3b40 25%,transparent 25%,transparent 75%,#3a3b40 75%) 0 0/12px 12px,
  linear-gradient(45deg,#3a3b40 25%,#222327 25%,#222327 75%,#3a3b40 75%) 6px 6px/12px 12px,#222327}
.stu-check{display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--text);cursor:pointer;user-select:none}
.stu-check input{accent-color:var(--accent);width:14px;height:14px}
.stu-hint{margin-top:7px;font-size:11px;color:var(--text-faint)}

/* Premium timeline */
.vid-timeline{display:flex;align-items:center;gap:12px;padding:10px 16px;background:var(--bg-panel);
  border-top:1px solid var(--border-subtle)}
.vid-play{flex:none;width:34px;height:34px;display:grid;place-items:center;border:0;border-radius:9px;
  background:var(--accent-grad);color:#fff;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)}
.vid-play:hover{filter:brightness(1.08)}
.vid-tc{flex:none;font:600 12px/1 var(--font-mono);color:var(--text);min-width:120px}
.vid-tc-dim{color:var(--text-faint)}
.vid-track{position:relative;flex:1;height:56px;border-radius:10px;overflow:hidden;cursor:pointer;
  background:var(--bg-sunken);border:1px solid var(--border);box-shadow:inset 0 0 0 1px rgba(255,255,255,.02)}
.vid-strip{position:absolute;inset:0;background-size:cover;background-position:center;background-repeat:no-repeat;
  image-rendering:auto}
.vid-dim{position:absolute;top:0;bottom:0;background:rgba(12,12,14,.62);pointer-events:none;backdrop-filter:saturate(.4)}
.vid-sel{position:absolute;top:0;bottom:0;pointer-events:none;border:2px solid var(--accent);border-radius:8px;
  box-shadow:0 0 0 1px rgba(0,0,0,.35)}
.vid-handle{position:absolute;top:0;bottom:0;width:14px;margin-left:-7px;display:grid;place-items:center;
  cursor:ew-resize;z-index:3}
.vid-handle span{display:block;width:6px;height:60%;border-radius:3px;background:var(--accent);
  box-shadow:0 1px 4px rgba(0,0,0,.5)}
.vid-handle:hover span{filter:brightness(1.15)}
.vid-playhead{position:absolute;top:-2px;bottom:-2px;width:2px;margin-left:-1px;background:#fff;pointer-events:none;
  box-shadow:0 0 6px rgba(0,0,0,.6);z-index:4}
.vid-playhead::before{content:"";position:absolute;top:-1px;left:-4px;width:10px;height:6px;border-radius:2px;background:#fff}
`;
