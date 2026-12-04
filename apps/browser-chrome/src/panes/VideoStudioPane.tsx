/**
 * Video Studio — the screen-recording counterpart of the Screenshot Studio (melon://videostudio?clip=<id>
 * [&cam=<id>&camOffset=<s>][&radius=<px>]). It reuses the SAME composition (editorCompose: background preset, rounded
 * card + layered shadow, title/subtitle, watermark, aspect/social presets) and inspector, around a VIDEO, plus a TRIM
 * timeline and the webcam bubble. The webcam clip can carry the microphone: that voice-over plays in the preview and
 * is mixed into the export (on the camera's clock, so it stays aligned with the camera offset and the trim), even
 * when the bubble is hidden.
 *
 * Preview and export share one paint: the static parts (background, shadow, text) are a cached plate bitmap, so a
 * frame is just plate + video frame + annotations + camera. Export plays a SEPARATE offscreen video through the trimmed
 * range in real time and records the composed canvas (canvas.captureStream → MediaRecorder), with a progress card,
 * Cancel, and editing locked meanwhile.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { Icon, Segmented, Slider } from "@melon/ui";
import { paneParams } from "./util.js";
import { chooseSaveTarget, getAutosave, setAutosave } from "./save.js";
import {
  computeGeo,
  paintComposition,
  rscaleFor,
  type Annotation,
  type FrameOpts,
  type Geo,
  type Pt,
} from "./editorCompose.js";
import { EDITOR_CONTROLS_CSS } from "./editorControls.js";
import { isTransparentBg } from "./studioBackgrounds.js";
import { aspectById, exportProgress, exportSize, fmtDuration, pickMime, type ExportProgress } from "./studioStyle.js";
import {
  FrameSection,
  PresetSection,
  ensureStyleFonts,
  Row,
  SaveOptions,
  Section,
  STUDIO_CSS,
  StudioBar,
  TextSection,
  Toast,
  useFontsReady,
  useStudioStyle,
  useToast,
  type ToolDef,
} from "./studioUi.js";
import { isTyping } from "./ScreenshotPane.js";

type Tool = "none" | "pen" | "highlight" | "arrow" | "rect";
const TOOLS: ToolDef<Tool>[] = [
  { id: "pen", icon: "pen", label: "Pen", key: "P" },
  { id: "highlight", icon: "highlight", label: "Highlighter", key: "H" },
  { id: "arrow", icon: "arrow", label: "Arrow", key: "A" },
  { id: "rect", icon: "rect", label: "Rectangle", key: "R" },
];
// Real-time encoders choke on huge canvases: cap the long side (a Retina window recording + padding can exceed 4K).
const VIDEO_MAX_LONG = 3840;

export function VideoStudioPane(props: IDockviewPanelProps): ReactNode {
  const { resourceId } = paneParams(props);
  const q = new URLSearchParams(window.location.search);
  const clipId = q.get("clip") ?? resourceId;
  // The webcam, recorded beside the screen (its own clip), and how many seconds after the screen it started.
  const camId = q.get("cam");
  const camOffset = Number(q.get("camOffset") ?? "0") || 0;
  // A recorded window's corner radius, in the video's pixels: its corners are drawn round, as on screen.
  const mediaRadius = Math.max(0, Number(q.get("radius") ?? "0") || 0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [loadTick, setLoadTick] = useState(0);
  const [firstFrame, setFirstFrame] = useState(false);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  const [trim, setTrim] = useState<[number, number]>([0, 0]);

  const [style, update] = useStudioStyle();
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [fontTick, setFontTick] = useState(0);
  useFontsReady(useCallback(() => setFontTick((t) => t + 1), []));
  const [toast, flash] = useToast();
  const [filmstrip, setFilmstrip] = useState<string | null>(null);
  const [askWhereToSave, setAskWhereToSave] = useState(!getAutosave());
  // The camera bubble over the recording: its shape, size (share of the video's shorter side) and corner.
  const [camShape, setCamShape] = useState<CamShape>("circle");
  const [camSize, setCamSize] = useState(24);
  const [camCorner, setCamCorner] = useState<CamCorner>("bl");
  const camRef = useRef<HTMLVideoElement | null>(null);
  // The camera clip may carry the microphone (AAC). It's the voice-over: it plays and exports even with the bubble
  // hidden, unless the user mutes it.
  const [camHasAudio, setCamHasAudio] = useState(false);
  const [voiceOn, setVoiceOn] = useState(true);

  // Export: null when idle, else live progress. `cancelRef` stops the running export and discards it.
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const exporting = progress != null;
  // Lock the inspector while exporting (inert: no focus, no clicks) — edits mid-export would change the output.
  const inspRef = useRef<HTMLElement>(null);
  useEffect(() => {
    inspRef.current?.toggleAttribute("inert", exporting);
  }, [exporting]);

  // Annotations (static overlay drawn on every frame — the screenshot tools brought into video).
  const [tool, setTool] = useState<Tool>("none");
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
    if (t === "highlight") update({ annColor: "#ffd60a" });
  };

  // Build the offscreen <video> once.
  useEffect(() => {
    if (!clipId) return;
    setReady(false);
    setFirstFrame(false);
    setLoadError(false);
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
      // A paused video at t=0 hasn't decoded a frame yet → the preview would be BLACK. Nudge the playhead a hair
      // to force the first frame to decode; the paint loop then shows it.
      try {
        v.currentTime = Math.min(0.1, (v.duration || 1) * 0.01);
      } catch {
        /* ignore */
      }
    };
    v.onerror = () => setLoadError(true);
    // First decoded frame is ready → drop the skeleton.
    v.onseeked = () => setFirstFrame(true);
    v.oncanplay = () => setFirstFrame(true);
    v.ontimeupdate = () => setCur(v.currentTime);
    v.onpause = () => setPlaying(false);
    videoRef.current = v;
    return () => {
      v.pause();
      v.src = "";
    };
  }, [clipId, loadTick]);

  // The camera's own <video>, kept in step with the recording's while previewing.
  useEffect(() => {
    if (!camId) return;
    const c = document.createElement("video");
    c.src = `/clip/${camId}`;
    c.crossOrigin = "anonymous";
    c.muted = true; // unmuted below once we know it has a voice track
    c.playsInline = true;
    c.preload = "auto";
    c.onloadedmetadata = () => setCamHasAudio(mediaHasAudio(c));
    camRef.current = c;
    return () => {
      c.pause();
      c.src = "";
      camRef.current = null;
      setCamHasAudio(false);
    };
  }, [camId]);
  useEffect(() => {
    const c = camRef.current;
    if (c) c.muted = !(camHasAudio && voiceOn);
  }, [camHasAudio, voiceOn, camId]);

  const sw = (ready && videoRef.current?.videoWidth) || 1280;
  const sh = (ready && videoRef.current?.videoHeight) || 720;

  // Build a filmstrip (sampled thumbnails) for the timeline, from a SEPARATE offscreen video so it doesn't fight
  // the preview/playback video for the playhead.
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

  const aspect = aspectById(style.aspect);
  const frameOpts: FrameOpts = useMemo(
    () => ({ style, title, caption, ratio: aspect.ratio, mediaRadius }),
    // fontTick: re-wrap text once web fonts have loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [style, title, caption, aspect, mediaRadius, fontTick],
  );
  const geo = useMemo(() => computeGeo(sw, sh, frameOpts), [sw, sh, frameOpts]);
  const out = exportSize(geo.w, geo.h, aspect, { maxLong: VIDEO_MAX_LONG, even: true });

  // Single paint used by both preview and export. `vid` lets export drive a SEPARATE offscreen video so the
  // on-screen preview doesn't visibly play during export.
  const paint = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      scale: number,
      vid?: HTMLVideoElement,
      cam?: HTMLVideoElement | null,
      geoOverride?: Geo,
    ) => {
      const v = vid ?? videoRef.current;
      if (!v) return;
      const geo_ = geoOverride ?? geo;
      paintComposition(ctx, scale, {
        geo: geo_,
        opts: frameOpts,
        media: v,
        mediaW: sw,
        mediaH: sh,
        crop: null,
        annotations,
        draft,
      });
      const c = cam === undefined ? camRef.current : cam;
      // Preview: the camera follows the recording (play, pause, seek) — even hidden, it carries the voice. Export
      // drives its own pair.
      if (c && cam === undefined) followVideo(c, v, camOffset);
      if (c && camShape !== "off") {
        paintCamera(ctx, scale, c, { x: geo_.imgX, y: geo_.imgY, w: sw, h: sh }, camShape, camSize / 100, camCorner);
      }
    },
    [geo, frameOpts, sw, sh, annotations, draft, camShape, camSize, camCorner, camOffset],
  );

  // Preview render. The rAF loop and the canvas sizing are SEPARATE effects, and the loop reads the latest
  // paint/geo through refs — so editing never tears down and recreates the loop (that blanked the canvas for a
  // frame on every change).
  const [view, setView] = useState({ scale: 1, w: 0, h: 0 });
  const paintRef = useRef(paint);
  paintRef.current = paint;
  const geoRef = useRef(geo);
  geoRef.current = geo;
  const sizeTick = useRef(0);

  // Sizing only (when geo changes or the stage resizes); repaint immediately so a resize never shows a blank frame.
  useEffect(() => {
    const el = wrapRef.current,
      cv = canvasRef.current;
    if (!el || !cv || !ready) return;
    const fit = () => {
      const g = geoRef.current;
      const m = el.clientWidth < 700 ? 24 : 40;
      const scale = Math.min((el.clientWidth - m * 2) / g.w, (el.clientHeight - m * 2) / g.h, 1);
      const dpr = window.devicePixelRatio || 1;
      cv.width = Math.max(1, Math.round(g.w * scale * dpr));
      cv.height = Math.max(1, Math.round(g.h * scale * dpr));
      cv.style.width = `${g.w * scale}px`;
      cv.style.height = `${g.h * scale}px`;
      const cx = cv.getContext("2d")!;
      cx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paintRef.current(cx, scale);
      sizeTick.current++;
      setView({ scale, w: g.w * scale, h: g.h * scale });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ready, geo]);

  // The continuous draw loop — set up ONCE per recording. It only repaints when something changed (a new frame,
  // an edit, a resize, the camera moving), so a paused editor costs nothing.
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || !ready) return;
    let raf = 0;
    let last: unknown[] = [];
    const loop = () => {
      const v = videoRef.current;
      const c = camRef.current;
      const sig = [
        paintRef.current,
        v?.currentTime,
        v?.paused,
        v?.readyState,
        c?.currentTime,
        c?.readyState,
        sizeTick.current,
        cv.width,
      ];
      if (sig.some((x, i) => x !== last[i])) {
        last = sig;
        const cx = cv.getContext("2d")!;
        const dpr = window.devicePixelRatio || 1;
        const scale = cv.width / dpr / geoRef.current.w;
        cx.setTransform(dpr, 0, 0, dpr, 0, 0);
        paintRef.current(cx, scale);
      }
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
    if (!v || exporting) return;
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
    if (tool === "none" || exporting || e.button !== 0) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = toImg(e);
    const w = style.annWidth * rscaleFor(sw); // stroke widths in video pixels, scaled to the recording resolution
    const color = style.annColor;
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
      const ok =
        draft.kind === "pen" || draft.kind === "highlight"
          ? draft.points.length > 1
          : Math.hypot(draft.a.x - draft.b.x, draft.a.y - draft.b.y) > 4;
      if (ok) {
        setAnnotations((a) => [...a, draft]);
        setRedo([]);
      }
      setDraft(null);
    }
  };

  // Export: record the composed canvas over the trimmed range. Drives a SEPARATE offscreen <video> so the
  // on-screen preview stays put.
  const save = async () => {
    if (exporting || !clipId || !ready) return;
    const withVoice = !!camId && camHasAudio && voiceOn;
    const { mime, ext } = pickMime(withVoice);
    const name = `Melon Recording ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${ext}`;
    // Ask where to save FIRST, while this click still counts as a user gesture.
    const target = await chooseSaveTarget(name);
    if (!target) return;
    videoRef.current?.pause();
    const start = trim[0];
    const end = Math.max(trim[1], trim[0] + 0.1);
    setProgress({ fraction: 0, elapsedSec: 0, remainingSec: null });
    let canceled = false;
    let stop = () => {};
    cancelRef.current = () => {
      canceled = true;
      stop();
    };
    const ev = document.createElement("video");
    let cev: HTMLVideoElement | null = null;
    let audio: AudioContext | null = null;
    ev.src = `/clip/${clipId}`;
    ev.muted = true;
    ev.crossOrigin = "anonymous";
    ev.playsInline = true;
    try {
      await new Promise<void>((res, rej) => {
        ev.onloadeddata = () => res();
        ev.onerror = () => rej(new Error("load"));
      });
      // The title must be drawn in the chosen face: wait for it (re-measuring the text if it only just loaded).
      const late = await ensureStyleFonts(style);
      const g = late ? computeGeo(sw, sh, frameOpts) : geo;
      const o = late ? exportSize(g.w, g.h, aspect, { maxLong: VIDEO_MAX_LONG, even: true }) : out;
      const outCv = document.createElement("canvas");
      outCv.width = o.w;
      outCv.height = o.h;
      const octx = outCv.getContext("2d")!;
      const stream = outCv.captureStream(30);
      ev.currentTime = start;
      await new Promise((r) => {
        ev.onseeked = () => r(null);
      });
      if (camId && (camShape !== "off" || withVoice)) {
        cev = document.createElement("video");
        cev.src = `/clip/${camId}`;
        // Not muted when it carries the voice: a muted element feeds silence to the audio graph. The graph below
        // reroutes its sound into the recording, so nothing plays out loud.
        cev.muted = !withVoice;
        cev.crossOrigin = "anonymous";
        cev.playsInline = true;
        const c = cev;
        await new Promise<void>((res) => {
          c.onloadeddata = () => res();
          c.onerror = () => res(); // no camera then, rather than no export
        });
        if (c.readyState >= 2) {
          c.currentTime = Math.max(0, start - camOffset);
          await new Promise((r) => {
            c.onseeked = () => r(null);
            window.setTimeout(() => r(null), 1500);
          });
        } else cev = null;
      }
      if (cev && withVoice && mediaHasAudio(cev)) {
        // Voice-over: camera audio → the recorder, on the same clock as the camera (it only plays while the
        // recording is past the camera's start, exactly like the picture).
        audio = new AudioContext();
        const dest = audio.createMediaStreamDestination();
        audio.createMediaElementSource(cev).connect(dest);
        await audio.resume().catch(() => {});
        for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);
      }
      const rec = new MediaRecorder(stream, {
        mimeType: mime,
        videoBitsPerSecond: bitrateFor(o.w, o.h),
        ...(audio ? { audioBitsPerSecond: 128_000 } : {}),
      });
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      const done = new Promise<void>((res) => {
        rec.onstop = () => res();
      });
      if (canceled) throw new Error("canceled");
      // Start PLAYING before recording — otherwise the first rAF runs while ev.paused is still true (play() is
      // async) and the loop stopped instantly → an EMPTY file. Use a timeslice so chunks flush periodically, and
      // end on `ended`/trim-end (not `paused`).
      await ev.play().catch(() => {});
      if (cev && ev.currentTime >= camOffset) await cev.play().catch(() => {});
      const paintOut = (c: HTMLVideoElement | null) => paint(octx, o.scale, ev, c, g);
      paintOut(cev); // prime a frame so the captured stream isn't blank
      rec.start(200);
      const t0 = performance.now();
      let raf = 0;
      let lastUi = 0;
      stop = () => {
        cancelAnimationFrame(raf);
        ev.pause();
        cev?.pause();
        if (rec.state !== "inactive") rec.stop();
      };
      const draw = () => {
        if (cev) followVideo(cev, ev, camOffset);
        paintOut(cev);
        const now = performance.now();
        if (now - lastUi > 120) {
          lastUi = now;
          setProgress(exportProgress(start, end, ev.currentTime, now - t0));
        }
        if (!ev.ended && ev.currentTime < end) raf = requestAnimationFrame(draw);
        else stop();
      };
      raf = requestAnimationFrame(draw);
      await done;
      if (canceled) throw new Error("canceled");
      setProgress(exportProgress(start, end, end, performance.now() - t0));
      await target(new Blob(chunks, { type: mime.split(";")[0] }));
      flash(askWhereToSave ? "Video saved" : "Video saved to Downloads");
    } catch {
      if (canceled) flash("Export canceled", "info");
      else flash("Export failed", "error");
    } finally {
      ev.src = "";
      if (cev) cev.src = "";
      void audio?.close().catch(() => {});
      cancelRef.current = null;
      setProgress(null);
    }
  };
  const cancelExport = () => cancelRef.current?.();

  // Keyboard: Space play/pause, ⌘Z/⇧⌘Z, ⌘S export, Escape cancels an export, tool letters.
  const keyRef = useRef({ togglePlay, doUndo, doRedo, save, cancelExport, pickTool, exporting, tool });
  keyRef.current = { togglePlay, doUndo, doRedo, save, cancelExport, pickTool, exporting, tool };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const r = keyRef.current;
      if (r.exporting) {
        if (e.key === "Escape") r.cancelExport();
        return;
      }
      if (isTyping()) return;
      const k = e.key.toLowerCase();
      if (e.metaKey || e.ctrlKey) {
        if (k === "z") {
          e.preventDefault();
          if (e.shiftKey) r.doRedo();
          else r.doUndo();
        } else if (k === "s") {
          e.preventDefault();
          void r.save();
        }
        return;
      }
      if (e.altKey) return;
      if (e.key === " ") {
        e.preventDefault();
        r.togglePlay();
        return;
      }
      if (e.key === "Escape" && r.tool !== "none") r.pickTool("none");
      const t = TOOLS.find((x) => x.key?.toLowerCase() === k);
      if (t) r.pickTool(r.tool === t.id ? "none" : t.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const clear = isTransparentBg(style.bg);
  const showSkeleton = !loadError && (!ready || !firstFrame);

  return (
    <div className="sx-root">
      <style>{STUDIO_CSS + EDITOR_CONTROLS_CSS + VIDEO_CSS}</style>
      <StudioBar
        tools={TOOLS}
        tool={tool}
        onTool={(t) => pickTool(tool === t ? "none" : t)}
        color={style.annColor}
        width={style.annWidth}
        onColor={(c) => update({ annColor: c })}
        onWidth={(w) => update({ annWidth: w })}
        canUndo={annotations.length > 0}
        canRedo={redo.length > 0}
        onUndo={doUndo}
        onRedo={doRedo}
        disabled={exporting}
      >
        <button
          className="mln-btn mln-btn--primary sx-act"
          onClick={save}
          disabled={exporting || !ready}
          title="Export the trimmed video (⌘S)"
        >
          <Icon name="download" size={15} /> Export
        </button>
      </StudioBar>

      <div className="sx-body">
        <div className="sx-stage" ref={wrapRef}>
          <div
            className={`sx-frame${clear ? " is-clear" : ""}`}
            style={{ width: view.w, height: view.h, visibility: showSkeleton ? "hidden" : undefined }}
          >
            <canvas
              ref={canvasRef}
              className="sx-canvas"
              style={{ cursor: tool === "none" || exporting ? "default" : "crosshair" }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
            />
          </div>
          {showSkeleton && (
            <div className="sx-skel" aria-label="Loading recording">
              <span className="mln-skeleton" />
            </div>
          )}
          {loadError && (
            <div className="mln-empty">
              <div className="mln-empty__icon">
                <Icon name="record" />
              </div>
              <div className="mln-empty__title">This recording couldn't be loaded</div>
              <div className="mln-empty__hint">It may have expired or still be finishing. Try again in a moment.</div>
              <button className="mln-btn" onClick={() => setLoadTick((t) => t + 1)}>
                Try again
              </button>
            </div>
          )}
          {progress && <ExportCard progress={progress} onCancel={cancelExport} size={`${out.w} × ${out.h}`} />}
        </div>

        <aside className="sx-insp mln-scroll" aria-label="Style" aria-disabled={exporting || undefined} ref={inspRef}>
          <PresetSection style={style} onChange={(s) => update(s)} />
          <FrameSection
            style={style}
            update={update}
            ownCorners={mediaRadius > 0}
            outputLabel={ready ? `${out.w} × ${out.h}` : undefined}
          />
          {camId && (
            <Section title="Camera">
              <div className="sx-stack">
                <Segmented<CamShape> options={CAM_SHAPES} value={camShape} onChange={setCamShape} />
                {camHasAudio && (
                  <Row label="Voice">
                    <Segmented<"on" | "off">
                      options={[
                        { value: "on", label: "On" },
                        { value: "off", label: "Muted" },
                      ]}
                      value={voiceOn ? "on" : "off"}
                      onChange={(v) => setVoiceOn(v === "on")}
                    />
                  </Row>
                )}
                {camShape !== "off" && (
                  <>
                    <Row label="Size" value={`${camSize}%`}>
                      <Slider value={camSize} min={10} max={50} onChange={setCamSize} />
                    </Row>
                    <Row label="Corner">
                      <div className="vx-corners" role="radiogroup" aria-label="Camera position">
                        {CAM_CORNERS.map((c) => (
                          <button
                            key={c.id}
                            role="radio"
                            aria-checked={camCorner === c.id}
                            aria-label={c.label}
                            title={c.label}
                            className={`vx-corner vx-corner--${c.id}${camCorner === c.id ? " is-on" : ""}`}
                            onClick={() => setCamCorner(c.id)}
                          >
                            <span />
                          </button>
                        ))}
                      </div>
                    </Row>
                  </>
                )}
              </div>
            </Section>
          )}
          <TextSection
            title={title}
            caption={caption}
            setTitle={setTitle}
            setCaption={setCaption}
            style={style}
            update={update}
          />
          <SaveOptions
            ask={askWhereToSave}
            onAsk={(v) => {
              setAskWhereToSave(v);
              setAutosave(!v);
            }}
          >
            <div className="vx-trimnote">
              Exports {fmtDuration(Math.max(0, trim[1] - trim[0]))} ({fmtMs(trim[0])} – {fmtMs(trim[1])}) in real time.
            </div>
          </SaveOptions>
        </aside>
      </div>

      <Timeline
        duration={duration}
        cur={cur}
        trim={trim}
        playing={playing}
        filmstrip={filmstrip}
        disabled={exporting || !ready}
        onTogglePlay={togglePlay}
        onSeek={seek}
        onTrim={(t) => setTrim(t)}
      />
      <Toast toast={toast} />
    </div>
  );
}

/** The export progress card over the stage: bar, percentage, elapsed / remaining, Cancel. */
function ExportCard({
  progress,
  onCancel,
  size,
}: {
  progress: ExportProgress;
  onCancel: () => void;
  size: string;
}): ReactNode {
  const pct = Math.round(progress.fraction * 100);
  return (
    <div className="vx-scrim" role="dialog" aria-label="Exporting video">
      <div className="vx-card">
        <div className="vx-card__head">
          <span className="vx-card__title">Exporting video</span>
          <span className="vx-card__pct">{pct}%</span>
        </div>
        <div className="vx-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <span style={{ width: `${progress.fraction * 100}%` }} />
        </div>
        <div className="vx-card__meta">
          <span>
            {fmtDuration(progress.elapsedSec)} elapsed
            {progress.remainingSec != null && ` · about ${fmtDuration(progress.remainingSec)} left`}
          </span>
          <span>{size}</span>
        </div>
        <div className="vx-card__foot">
          <span className="vx-card__hint">Keep this window open — the video records in real time.</span>
          <button className="mln-btn sx-act" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/** Enough bits for crisp UI text at the export size (screen content is sharp-edged), without huge files. */
function bitrateFor(w: number, h: number): number {
  return Math.round(Math.min(24_000_000, Math.max(6_000_000, w * h * 30 * 0.1)));
}

/** Premium bottom timeline: filmstrip track, draggable trim handles, a live playhead, play/pause and a
 * centisecond timecode. Scrubbing stays inside the trimmed range. */
function Timeline({
  duration,
  cur,
  trim,
  playing,
  filmstrip,
  disabled,
  onTogglePlay,
  onSeek,
  onTrim,
}: {
  duration: number;
  cur: number;
  trim: [number, number];
  playing: boolean;
  filmstrip: string | null;
  disabled?: boolean;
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
    <div className="vid-timeline" aria-disabled={disabled || undefined}>
      <button
        className="vid-play"
        onClick={onTogglePlay}
        title={playing ? "Pause (Space)" : "Play (Space)"}
        disabled={disabled}
      >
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
const CAM_SHAPES: { value: CamShape; label: string }[] = [
  { value: "circle", label: "Circle" },
  { value: "rounded", label: "Rounded" },
  { value: "off", label: "Hidden" },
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

/** Whether a loaded media element has an audio track. Chromium doesn't expose `audioTracks` by default, but a
 *  capture stream carries one track per media track once metadata is in. */
export function mediaHasAudio(el: HTMLMediaElement): boolean {
  const e = el as HTMLMediaElement & {
    audioTracks?: { length: number };
    captureStream?: () => MediaStream;
    mozHasAudio?: boolean;
  };
  if (e.audioTracks) return e.audioTracks.length > 0;
  if (typeof e.mozHasAudio === "boolean") return e.mozHasAudio;
  try {
    const st = e.captureStream?.();
    if (st) {
      const n = st.getAudioTracks().length;
      st.getTracks().forEach((t) => t.stop());
      return n > 0;
    }
  } catch {
    /* not capturable */
  }
  return false;
}
/** m:ss.cs timecode (centiseconds) for the timeline. */
function fmtMs(t: number): string {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const cs = Math.floor((t * 100) % 100);
  return `${m}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

const VIDEO_CSS = `
/* Timeline */
.vid-timeline{display:flex;align-items:center;gap:12px;padding:10px 14px;background:var(--bg-panel);border-top:1px solid var(--border-subtle)}
.vid-timeline[aria-disabled]{opacity:.5;pointer-events:none}
.vid-play{flex:none;width:34px;height:34px;display:grid;place-items:center;border:0;border-radius:10px;background:var(--accent-grad);color:var(--on-accent);cursor:pointer;box-shadow:var(--shadow-sm);transition:filter var(--dur) var(--ease),transform var(--dur) var(--ease)}
.vid-play:hover{filter:brightness(1.08)}
.vid-play:active{transform:scale(.95)}
.vid-play:focus-visible{outline:none;box-shadow:var(--ring)}
.vid-tc{flex:none;font:600 12px/1 var(--font-mono);color:var(--text);min-width:120px;font-variant-numeric:tabular-nums}
.vid-tc-dim{color:var(--text-faint)}
.vid-track{position:relative;flex:1;height:52px;border-radius:10px;overflow:hidden;cursor:pointer;background:var(--bg-sunken);border:1px solid var(--border)}
.vid-strip{position:absolute;inset:0;background-size:cover;background-position:center;background-repeat:no-repeat}
.vid-dim{position:absolute;top:0;bottom:0;background:color-mix(in srgb,var(--bg-sunken) 72%,transparent);pointer-events:none}
.vid-sel{position:absolute;top:0;bottom:0;pointer-events:none;border:2px solid var(--accent);border-radius:9px}
.vid-handle{position:absolute;top:0;bottom:0;width:14px;margin-left:-7px;display:grid;place-items:center;cursor:ew-resize;z-index:3}
.vid-handle span{display:block;width:6px;height:56%;border-radius:3px;background:var(--accent);box-shadow:var(--shadow-sm)}
.vid-handle:hover span{filter:brightness(1.15)}
.vid-playhead{position:absolute;top:-2px;bottom:-2px;width:2px;margin-left:-1px;background:var(--text);pointer-events:none;box-shadow:0 0 0 1px color-mix(in srgb,var(--bg) 60%,transparent);z-index:4}
.vid-playhead::before{content:"";position:absolute;top:-1px;left:-4px;width:10px;height:6px;border-radius:2px;background:var(--text)}

/* Camera corner picker */
.vx-corners{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
.vx-corner{position:relative;height:28px;border-radius:8px;border:1px solid var(--border-subtle);background:var(--bg-raised);cursor:pointer;transition:background var(--dur) var(--ease),border-color var(--dur) var(--ease)}
.vx-corner:hover{background:var(--bg-hover)}
.vx-corner:focus-visible{outline:none;box-shadow:var(--ring)}
.vx-corner.is-on{border-color:var(--accent);background:var(--accent-soft)}
.vx-corner span{position:absolute;width:8px;height:8px;border-radius:50%;background:var(--text-faint)}
.vx-corner.is-on span{background:var(--accent)}
.vx-corner--tl span{top:5px;left:6px}.vx-corner--tr span{top:5px;right:6px}
.vx-corner--bl span{bottom:5px;left:6px}.vx-corner--br span{bottom:5px;right:6px}
/* The toast sits above the timeline. */
.sx-root .sx-toast{bottom:92px}
.vx-trimnote{font-size:12px;color:var(--text-muted);font-variant-numeric:tabular-nums}

/* Export progress */
.vx-scrim{position:absolute;inset:0;z-index:20;display:grid;place-items:center;background:color-mix(in srgb,var(--bg-sunken) 55%,transparent);backdrop-filter:blur(6px);animation:sx-fade .16s var(--ease)}
@keyframes sx-fade{from{opacity:0}}
.vx-card{width:min(380px,calc(100% - 48px));padding:18px 18px 14px;border-radius:16px;background:var(--bg-raised);box-shadow:0 0 0 .5px var(--border-strong),var(--shadow-lg)}
.vx-card__head{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:12px}
.vx-card__title{font:600 14px/1.2 var(--font-ui);color:var(--text)}
.vx-card__pct{font:600 20px/1 var(--font-ui);color:var(--text);font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.vx-bar{height:6px;border-radius:999px;background:var(--bg-sunken);overflow:hidden}
.vx-bar span{display:block;height:100%;border-radius:inherit;background:var(--accent);transition:width .12s linear}
.vx-card__meta{display:flex;justify-content:space-between;margin-top:9px;font-size:12px;color:var(--text-muted);font-variant-numeric:tabular-nums}
.vx-card__foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:14px;padding-top:12px;border-top:1px solid var(--border-subtle)}
.vx-card__hint{font-size:11.5px;color:var(--text-faint)}
`;
