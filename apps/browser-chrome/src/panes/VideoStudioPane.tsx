/**
 * Video Studio — the screen-recording counterpart of the Screenshot Studio (melon://videostudio?clip=<id>&fps=<30|60>
 * [&cam=<id>&camOffset=<s>][&radius=<px>][&alpha=stacked&tint=<RRGGBBAA>]). It reuses the SAME composition
 * (editorCompose: background preset, rounded card + layered shadow, title/subtitle, watermark, aspect/social presets)
 * and inspector, around a VIDEO, plus a TRIM timeline and the webcam bubble. The webcam clip can carry the
 * microphone: that voice-over plays in the preview and is mixed into the export (on the camera's clock, so it stays
 * aligned with the camera offset and the trim), even when the bubble is hidden.
 *
 * Preview and export are the same VideoFlow scene (videoScene → vfLayers): the preview plays it live in the stage
 * (renderer-dom), the export renders it offline, frame-exact, to MP4 (renderer-browser: WebCodecs + MediaBunny) —
 * much faster than real time, with a progress card and Cancel. A glass window recording (alpha=stacked) is
 * composited with real transparency, over the background blurred beneath it and the window's tint. When nothing
 * would change the video (no framing, whole clip, no camera or voice, no annotations), Save writes the original
 * file as is.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IDockviewPanelProps } from "dockview";
import { Icon, Segmented, Slider } from "@melon/ui";
import { paneParams } from "./util.js";
import { keys } from "./keyHints.js";
import { downloadBlob, fileStamp } from "./save.js";
import { Timeline, TIMELINE_CSS, fmtShort } from "./VideoTimeline.js";
import { HideSection, useHideMode } from "./HideSection.js";
import { FindSensitive } from "./FindSensitive.js";
import { CaptionsSection, type CaptionSource } from "./CaptionsSection.js";
import { captionAt, mapCaptions, toSrt, type Caption } from "./captions.js";
import { captionBox, DEFAULT_LOOK, parseCaptionLook, type CaptionLook } from "./captionStyles.js";
import type { HideBox } from "./videoScene.js";
import { KIND_LABEL } from "./sensitive.js";
import { HIDE_MODES } from "./hideRegions.js";
import {
  hasEdits,
  indexAt,
  initialSegs,
  kept,
  keptDuration,
  outTimeAll,
  setCut,
  setSpeed,
  splitAt,
  srcTimeAll,
  totalDurationAll,
  trimBounds,
  starts,
  trimEnd,
  trimStart,
  type Seg,
} from "./videoSegments.js";
import {
  computeGeo,
  hasGlassBackdrop,
  paintAnnotations,
  paintGlass,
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
import { aspectById, createEtaTracker, exportSize, fmtDuration, fmtLeft, pickMime, type ExportProgress } from "./studioStyle.js";
import {
  FrameSection,
  PresetSection,
  ensureStyleFonts,
  Row,
  Section,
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
import { isTyping } from "./ScreenshotPane.js";
import {
  buildScene,
  cameraBubble,
  canInstantSave,
  clampCameraAt,
  snapCameraAt,
  parseFps,
  parseTint,
  sceneFrames,
  SQUIRCLE_RADIUS,
  type CamStyle,
  type Rect,
} from "./videoScene.js";
import { squircleSvg } from "./squircle.js";
import type { ClipInfo, ScenePreview } from "./vfRender.js";

// VideoFlow (renderers, MediaBunny, our layers) is big: load it with the studio, not with every tool page.
type VF = typeof import("./vfRender.js");
let vfModule: Promise<VF> | null = null;
const loadVf = (): Promise<VF> => (vfModule ??= import("./vfRender.js"));
let VF_: VF | null = null; // set once loaded (everything that needs it runs after the clip loaded through it)
const vf = (): VF => VF_!;

type Tool = "none" | "pen" | "highlight" | "arrow" | "rect" | "hide";
const TOOLS: ToolDef<Tool>[] = [
  { id: "pen", icon: "pen", label: "Pen", key: "P" },
  { id: "highlight", icon: "highlight", label: "Highlighter", key: "H" },
  { id: "arrow", icon: "arrow", label: "Arrow", key: "A" },
  { id: "rect", icon: "rect", label: "Rectangle", key: "R" },
  { id: "hide", icon: "hide", label: "Hide", key: "B" },
];
// Encoders choke on huge frames: cap the long side (a Retina window recording + padding can exceed 4K).
const VIDEO_MAX_LONG = 3840;
// The live preview renders at most this long side (the stage is smaller than that anyway); export is full size.
const PREVIEW_MAX_LONG = 1920;

/** The scene's static canvases for one render size: plate, glass, annotations + watermark. */
interface StaticParts {
  bg: HTMLCanvasElement | null;
  glass: HTMLCanvasElement | null;
  overlay: HTMLCanvasElement | null;
}

function partCanvas(w: number, h: number, k: number, draw: (ctx: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.scale(k, k);
  draw(ctx);
  return c;
}

/** Paint the static layers at `size` (project pixels). `always` keeps empty ones (the preview's layer set stays
 *  stable, so edits patch it in place instead of reloading). */
function paintStatic(
  size: { w: number; h: number },
  g: Geo,
  o: FrameOpts,
  mw: number,
  mh: number,
  annotations: Annotation[],
  always: boolean,
): StaticParts {
  const k = size.w / g.w;
  const hasMark = g.framed && o.style.watermark.trim() !== "";
  return {
    bg: always || g.framed ? partCanvas(size.w, size.h, k, (c) => paintPlate(c, g, o, mw, mh, k)) : null,
    glass:
      o.glass && (always || hasGlassBackdrop(g, o) || o.glass.tint)
        ? partCanvas(size.w, size.h, k, (c) => paintGlass(c, g, o, mw, mh, k))
        : null,
    overlay:
      always || annotations.length || hasMark
        ? partCanvas(size.w, size.h, k, (c) => {
            paintAnnotations(c, { geo: g, mediaW: mw, mediaH: mh, crop: null, annotations, draft: null });
            paintWatermark(c, g, o, k);
          })
        : null,
  };
}

function previewSize(out: { w: number; h: number }): { w: number; h: number } {
  const s = Math.min(1, PREVIEW_MAX_LONG / Math.max(out.w, out.h));
  return { w: Math.max(2, Math.round(out.w * s)), h: Math.max(2, Math.round(out.h * s)) };
}

function extFor(type: string): string {
  if (/quicktime/i.test(type)) return "mov";
  if (/webm/i.test(type)) return "webm";
  return "mp4";
}

/** Frames sampled for the timeline's thumbnails: the strip repeats the nearest one, so more of them means less repeating. */
const FILM_N = 48;

export function VideoStudioPane(props: IDockviewPanelProps): ReactNode {
  const { resourceId } = paneParams(props);
  const q = new URLSearchParams(window.location.search);
  const clipId = q.get("clip") ?? resourceId;
  // The webcam, recorded beside the screen (its own clip), and how many seconds after the screen it started.
  const camId = q.get("cam");
  const camOffset = Number(q.get("camOffset") ?? "0") || 0;
  // A recorded window's corner radius, in the video's pixels: its corners are drawn round, as on screen.
  const mediaRadius = Math.max(0, Number(q.get("radius") ?? "0") || 0);
  // The recording's frame rate: the project's (export) rate.
  const fps = parseFps(q.get("fps"));
  // A glass window recording: stacked alpha (top half colour, bottom half alpha) + the window's tint.
  const stacked = q.get("alpha") === "stacked";
  const tint = stacked ? parseTint(q.get("tint")) : null;
  const pxPerPt = Number(q.get("scale") ?? "") || window.devicePixelRatio || 2;
  const clipUrl = clipId ? `/clip/${clipId}` : null;
  const camUrl = camId ? `/clip/${camId}` : null;
  // Where the camera bubble was while recording ("x,y,size": its centre as shares of the recording, its size as a share
  // of the shorter side), and the camera without its background (made after the recording; there once it's ready).
  // A microphone with no camera: the "camera" clip is only the voice (a picture-less placeholder), never shown.
  const voiceOnly = q.get("camAt") === "voice";
  const camAt0 = parseCamAt(q.get("camAt"));
  const camCutoutId = q.get("camCutout");
  const cutoutUrl = camId && camCutoutId ? `/clip/${camCutoutId}` : null;

  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null); // the annotation being drawn, over the player
  const wrapRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<ScenePreview | null>(null);

  const [clip, setClip] = useState<ClipInfo | null>(null);
  const [cam, setCam] = useState<ClipInfo | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadTick, setLoadTick] = useState(0);
  const [firstFrame, setFirstFrame] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [cur, setCur] = useState(0);
  // The edit: the recording cut into pieces, each kept or cut, each at its own speed (videoSegments.ts).
  const [segs, setSegs] = useState<Seg[]>([]);
  const segsRef = useRef<Seg[]>(segs);
  segsRef.current = segs;
  /** A time inside the piece picked on the timeline. */
  const [selT, setSelT] = useState<number | null>(null);
  const trim = useMemo(() => trimBounds(segs), [segs]);
  const keptLen = keptDuration(segs);
  const edited = hasEdits(segs);
  /** The playhead in source seconds, readable inside callbacks. */
  const curRef = useRef(0);
  const ready = clip != null;
  const duration = clip?.duration ?? 0;

  const [style, update] = useStudioStyle();
  const [title, setTitle] = useState("");
  const [caption, setCaption] = useState("");
  const [fontTick, setFontTick] = useState(0);
  useFontsReady(useCallback(() => setFontTick((t) => t + 1), []));
  const [toast, flash] = useToast();
  const flashRef = useRef(flash);
  flashRef.current = flash;
  const [filmstrip, setFilmstrip] = useState<string | null>(null);
  const filmAspect = clip && clip.h ? clip.w / clip.h : 16 / 9;
  // The camera bubble over the recording: its style, size (share of the video's shorter side) and where it is (its
  // centre as shares of the recording; dragged on the video). It starts where it was while recording.
  const [camStyle, setCamStyle] = useState<CamStyle>(voiceOnly ? "off" : "circle-ring");
  const [camSize, setCamSize] = useState(() => Math.round(Math.min(50, Math.max(10, (camAt0?.size ?? 0.24) * 100))));
  const [camAt, setCamAt] = useState(() => (camAt0 ? { x: camAt0.x, y: camAt0.y } : { x: 0.12, y: 0.8 }));
  // The camera without its background: "wait" while it's being made, then ready (or "none" if it never came).
  const [cutout, setCutout] = useState<ClipInfo | "wait" | "none">(cutoutUrl ? "wait" : "none");
  // The camera clip may carry the microphone (AAC). It's the voice-over: it plays and exports even with the bubble
  // hidden, unless the user mutes it.
  const camHasAudio = !!cam?.hasAudio;
  const [voiceOn, setVoiceOn] = useState(true);
  const withVoice = camHasAudio && voiceOn;
  // The recording's own audio is the system's sound (Record ▸ System audio): on by default, muted or turned down here.
  const sysHasAudio = !!clip?.hasAudio;
  const [sysOn, setSysOn] = useState(true);
  const [sysLevel, setSysLevel] = useState(100);
  const withSystem = sysHasAudio && sysOn && sysLevel > 0;
  // With the voice-over too the two are summed: the system sound sits lower so the mix doesn't clip.
  const sysGain = (sysLevel / 100) * (withVoice ? 0.7 : 1);

  // Export: null when idle, else live progress. `cancelRef` stops the running export and discards it.
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const exporting = progress != null;
  // Lock the inspector while exporting (inert: no focus, no clicks) — edits mid-export would change the output.
  const inspRef = useRef<HTMLElement>(null);
  useEffect(() => {
    inspRef.current?.toggleAttribute("inert", exporting);
  }, [exporting]);

  // Annotations (a static overlay over every frame — the screenshot tools brought into video).
  const [tool, setTool] = useState<Tool>("none");
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  // Hidden areas of the recording (blur / pixelate / solid), each over a span of the recording's time.
  const [hides, setHides] = useState<HideBox[]>([]);
  const [hideSel, setHideSel] = useState<string | null>(null);
  // Captions (in the recording's own time) and how they look (remembered between recordings).
  const [caps, setCaps] = useState<Caption[]>([]);
  const [capUi, setCapUi] = useState<{ box: { x: number; y: number; w: number; h: number }; v: boolean; h: boolean } | null>(null);
  const [capLook, setCapLookState] = useState<CaptionLook>(() => {
    try {
      return parseCaptionLook(localStorage.getItem("melon.studio.captionLook"));
    } catch {
      return DEFAULT_LOOK;
    }
  });
  const setCapLook = (l: CaptionLook) => {
    setCapLookState(l);
    try {
      localStorage.setItem("melon.studio.captionLook", JSON.stringify(l));
    } catch {
      /* this session only */
    }
  };
  const [hideMode, setHideMode] = useHideMode();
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

  // Load (fetch once into VideoFlow's media cache) and probe the recording and the camera clip.
  useEffect(() => {
    if (!clipUrl) return;
    let alive = true;
    setClip(null);
    setFirstFrame(false);
    setLoadError(false);
    loadVf()
      .then((m) => {
        VF_ = m;
        return m.probeClip(clipUrl, stacked);
      })
      .then(
        (c) => {
          if (!alive) return vf().releaseClip(clipUrl);
          setClip(c);
          setSegs(initialSegs(c.duration));
          setSelT(null);
        },
        () => alive && setLoadError(true),
      );
    return () => {
      alive = false;
      void loadVf().then((m) => m.releaseClip(clipUrl));
    };
  }, [clipUrl, stacked, loadTick]);
  useEffect(() => {
    if (!camUrl) return;
    let alive = true;
    // One more try before giving up (a Core still finishing the file, a slow first read), and then say so: a camera that was
    // recorded but silently isn't in the editor looks like it was never recorded.
    const probe = (left: number): void => {
      void loadVf()
        .then((m) => {
          VF_ = m;
          return m.probeClip(camUrl, false);
        })
        .then(
          (c) => (alive ? setCam(c) : vf().releaseClip(camUrl)),
          (e) => {
            if (!alive) return;
            console.warn("[Melon] the camera recording couldn't be loaded", camUrl, e);
            if (left > 0) window.setTimeout(() => alive && probe(left - 1), 1500);
            else flashRef.current("The camera recording couldn't be loaded", "error"); // the editor opens without it
          },
        );
    };
    probe(1);
    return () => {
      alive = false;
      setCam(null);
      void loadVf().then((m) => m.releaseClip(camUrl));
    };
  }, [camUrl]);
  // The cutout is made after the recording stops: ask for it until it's there (or give up after a while).
  useEffect(() => {
    if (!cutoutUrl) return;
    let alive = true;
    let loaded = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // It takes about as long as the recording; an empty file (nothing to send: 416) says it couldn't be made.
    const giveUpAt = Date.now() + 2 * 60 * 60_000;
    const poll = async () => {
      if (!alive) return;
      try {
        const r = await fetch(cutoutUrl, { headers: { range: "bytes=0-0" }, cache: "no-store" });
        if (r.ok) {
          const m = await loadVf();
          VF_ = m;
          let info: ClipInfo;
          try {
            info = await m.probeClip(cutoutUrl, true);
          } catch {
            return alive && setCutout("none"); // there, but not a video we can play
          }
          if (!alive) return m.releaseClip(cutoutUrl);
          loaded = true;
          setCutout(info);
          return;
        }
        if (r.status === 416) return alive && setCutout("none");
      } catch {
        /* try again */
      }
      if (Date.now() > giveUpAt) return alive && setCutout("none");
      timer = setTimeout(() => void poll(), 1500);
    };
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      if (loaded) void loadVf().then((m) => m.releaseClip(cutoutUrl));
    };
  }, [cutoutUrl]);

  const sw = clip?.w || 1280;
  const sh = clip?.h || 720;

  // Filmstrip (sampled thumbnails) for the timeline, from a separate <video> on the already-fetched bytes. A stacked
  // file shows its colour half over its glass (the tint on a neutral tone), through its alpha half.
  useEffect(() => {
    if (!clip || clip.duration <= 0) return;
    let canceled = false;
    const fv = document.createElement("video");
    fv.src = clip.objectUrl;
    fv.muted = true;
    fv.playsInline = true;
    const N = FILM_N,
      thumbH = 56;
    const thumbW = Math.max(40, Math.round(thumbH * (clip.w / clip.h)));
    const strip = document.createElement("canvas");
    strip.width = thumbW * N;
    strip.height = thumbH;
    const sctx = strip.getContext("2d")!;
    // Stacked: colour + glass·(1 − alpha), built with composite ops (no pixel loops).
    const matte = stacked ? document.createElement("canvas") : null;
    if (matte) {
      matte.width = thumbW;
      matte.height = thumbH;
    }
    const glassTone = stacked ? glassThumbTone(tint) : "";
    let i = 0;
    const next = () => {
      if (canceled) return;
      if (i >= N) {
        setFilmstrip(strip.toDataURL("image/jpeg", 0.6));
        return;
      }
      fv.currentTime = Math.min(Math.max(0, clip.duration - 0.05), ((i + 0.5) / N) * clip.duration);
    };
    fv.onseeked = () => {
      if (canceled) return;
      try {
        const vw = fv.videoWidth,
          vh = stacked ? fv.videoHeight / 2 : fv.videoHeight;
        sctx.drawImage(fv, 0, 0, vw, vh, i * thumbW, 0, thumbW, thumbH);
        const mctx = matte?.getContext("2d");
        if (mctx && matte) {
          mctx.globalCompositeOperation = "copy";
          mctx.drawImage(fv, 0, vh, vw, vh, 0, 0, thumbW, thumbH); // alpha as grey
          mctx.globalCompositeOperation = "difference";
          mctx.fillStyle = "#fff";
          mctx.fillRect(0, 0, thumbW, thumbH); // 1 − alpha
          mctx.globalCompositeOperation = "multiply";
          mctx.fillStyle = glassTone;
          mctx.fillRect(0, 0, thumbW, thumbH); // glass · (1 − alpha)
          sctx.globalCompositeOperation = "lighter";
          sctx.drawImage(matte, i * thumbW, 0);
          sctx.globalCompositeOperation = "source-over";
        }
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
  }, [clip, stacked, tint]);

  const aspect = aspectById(style.aspect);
  const frameOpts: FrameOpts = useMemo(
    () => ({
      style,
      title,
      caption,
      ratio: aspect.ratio,
      mediaRadius,
      glass: stacked ? { pxPerPt, tint } : null,
    }),
    // fontTick: re-wrap text once web fonts have loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [style, title, caption, aspect, mediaRadius, stacked, pxPerPt, tint, fontTick],
  );
  const geo = useMemo(() => computeGeo(sw, sh, frameOpts), [sw, sh, frameOpts]);
  const out = exportSize(geo.w, geo.h, aspect, { maxLong: VIDEO_MAX_LONG, even: true });
  const pv = previewSize(out);

  /** The scene at a render size: the recording placed + rounded as the card, the camera, the static canvases. */
  const sceneFor = useCallback(
    (
      size: { w: number; h: number },
      g: Geo,
      parts: { bg: string | null; glass: string | null; overlay: string | null },
      range: [number, number],
      background: string,
      segments?: Seg[],
    ) => {
      const k = size.w / g.w;
      return buildScene({
        width: size.w,
        height: size.h,
        fps,
        background,
        range,
        segments,
        hides,
        captions: caps.length ? { items: caps, look: capLook } : null,
        rec: { url: clipUrl!, duration, alpha: stacked, sound: withSystem, level: sysGain },
        rect: { x: g.imgX * k, y: g.imgY * k, w: sw * k, h: sh * k },
        radius: g.clip ? g.radius * k : 0,
        camera:
          cam && camUrl
            ? {
                url: camUrl,
                offset: camOffset,
                duration: cam.duration,
                style: camStyle,
                cutoutUrl: typeof cutout === "object" ? cutoutUrl : null,
                size: camSize / 100,
                at: camAt,
                voice: withVoice,
              }
            : null,
        canvases: parts,
      });
    },
    [fps, clipUrl, duration, stacked, hides, caps, capLook, sw, sh, cam, camUrl, camOffset, camStyle, cutout, cutoutUrl, camSize, camAt, withVoice, withSystem, sysGain],
  );

  // ── Live preview ──────────────────────────────────────────────────────────────────────────────────────
  // Fit the frame to the stage.
  const [view, setView] = useState({ scale: 1, w: 0, h: 0 });
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || !ready) return;
    const fit = () => {
      const m = el.clientWidth < 700 ? 24 : 40;
      const scale = Math.min((el.clientWidth - m * 2) / geo.w, (el.clientHeight - m * 2) / geo.h, 1);
      setView({ scale, w: geo.w * scale, h: geo.h * scale });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ready, geo]);

  // The player, once per recording.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !ready) return;
    const p = new (vf().ScenePreview)(host);
    previewRef.current = p;
    return () => {
      previewRef.current = null;
      p.destroy();
      setPlaying(false);
      for (const k of ["p:bg", "p:glass", "p:overlay"]) vf().deleteSceneCanvas(k);
    };
  }, [ready, loadTick]);

  // The static canvases (repainted only when what they show changes), then the scene: patched in place, or
  // reloaded when the project's size changed. Serialised, and coalesced to the latest state.
  const statics = useMemo(
    () => (ready ? paintStatic(pv, geo, frameOpts, sw, sh, annotations, true) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, pv.w, pv.h, geo, frameOpts, sw, sh, annotations],
  );
  const showChain = useRef<Promise<void>>(Promise.resolve());
  const showSeq = useRef(0);
  const [shownAnnotations, setShownAnnotations] = useState<Annotation[]>([]);
  useEffect(() => {
    const p = previewRef.current;
    if (!p || !statics) return;
    const seq = ++showSeq.current;
    const anns = annotations;
    const json = sceneFor(
      pv,
      geo,
      { bg: "p:bg", glass: statics.glass ? "p:glass" : null, overlay: "p:overlay" },
      [0, duration],
      "transparent",
      segs.length ? segs : undefined,
    );
    showChain.current = showChain.current.then(async () => {
      if (seq !== showSeq.current || previewRef.current !== p) return; // superseded
      const m = vf();
      m.setSceneCanvas("p:bg", statics.bg!);
      if (statics.glass) m.setSceneCanvas("p:glass", statics.glass);
      m.setSceneCanvas("p:overlay", statics.overlay!);
      try {
        await p.show(json);
        if (segsRef.current.length) await p.dom.seek(frameAtSrc(curRef.current));
        setFirstFrame(true);
        setShownAnnotations(anns);
      } catch {
        setLoadError(true);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statics, sceneFor, pv.w, pv.h, duration, loadTick, segs]);

  // The preview plays every piece back to back at its own speed (a cut piece too, so it can still be looked at); frames
  // and source seconds convert through the pieces. Playback skips the cut ones and loops over the kept stretch.
  const frameAtSrc = (t: number) => {
    const list = segsRef.current;
    const total = totalDurationAll(list) || duration;
    return Math.max(0, Math.min(sceneFrames(total, fps) - 1, Math.round(outTimeAll(list, t) * fps)));
  };
  /** Where playback should resume from `t`: itself, or the next kept piece when `t` is cut or past the end. */
  const playableFrom = (t: number): number => {
    const list = segsRef.current;
    const [a, b] = trimBounds(list);
    if (t < a || t >= b - 1 / fps) return a;
    const i = indexAt(list, t);
    if (list[i]?.cut) return list.slice(i + 1).find((x) => !x.cut)?.a ?? a;
    return t;
  };
  const setPlayhead = (t: number) => {
    curRef.current = t;
    setCur(t);
  };
  useEffect(() => {
    const p = previewRef.current;
    if (!p) return;
    let lastUi = 0;
    p.dom.onFrame = (f) => {
      const now = performance.now();
      const t = srcTimeAll(segsRef.current, f / fps);
      if (p.dom.playing) {
        const next = playableFrom(t);
        if (Math.abs(next - t) > 1e-6) {
          // Jump over a cut piece (or back to the start) without the player or its button ever looking stopped: seek()
          // stops and restarts playback, and the play() that was running reports "not playing" in between.
          if (!skipping.current) {
            skipping.current = true;
            // What seek() does while playing (stop, draw the frame, play again), but after this frame's own drawing has
            // finished (stopping in the middle of it let playback restart from the old frame and jump again at once),
            // and without waiting for the play() that only returns when playback ends.
            const gen = skipGen.current;
            window.setTimeout(() => {
              if (gen !== skipGen.current) return; // stopped meanwhile
              p.dom.stop();
              void p.dom
                .renderFrame(frameAtSrc(next), true)
                .then(() => {
                  if (gen !== skipGen.current) return;
                  void p.dom.play();
                  skipping.current = false;
                  setPlaying(true);
                })
                .catch(() => {
                  skipping.current = false;
                  setPlaying(false);
                });
            }, 0);
          }
          return;
        }
        if (now - lastUi < 66) return;
      }
      lastUi = now;
      setPlayhead(t);
    };
    return () => {
      p.dom.onFrame = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, fps, firstFrame, duration]);

  const skipping = useRef(false);
  const skipGen = useRef(0);
  const stopPlayback = () => {
    skipGen.current++;
    skipping.current = false;
    const p = previewRef.current;
    if (p?.dom.playing) {
      p.dom.stop();
      void p.dom.renderFrame(Math.max(0, p.dom.currentFrame), true);
    }
    setPlaying(false);
  };
  const togglePlay = () => {
    const p = previewRef.current;
    if (!p || exporting || !firstFrame) return;
    if (p.dom.playing) {
      stopPlayback();
      return;
    }
    const t = curRef.current;
    const start = async () => {
      const from = playableFrom(t);
      if (from !== t) await p.dom.seek(frameAtSrc(from));
      setPlaying(true);
      await p.dom.play();
      // A jump over a cut piece restarts playback inside; its own handler sets the state when it has.
      if (!skipping.current) setPlaying(p.dom.playing);
    };
    void start();
  };
  const seek = (t: number) => {
    const p = previewRef.current;
    if (!p) return;
    if (p.dom.playing) stopPlayback();
    setPlayhead(t);
    void p.dom.seek(frameAtSrc(t));
  };

  // Editing the pieces. Playback stops first (the preview scene is rebuilt from the pieces).
  const edit = (next: Seg[], pick?: number | null) => {
    if (next === segsRef.current) return;
    stopPlayback();
    segsRef.current = next;
    setSegs(next);
    if (pick !== undefined) setSelT(pick);
  };
  const splitHere = () => {
    const t = curRef.current;
    const next = splitAt(segsRef.current, t);
    edit(next, next === segsRef.current ? undefined : t + 0.02);
  };
  const cutPiece = (i: number, cut: boolean) => edit(setCut(segsRef.current, i, cut));
  const speedPiece = (i: number, speed: number) => edit(setSpeed(segsRef.current, i, speed));
  const trimStartTo = (t: number) => {
    edit(trimStart(segsRef.current, t));
    const [a] = trimBounds(segsRef.current);
    if (curRef.current < a) seek(a);
  };
  const trimEndTo = (t: number) => {
    edit(trimEnd(segsRef.current, t));
    const [, b] = trimBounds(segsRef.current);
    if (curRef.current > b) seek(b);
  };
  // A voice toggle mid-playback: restart so the new mix plays.
  useEffect(() => {
    const p = previewRef.current;
    if (p?.dom.playing) void p.dom.seek(Math.max(0, p.dom.currentFrame));
  }, [withVoice, withSystem, sysGain]);

  // The annotation being drawn (and, until the overlay layer has it, the one just committed) over the player.
  const pendingAnn = annotations.length > shownAnnotations.length ? annotations[annotations.length - 1]! : null;
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.max(1, Math.round(view.w * dpr));
    cv.height = Math.max(1, Math.round(view.h * dpr));
    const ctx = cv.getContext("2d")!;
    ctx.clearRect(0, 0, cv.width, cv.height);
    const sel = hides.find((h) => h.id === hideSel);
    const selOutline: Annotation | null =
      sel && tool === "hide"
        ? { kind: "hide", mode: sel.mode, a: { x: sel.x * sw, y: sel.y * sh }, b: { x: (sel.x + sel.w) * sw, y: (sel.y + sel.h) * sh } }
        : null;
    const shown = [pendingAnn, draft, selOutline].filter((a): a is Annotation => a != null);
    if (!shown.length && !capUi) return;
    ctx.scale(view.scale * dpr, view.scale * dpr);
    if (capUi) {
      // While a caption is dragged: its box, and a line through the middle where it has been pulled onto it.
      const k = 1 / view.scale;
      ctx.save();
      ctx.lineWidth = 1.5 * k;
      ctx.strokeStyle = "rgba(255,255,255,.85)";
      ctx.setLineDash([5 * k, 4 * k]);
      ctx.strokeRect(capUi.box.x, capUi.box.y, capUi.box.w, capUi.box.h);
      ctx.setLineDash([]);
      ctx.strokeStyle = "#FF4FA3";
      ctx.lineWidth = 1.5 * k;
      if (capUi.v) {
        ctx.beginPath();
        ctx.moveTo(geo.w / 2, 0);
        ctx.lineTo(geo.w / 2, geo.h);
        ctx.stroke();
      }
      if (capUi.h) {
        ctx.beginPath();
        ctx.moveTo(0, geo.h / 2);
        ctx.lineTo(geo.w, geo.h / 2);
        ctx.stroke();
      }
      ctx.restore();
    }
    if (shown.length) paintAnnotations(ctx, { geo, mediaW: sw, mediaH: sh, crop: null, annotations: shown, draft: null });
  }, [draft, pendingAnn, view, geo, sw, sh, hides, hideSel, tool, capUi]);

  // Annotation drawing (coords in VIDEO-pixel space, offset by the video's placement in the frame).
  const toImg = (e: React.PointerEvent): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / view.scale - geo.imgX, y: (e.clientY - r.top) / view.scale - geo.imgY };
  };
  // The camera bubble is dragged straight on the video (before any annotation tool gets the click). Frame units: the
  // recording's box in the frame and the whole frame it may move within.
  const camBox: Rect = { x: geo.imgX, y: geo.imgY, w: sw, h: sh };
  const camBounds: Rect = { x: 0, y: 0, w: geo.w, h: geo.h };
  const camDrag = useRef<{ start: Pt; at: { x: number; y: number } } | null>(null);
  // Captions are dragged on the video too: the box of the caption in view (or the nearest one), with a pull onto the middle.
  const capDrag = useRef<{ start: Pt; x: number; y: number } | null>(null);
  const capBox = (look: CaptionLook = capLook) => {
    if (!caps.length) return null;
    const t = curRef.current;
    const cap = captionAt(caps, t) ?? caps.reduce((best, c) => (Math.abs(c.t0 - t) < Math.abs(best.t0 - t) ? c : best), caps[0]!);
    return captionBox(geo.w, geo.h, cap, look);
  };
  const onCaption = (p: Pt): boolean => {
    if (tool !== "none" || !firstFrame) return false;
    const b = capBox();
    const pad = 10 / view.scale;
    return !!b && p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad;
  };
  const [camCursor, setCamCursor] = useState<"grab" | "grabbing" | null>(null);
  const toFrame = (e: React.PointerEvent): Pt => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / view.scale, y: (e.clientY - r.top) / view.scale };
  };
  const onCamera = (p: Pt): boolean => {
    if (!cam || camStyle === "off" || !firstFrame) return false;
    const b = cameraBubble(camBox, camStyle, camSize / 100, camAt, camBounds);
    return p.x >= b.x && p.x <= b.x + b.d && p.y >= b.y && p.y <= b.y + b.d;
  };
  const onDown = (e: React.PointerEvent) => {
    if (exporting || e.button !== 0) return;
    const f = toFrame(e);
    if (onCamera(f)) {
      (e.target as Element).setPointerCapture?.(e.pointerId);
      camDrag.current = { start: f, at: clampCameraAt(camBox, camSize / 100, camAt, camBounds) };
      setCamCursor("grabbing");
      return;
    }
    if (onCaption(f)) {
      (e.target as Element).setPointerCapture?.(e.pointerId);
      const b = capBox()!;
      capDrag.current = { start: f, x: (b.x + b.w / 2) / geo.w, y: (b.y + b.h / 2) / geo.h };
      setCamCursor("grabbing");
      setCapUi({ box: b, v: false, h: false });
      return;
    }
    if (tool === "none") return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const p = toImg(e);
    const w = style.annWidth * rscaleFor(sw); // stroke widths in video pixels, scaled to the recording resolution
    const color = style.annColor;
    if (tool === "pen") setDraft({ kind: "pen", color, width: w, points: [p] });
    else if (tool === "highlight") setDraft({ kind: "highlight", color, width: w * 2.4, points: [p] });
    else if (tool === "arrow") setDraft({ kind: "arrow", color, width: w, a: p, b: p });
    else if (tool === "rect") setDraft({ kind: "rect", color, width: w, a: p, b: p });
    else if (tool === "hide") setDraft({ kind: "hide", mode: hideMode, a: p, b: p });
  };
  const onMove = (e: React.PointerEvent) => {
    const d = camDrag.current;
    if (d) {
      const f = toFrame(e);
      const at = { x: d.at.x + (f.x - d.start.x) / camBox.w, y: d.at.y + (f.y - d.start.y) / camBox.h };
      setCamAt(snapCameraAt(camBox, camSize / 100, at, camBounds));
      return;
    }
    const cd = capDrag.current;
    if (cd) {
      const f = toFrame(e);
      let x = Math.min(1, Math.max(0, cd.x + (f.x - cd.start.x) / geo.w));
      let y = Math.min(1, Math.max(0, cd.y + (f.y - cd.start.y) / geo.h));
      // A pull onto the middle of the picture, each way on its own (8 screen pixels).
      const v = Math.abs(x - 0.5) * geo.w * view.scale < 8;
      const h = Math.abs(y - 0.5) * geo.h * view.scale < 8;
      if (v) x = 0.5;
      if (h) y = 0.5;
      const look = { ...capLook, x, y };
      setCapLookState(look);
      const b = capBox(look);
      if (b) setCapUi({ box: b, v, h });
      return;
    }
    if (!draft) {
      const f = toFrame(e);
      setCamCursor(onCamera(f) || onCaption(f) ? "grab" : null);
      return;
    }
    const p = toImg(e);
    if (draft.kind === "pen" || draft.kind === "highlight") setDraft({ ...draft, points: [...draft.points, p] });
    else setDraft({ ...draft, b: p });
  };
  const onUp = () => {
    if (capDrag.current) {
      capDrag.current = null;
      setCapLook(capLook);
      setCamCursor("grab");
      setCapUi(null);
      return;
    }
    if (camDrag.current) {
      camDrag.current = null;
      setCamCursor("grab");
      return;
    }
    if (draft) {
      const ok =
        draft.kind === "pen" || draft.kind === "highlight"
          ? draft.points.length > 1
          : Math.hypot(draft.a.x - draft.b.x, draft.a.y - draft.b.y) > 4;
      if (ok && draft.kind === "hide") {
        // Over the recording's frame, in shares; the whole video until its span is changed on the timeline.
        const x0 = Math.max(0, Math.min(draft.a.x, draft.b.x) / sw),
          y0 = Math.max(0, Math.min(draft.a.y, draft.b.y) / sh);
        const x1 = Math.min(1, Math.max(draft.a.x, draft.b.x) / sw),
          y1 = Math.min(1, Math.max(draft.a.y, draft.b.y) / sh);
        if (x1 - x0 > 0.005 && y1 - y0 > 0.005) {
          const box: HideBox = { id: `h${Date.now().toString(36)}${hides.length}`, x: x0, y: y0, w: x1 - x0, h: y1 - y0, t0: 0, t1: duration, mode: draft.mode };
          setHides((l) => [...l, box]);
          setHideSel(box.id);
        }
      } else if (ok) {
        setAnnotations((a) => [...a, draft]);
        setRedo([]);
      }
      setDraft(null);
    }
  };

  // ── Export ──────────────────────────────────────────────────────────────────────────────────────────
  // Whether this engine can encode with WebCodecs (else the guarded real-time fallback).
  const [vfExport, setVfExport] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    void loadVf()
      .then(async (m) => {
        const fit = await m.fitEncodableSize(out.w, out.h);
        return m.canExportWithVideoFlow(fit.w, fit.h);
      })
      .then((ok) => alive && setVfExport(ok));
    return () => {
      alive = false;
    };
  }, [out.w, out.h]);

  const cameraShown = !!cam && camStyle !== "off";
  const instant =
    !!clip &&
    canInstantSave({
      framed: geo.framed,
      out,
      clip: { w: clip.w, h: clip.h, duration: clip.duration, alpha: stacked },
      trim,
      edited,
      fps,
      cameraShown,
      voice: !!cam && withVoice,
      soundChanged: sysHasAudio && (!sysOn || sysLevel !== 100),
      annotations: annotations.length + hides.length + (caps.length ? 1 : 0),
    });

  const save = async () => {
    if (exporting || !clip || !clipUrl) return;
    const stamp = fileStamp();
    if (instant) {
      // Nothing would change: the original file, as recorded.
      downloadBlob(clip.blob, `Melon Recording ${stamp}.${extFor(clip.blob.type)}`);
      flash("Video downloaded");
      return;
    }
    const useVf = vfExport !== false;
    const fallback = useVf ? null : pickMime(withVoice || withSystem);
    const filename = `Melon Recording ${stamp}.${fallback?.ext ?? "mp4"}`;
    stopPlayback();
    const ac = new AbortController();
    cancelRef.current = () => ac.abort();
    setProgress({ fraction: 0, elapsedSec: 0, remainingSec: null });
    const keys = ["x:bg", "x:glass", "x:overlay"];
    try {
      // The title must be drawn in the chosen face: wait for it (re-measuring the text if it only just loaded).
      const late = await ensureStyleFonts(style);
      const g = late ? computeGeo(sw, sh, frameOpts) : geo;
      const m = vf();
      // Scaled to what the GPU encoder accepts: a 4K+ recording would otherwise be encoded in software, or in real time.
      const wanted = late ? exportSize(g.w, g.h, aspect, { maxLong: VIDEO_MAX_LONG, even: true }) : out;
      const o = await m.fitEncodableSize(wanted.w, wanted.h);
      const parts = paintStatic(o, g, frameOpts, sw, sh, annotations, false);
      if (parts.bg) m.setSceneCanvas("x:bg", parts.bg);
      if (parts.glass) m.setSceneCanvas("x:glass", parts.glass);
      if (parts.overlay) m.setSceneCanvas("x:overlay", parts.overlay);
      const json = sceneFor(
        o,
        g,
        {
          bg: parts.bg ? "x:bg" : null,
          glass: parts.glass ? "x:glass" : null,
          overlay: parts.overlay ? "x:overlay" : null,
        },
        [trim[0], Math.max(trim[1], trim[0] + 1 / fps)],
        "#000000",
        kept(segsRef.current),
      );
      const eta = createEtaTracker();
      let lastUi = 0;
      const onProgress = (f: number) => {
        const now = performance.now();
        if (now - lastUi < 120 && f < 1) return;
        lastUi = now;
        setProgress(eta(f, now));
      };
      const blob = fallback
        ? await m.recordSceneRealtime(json, fallback.mime, { signal: ac.signal, onProgress })
        : await m.exportScene(json, { signal: ac.signal, onProgress });
      if (ac.signal.aborted) throw new DOMException("Render aborted", "AbortError");
      setProgress(eta(1, performance.now()));
      downloadBlob(blob, filename);
      flash("Video downloaded");
    } catch {
      if (ac.signal.aborted) flash("Export canceled", "info");
      else flash("Export failed", "error");
    } finally {
      keys.forEach((k) => vf().deleteSceneCanvas(k));
      cancelRef.current = null;
      setProgress(null);
    }
  };
  const cancelExport = () => cancelRef.current?.();

  // Keyboard: Space play/pause, ⌘Z/⇧⌘Z, ⌘S export, Escape cancels an export, tool letters.
  const keyRef = useRef({ togglePlay, doUndo, doRedo, save, cancelExport, pickTool, exporting, tool, splitHere, cutSelected: () => {} });
  keyRef.current = {
    togglePlay, doUndo, doRedo, save, cancelExport, pickTool, exporting, tool, splitHere,
    cutSelected: () => {
      if (selT == null) return;
      const i = indexAt(segsRef.current, selT);
      const s = segsRef.current[i];
      if (s) cutPiece(i, !s.cut);
    },
  };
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
      if (k === "s") {
        e.preventDefault();
        r.splitHere();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        r.cutSelected();
        return;
      }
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
      <style>{STUDIO_CSS + EDITOR_CONTROLS_CSS + VIDEO_CSS + TIMELINE_CSS}</style>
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
          title={keys(instant ? "Save the recording as is (⌘S)" : "Export the trimmed video (⌘S)")}
        >
          <Icon name="download" size={15} /> {instant ? "Save" : "Export"}
        </button>
      </StudioBar>

      <div className="sx-body">
        <div className="sx-stage" ref={wrapRef}>
          <div
            className={`sx-frame${clear ? " is-clear" : ""}`}
            style={{ width: view.w, height: view.h, visibility: showSkeleton ? "hidden" : undefined }}
          >
            <div ref={hostRef} className="vx-player" />
            <BrushCursor
              target={canvasRef}
              active={(tool === "pen" || tool === "highlight") && !exporting && !camCursor}
              diameter={style.annWidth * rscaleFor(sw) * (tool === "highlight" ? 2.4 : 1) * view.scale}
              color={style.annColor}
              translucent={tool === "highlight"}
            />
            <canvas
              ref={canvasRef}
              className="sx-canvas vx-draw"
              style={{
                width: view.w,
                height: view.h,
                cursor: exporting
                  ? "default"
                  : (camCursor ?? (tool === "pen" || tool === "highlight" ? "none" : tool === "none" ? "default" : "crosshair")),
              }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              onPointerLeave={() => !camDrag.current && !capDrag.current && setCamCursor(null)}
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
          {(sysHasAudio || camHasAudio) && (
            <Section title="Audio">
              <div className="sx-stack">
                {sysHasAudio && (
                  <>
                    <Row label="Computer sound">
                      <Segmented<"on" | "off">
                        options={[
                          { value: "on", label: "On" },
                          { value: "off", label: "Muted" },
                        ]}
                        value={sysOn ? "on" : "off"}
                        onChange={(v) => setSysOn(v === "on")}
                      />
                    </Row>
                    {sysOn && (
                      <Row label="Level" value={`${sysLevel}%`}>
                        <Slider value={sysLevel} min={0} max={100} onChange={setSysLevel} />
                      </Row>
                    )}
                  </>
                )}
                {camHasAudio && (
                  <Row label="Microphone">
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
              </div>
            </Section>
          )}
          {camId && !voiceOnly && (
            <Section title="Camera">
              <div className="sx-stack">
                {!voiceOnly && <CamStylePicker value={camStyle} onChange={setCamStyle} cutout={cutout} />}
                {camStyle === "cutout" && cutout === "wait" && (
                  <div className="vx-trimnote">Removing the background… The camera shows in a circle until it's ready.</div>
                )}
                {camStyle !== "off" && (
                  <>
                    <Row label="Size" value={`${camSize}%`}>
                      <Slider value={camSize} min={10} max={50} onChange={setCamSize} />
                    </Row>
                    <div className="vx-trimnote">Drag the camera on the video to move it.</div>
                  </>
                )}
              </div>
            </Section>
          )}
          <HideSection
            mode={hideMode}
            onMode={(m) => {
              setHideMode(m);
              if (hideSel) setHides((l) => l.map((h) => (h.id === hideSel ? { ...h, mode: m } : h)));
            }}
          >
            <FindSensitive
              what="this recording"
              task={async (recognize, progress, signal) => {
                const { detectInVideo } = await import("./detectVideo.js");
                const blob = await (await fetch(clipUrl!)).blob();
                const found = await detectInVideo({ blob, stacked, duration, recognize, onProgress: progress, signal });
                const pad = 0.006;
                const boxes: HideBox[] = found.map((f, i) => ({
                  id: `a${Date.now().toString(36)}${i}`,
                  x: Math.max(0, f.x - pad),
                  y: Math.max(0, f.y - pad),
                  w: Math.min(1, f.w + pad * 2),
                  h: Math.min(1, f.h + pad * 2),
                  t0: f.t0,
                  t1: f.t1,
                  mode: hideMode,
                  label: KIND_LABEL[f.kind],
                }));
                setHides((l) => [...l, ...boxes]);
                return boxes.length;
              }}
            />
            {hides.length > 0 && (
              <div className="vx-hides" role="list">
                {hides.map((h, i) => (
                  <div
                    key={h.id}
                    role="listitem"
                    className={`vx-hide${h.id === hideSel ? " on" : ""}`}
                    onClick={() => {
                      setHideSel(h.id);
                      seek(Math.min(Math.max(curRef.current, h.t0), h.t1 - 0.05));
                    }}
                  >
                    <span className="vx-hide-name">
                      {h.label ?? `${HIDE_MODES.find((m) => m.value === h.mode)?.label} ${i + 1}`}
                    </span>
                    <span className="vx-hide-span">
                      {h.t0 <= 0.05 && h.t1 >= duration - 0.05 ? "whole video" : `${fmtShort(h.t0)} – ${fmtShort(h.t1)}`}
                    </span>
                    <button
                      className="vx-hide-x"
                      aria-label="Remove hidden area"
                      title="Remove"
                      onClick={(e) => {
                        e.stopPropagation();
                        setHides((l) => l.filter((x) => x.id !== h.id));
                        if (hideSel === h.id) setHideSel(null);
                      }}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                ))}
                <div className="vx-trimnote">Drag a bar under the timeline to choose when it hides.</div>
              </div>
            )}
          </HideSection>
          {(camHasAudio || sysHasAudio) && (
            <CaptionsSection
              caps={caps}
              setCaps={setCaps}
              look={capLook}
              setLook={setCapLook}
              hasMic={camHasAudio}
              hasSystem={sysHasAudio}
              sourceOf={(src: CaptionSource) => (src === "mic" ? (camUrl ? { url: camUrl, offset: camOffset } : null) : clipUrl ? { url: clipUrl, offset: 0 } : null)}
              onSeek={seek}
              srt={() => {
                const list = kept(segsRef.current);
                const st = starts(list);
                const pieces = list.map((x, k) => ({ at: st[k]!, a: x.a, b: x.b, speed: x.speed }));
                return toSrt(mapCaptions(caps, pieces), capLook.maxChars);
              }}
            />
          )}
          <TextSection
            title={title}
            caption={caption}
            setTitle={setTitle}
            setCaption={setCaption}
            style={style}
            update={update}
          />
          <Section title="Export">
            <div className="vx-trimnote">
              {instant
                ? `Saves the original recording (${fmtDuration(duration)}) as is.`
                : `Exports ${fmtDuration(keptLen)}${keptLen < duration - 0.05 ? ` of ${fmtDuration(duration)}` : ""} at ${fps} fps.`}
            </div>
          </Section>
        </aside>
      </div>

      <Timeline
        duration={duration}
        cur={cur}
        segs={segs}
        selT={selT}
        playing={playing}
        filmstrip={filmstrip}
        filmCount={FILM_N}
        filmAspect={filmAspect}
        disabled={exporting || !ready}
        outDuration={keptLen}
        onTogglePlay={togglePlay}
        onSeek={seek}
        onSelect={setSelT}
        onTrimStart={trimStartTo}
        onTrimEnd={trimEndTo}
        onSplit={splitHere}
        onSpeed={speedPiece}
        onCut={cutPiece}
        hides={hides.map((h) => ({ id: h.id, t0: h.t0, t1: h.t1, label: HIDE_MODES.find((m) => m.value === h.mode)?.label ?? "" }))}
        hideSel={hideSel}
        onHideSelect={setHideSel}
        onHideSpan={(id, t0, t1) => setHides((l) => l.map((h) => (h.id === id ? { ...h, t0, t1 } : h)))}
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
            {fmtLeft(progress.elapsedSec)} elapsed
            {progress.remainingSec != null && ` · about ${fmtLeft(progress.remainingSec)} left`}
          </span>
          <span>{size}</span>
        </div>
        <div className="vx-card__foot">
          <span className="vx-card__hint">Keep this window open while it exports.</span>
          <button className="mln-btn sx-act" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/** "x,y,size" → the camera's place while recording (shares; see the shell's RecordingController). */
function parseCamAt(v: string | null): { x: number; y: number; size: number } | null {
  const n = (v ?? "").split(",").map(Number);
  if (n.length !== 3 || n.some((x) => !Number.isFinite(x))) return null;
  const c = (x: number) => Math.min(1, Math.max(0, x));
  return { x: c(n[0]!), y: c(n[1]!), size: c(n[2]!) };
}

const CAM_STYLES: { value: CamStyle; label: string }[] = [
  { value: "circle-ring", label: "Circle with border" },
  { value: "circle", label: "Circle" },
  { value: "squircle-ring", label: "Rounded with border" },
  { value: "squircle", label: "Rounded" },
  { value: "cutout", label: "Cutout (background removed)" },
  { value: "off", label: "Hidden" },
];
const SQUIRCLE_ICON = squircleSvg(4, 4, 24, 24, 24 * SQUIRCLE_RADIUS);

/** The camera styles as little pictures of each: a frame (circle or squircle, with or without its ring), the person
 *  alone, or nothing. */
function CamStylePicker(props: {
  value: CamStyle;
  onChange: (v: CamStyle) => void;
  cutout: ClipInfo | "wait" | "none";
}): ReactNode {
  return (
    <div className="vx-camstyles" role="radiogroup" aria-label="Camera style">
      {CAM_STYLES.map((o) => {
        const unavailable = o.value === "cutout" && props.cutout === "none";
        const on = props.value === o.value;
        const ring = o.value.endsWith("-ring");
        return (
          <button
            key={o.value}
            role="radio"
            aria-checked={on}
            aria-label={o.label}
            title={unavailable ? "Background removal isn't available for this recording" : o.label}
            disabled={unavailable}
            className={`vx-camstyle${on ? " is-on" : ""}`}
            onClick={() => props.onChange(o.value)}
          >
            <svg viewBox="0 0 32 32" aria-hidden="true">
              {o.value.startsWith("circle") && <circle cx="16" cy="16" r="12" className="vx-cs-fill" />}
              {o.value.startsWith("squircle") && <path d={SQUIRCLE_ICON} className="vx-cs-fill" />}
              {o.value.startsWith("circle") && ring && <circle cx="16" cy="16" r="12" className="vx-cs-ring" />}
              {o.value.startsWith("squircle") && ring && <path d={SQUIRCLE_ICON} className="vx-cs-ring" />}
              {o.value !== "off" && (
                <g className="vx-cs-person">
                  <circle cx="16" cy="13.5" r="4.2" />
                  <path d={o.value === "cutout" ? "M7.5 28c0-5.2 3.8-8.6 8.5-8.6s8.5 3.4 8.5 8.6z" : "M8.6 25.4c1.3-3.6 4.1-5.9 7.4-5.9s6.1 2.3 7.4 5.9a12 12 0 0 1-14.8 0z"} />
                </g>
              )}
              {o.value === "off" && <path d="M8 8l16 16M24 8L8 24" className="vx-cs-off" />}
            </svg>
            {o.value === "cutout" && props.cutout === "wait" && <span className="vx-cs-wait" aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
}

/** m:ss.cs timecode (centiseconds) for the timeline. */
const VIDEO_CSS = `
.vx-hides{display:flex;flex-direction:column;gap:4px}
.vx-cap-tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
.vx-cap-tile{display:flex;flex-direction:column;gap:4px;align-items:stretch;padding:3px;border:1px solid var(--border);border-radius:8px;background:var(--bg-elevated);color:var(--text);font:inherit;font-size:11px;cursor:pointer}
.vx-cap-tile canvas{width:100%;height:46px;border-radius:5px;display:block}
.vx-cap-tile.on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.vx-cap-swatches{display:flex;gap:8px}
.vx-cap-sw{width:20px;height:20px;border-radius:50%;border:1px solid rgba(128,128,128,.5);cursor:pointer;padding:0}
.vx-cap-sw.on{outline:2px solid var(--accent);outline-offset:2px}
.vx-cap-pos{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--text-muted)}
.vx-caps{display:flex;flex-direction:column;gap:3px;max-height:240px;overflow:auto}
.vx-cap{display:flex;align-items:center;gap:6px}
.vx-cap-t{font:inherit;font-size:11px;color:var(--text-dim);background:none;border:none;cursor:pointer;min-width:30px;text-align:left;padding:0}
.vx-cap-in{flex:1;min-width:0;font:inherit;font-size:12px;padding:4px 6px;border-radius:6px;border:1px solid var(--border);background:var(--bg-elevated);color:var(--text)}
.vx-cap-actions{display:flex;gap:6px;flex-wrap:wrap}
.vx-hide{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;border:1px solid var(--border);cursor:pointer;font-size:12px}
.vx-hide.on{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 10%,transparent)}
.vx-hide-name{font-weight:600;color:var(--text)}
.vx-hide-span{flex:1;color:var(--text-muted);font-variant-numeric:tabular-nums}
.vx-hide-x{display:grid;place-items:center;width:20px;height:20px;border:0;border-radius:6px;background:transparent;color:var(--text-muted);cursor:pointer}
.vx-hide-x:hover{background:var(--bg-hover);color:var(--text)}
/* The player (VideoFlow's DOM renderer) and the drawing layer over it */
.vx-player{position:absolute;inset:0;border-radius:inherit;overflow:hidden}
.vx-draw{position:absolute;inset:0}

/* Camera style picker */
.vx-camstyles{display:grid;grid-template-columns:repeat(6,1fr);gap:6px}
.vx-camstyle{position:relative;display:grid;place-items:center;aspect-ratio:1;padding:0;border-radius:9px;border:1px solid var(--border-subtle);background:var(--bg-raised);color:var(--text-muted);cursor:pointer;transition:background var(--dur) var(--ease),border-color var(--dur) var(--ease),color var(--dur) var(--ease)}
.vx-camstyle:hover:not(:disabled){background:var(--bg-hover);color:var(--text)}
.vx-camstyle:focus-visible{outline:none;box-shadow:var(--ring)}
.vx-camstyle.is-on{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}
.vx-camstyle:disabled{opacity:.4;cursor:default}
.vx-camstyle svg{width:70%;height:70%;overflow:visible}
.vx-cs-fill{fill:color-mix(in srgb,currentColor 22%,transparent)}
.vx-cs-ring{fill:none;stroke:currentColor;stroke-width:2}
.vx-cs-person{fill:currentColor}
.vx-cs-off{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;opacity:.7}
.vx-cs-wait{position:absolute;top:3px;right:3px;width:8px;height:8px;border-radius:50%;border:1.5px solid currentColor;border-right-color:transparent;animation:vx-spin .8s linear infinite}
@keyframes vx-spin{to{transform:rotate(360deg)}}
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

/** The glass in a timeline thumbnail: the window's tint over a neutral mid tone, opaque. */
function glassThumbTone(tint: string | null): string {
  const m = /rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/.exec(tint ?? "");
  const base = 118;
  if (!m) return `rgb(${base}, ${base}, ${base + 6})`;
  const a = Number(m[4]);
  const mix = (c: string) => Math.round(Number(c) * a + base * (1 - a));
  return `rgb(${mix(m[1]!)}, ${mix(m[2]!)}, ${mix(m[3]!)})`;
}
