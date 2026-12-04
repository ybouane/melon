/**
 * Melon's own VideoFlow layer types, plugged in through VideoFlow's public extension points — the exported runtime
 * layer classes and `RuntimeGroupLayer.setChildFactory` (the factory a group uses to build its children). The
 * VideoFlow packages themselves are untouched: our scene (videoScene) is one group whose children carry a
 * `settings.melon` block; the factory below builds OUR runtime class for those and defers to VideoFlow's
 * `createRuntimeLayer` for anything else. Because both renderers build groups the same way, the same layers run in
 * the live preview (renderer-dom) and in the export (renderer-browser).
 *
 *  • MelonVideoLayer — a video drawn by us every frame into a project-sized canvas: rounded-rect / circle clip,
 *    mirroring and a centred-square crop (the webcam bubble, with its shadow and ring), and stacked-alpha files
 *    composited on the GPU (StackedAlphaUnpacker). Frames come from WebCodecs through MediaBunny (VideoFlow's own
 *    encoder dependency): a sequential decode cursor that's frame-exact — frame N of the project shows exactly the
 *    source frame displayed at its time — and fast (no seek per frame). It keeps VideoFlow's timing (startTime /
 *    sourceStart / sourceDuration) and audio contract (`hasAudio`, `dataBlob`, `decodedBuffer`, `mute`), so the
 *    stock mixer plays and exports its sound.
 *  • MelonCanvasLayer — a static canvas handed over by key (the framing plate, the glass backdrop, the
 *    annotations): an edit repaints the canvas and re-renders the frame, no image encode/decode round trip.
 *
 * Both report `type` video/image with a project-sized canvas and default transform, so VideoFlow composites them on
 * its fast path (a plain drawImage, no SVG rasterisation).
 */
import { squirclePath } from "./squircle.js";
import { loadedMedia, type LayerJSON } from "@videoflow/core";
import {
  RuntimeGroupLayer,
  RuntimeMediaLayer,
  createRuntimeLayer,
  type ILayerRenderer,
  type RuntimeBaseLayer,
} from "@videoflow/renderer-browser";
import { ALL_FORMATS, BlobSource, Input, VideoSampleSink, type VideoSample } from "mediabunny";
import { StackedAlphaUnpacker } from "./stackedAlpha.js";
import type { MelonLayerSpec, Rect } from "./videoScene.js";

type VideoSpec = Extract<MelonLayerSpec, { role: "video" }>;
type Drawable = CanvasImageSource & { width: number; height: number };

// ── Static canvases, by key ─────────────────────────────────────────────────────────────────────────

const canvases = new Map<string, { canvas: Drawable; version: number }>();
let canvasVersion = 0;

/** Hand a canvas to the scene under `key` (replaces the previous one; layers using it repaint on their next frame). */
export function setSceneCanvas(key: string, canvas: Drawable): void {
  canvases.set(key, { canvas, version: ++canvasVersion });
}
export function deleteSceneCanvas(key: string): void {
  canvases.delete(key);
}

function specOf(layer: RuntimeBaseLayer): MelonLayerSpec | undefined {
  return (layer.json.settings as { melon?: MelonLayerSpec }).melon;
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

class MelonCanvasLayer extends RuntimeMediaLayer {
  private drawn = -1;
  private drawnKey = "";

  override async initialize(): Promise<void> {
    this.dimensions = [this.projectWidth, this.projectHeight];
  }

  override async generateElement(): Promise<HTMLElement | null> {
    if (this.$element && this.ctx) return this.$element;
    const el = (await super.generateElement()) as HTMLCanvasElement | null;
    if (!el) return el;
    el.width = this.projectWidth;
    el.height = this.projectHeight;
    this.ctx = el.getContext("2d");
    return el;
  }

  override async renderFrame(frame: number): Promise<void> {
    const spec = specOf(this);
    const key = spec?.role === "canvas" ? spec.key : "";
    const entry = canvases.get(key);
    const ctx = this.ctx;
    if (ctx && (key !== this.drawnKey || (entry?.version ?? 0) !== this.drawn)) {
      ctx.clearRect(0, 0, this.projectWidth, this.projectHeight);
      if (entry) ctx.drawImage(entry.canvas, 0, 0, this.projectWidth, this.projectHeight);
      this.drawn = entry?.version ?? 0;
      this.drawnKey = key;
    }
    return super.renderFrame(frame);
  }
}

// ── Frame-exact sequential decode ───────────────────────────────────────────────────────────────────

/** Forward jumps longer than this restart the decoder at the target (from its key frame) instead of decoding
 *  every frame in between. */
const JUMP_RESTART_SEC = 1.5;

/** Hands out "the source frame displayed at time t", decoding in order (MediaBunny `samples()` iterator, which
 *  pre-decodes a few frames ahead). Sequential requests — export, playback, stepping — cost one decode per frame;
 *  a backwards or far jump restarts from the nearest key frame. */
export class FrameCursor {
  private it: AsyncGenerator<VideoSample, void, unknown> | null = null;
  private cur: VideoSample | null = null;
  private next: VideoSample | null = null;
  private lock: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly sink: VideoSampleSink,
    private readonly firstTs: number,
  ) {}

  /** The sample showing at `t` (seconds, source time). Valid until the next call. */
  at(t: number): Promise<VideoSample | null> {
    const run = this.lock.then(() => this.seek(t));
    this.lock = run.catch(() => {});
    return run;
  }

  private async pull(): Promise<VideoSample | null> {
    if (!this.it) return null;
    const r = await this.it.next();
    return r.done ? null : r.value;
  }

  private async restart(target: number): Promise<void> {
    await this.stop();
    if (this.closed) return;
    this.it = this.sink.samples(target);
    this.cur = await this.pull();
    this.next = this.cur ? await this.pull() : null;
  }

  private async seek(t: number): Promise<VideoSample | null> {
    if (this.closed) return null;
    const target = Math.max(this.firstTs, t);
    const cur = this.cur;
    if (!cur || target < cur.timestamp - 1e-9 || target - cur.timestamp > JUMP_RESTART_SEC) await this.restart(target);
    while (this.cur && this.next && this.next.timestamp <= target + 1e-9) {
      this.cur.close();
      this.cur = this.next;
      this.next = await this.pull();
    }
    return this.cur;
  }

  private async stop(): Promise<void> {
    this.cur?.close();
    this.next?.close();
    this.cur = this.next = null;
    const it = this.it;
    this.it = null;
    if (it) await it.return(undefined).catch(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stop();
  }
}

// ── Video ───────────────────────────────────────────────────────────────────────────────────────────

class MelonVideoLayer extends RuntimeMediaLayer {
  private input: Input | null = null;
  private cursor: FrameCursor | null = null;
  private unpacker: StackedAlphaUnpacker | null = null;
  private hasAudioTrack = false;
  /** Read by VideoFlow's mixer instead of decoding the file again on every play / export. */
  decodedBuffer: AudioBuffer | null = null;
  /** Picture size (a stacked file's display height is half its frame height). */
  private picW = 0;
  private picH = 0;
  private dirty: Rect | null = null;
  private shadow: { key: string; canvas: HTMLCanvasElement; pad: number } | null = null;

  private get spec(): VideoSpec | null {
    const s = specOf(this);
    return s?.role === "video" ? s : null;
  }

  override get hasAudio(): boolean {
    return !!this.spec?.audio && this.hasAudioTrack && this.json.properties?.mute !== true;
  }
  /** A new picture every frame. */
  override get cacheable(): boolean {
    return false;
  }

  override async initialize(): Promise<void> {
    if (this.cacheEntry) return;
    const source = this.json.settings.source as string | undefined;
    if (!source) throw new Error("video layer without a source");
    this.cacheEntry = await loadedMedia.acquire(source);
    const input = new Input({ source: new BlobSource(this.cacheEntry.blob), formats: ALL_FORMATS });
    this.input = input;
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("no video track");
    if (!(await track.canDecode())) throw new Error("this video can't be decoded here");
    const [firstTs, duration, audio] = await Promise.all([
      track.getFirstTimestamp(),
      track.computeDuration(),
      input.getPrimaryAudioTrack(),
    ]);
    this.duration = duration;
    this.picW = track.displayWidth;
    this.picH = this.spec?.alpha ? Math.floor(track.displayHeight / 2) : track.displayHeight;
    this.dimensions = [this.projectWidth, this.projectHeight];
    this.cursor = new FrameCursor(new VideoSampleSink(track), firstTs);
    this.hasAudioTrack = !!audio;
    if (audio && this.spec?.audio) {
      try {
        const ac = new OfflineAudioContext(2, 1, 48000);
        this.decodedBuffer = await ac.decodeAudioData(await this.cacheEntry.blob.arrayBuffer());
      } catch {
        this.decodedBuffer = null; // the mixer will try itself
      }
    }
  }

  override async generateElement(): Promise<HTMLElement | null> {
    if (this.$element && this.ctx) return this.$element;
    const el = (await super.generateElement()) as HTMLCanvasElement | null;
    if (!el) return el;
    el.width = this.projectWidth;
    el.height = this.projectHeight;
    this.ctx = el.getContext("2d");
    return el;
  }

  override async renderFrame(frame: number): Promise<void> {
    const spec = this.spec;
    let f = frame;
    const s = this.startFrame;
    const e = this.endFrame;
    // Hold the first / last picture outside the clip's own range (a camera that started a moment late).
    if (spec?.hold && e > s) f = Math.min(Math.max(frame, s), e - 1);
    if (spec && this.ctx && this.cursor && f >= s && f < e && this.json.settings.enabled) {
      // A quarter frame of slack: the frame whose start is at (or just before) the project frame's time, robust to
      // the rounding of container timestamps. Never reaches the next source frame for sources up to 2× the fps.
      const sample = spec.visible ? await this.cursor.at(this.sourceTimeAtFrame(f) + 0.25 / this.fps) : null;
      this.paint(spec, sample);
    }
    return super.renderFrame(f);
  }

  private clear(): void {
    const d = this.dirty;
    if (d && this.ctx) this.ctx.clearRect(d.x - 1, d.y - 1, d.w + 2, d.h + 2);
    this.dirty = null;
  }

  private paint(spec: VideoSpec, sample: VideoSample | null): void {
    const ctx = this.ctx!;
    this.clear();
    if (!sample) return;
    const { rect: r, radius } = spec;
    let src: CanvasImageSource;
    let sw: number, sh: number;
    if (spec.alpha) {
      this.unpacker ??= new StackedAlphaUnpacker(this.picW, this.picH);
      src = this.unpacker.draw(sample.toCanvasImageSource());
      sw = this.picW;
      sh = this.picH;
    } else {
      src = sample.toCanvasImageSource();
      sw = sample.displayWidth;
      sh = sample.displayHeight;
    }
    let sx = 0,
      sy = 0;
    if (spec.cropSquare) {
      const side = Math.min(sw, sh);
      sx = (sw - side) / 2;
      sy = (sh - side) / 2;
      sw = sh = side;
    }
    let bounds: Rect = r;
    const frame = (c: CanvasRenderingContext2D) => {
      c.beginPath();
      if (spec.squircle) squirclePath(c, r.x, r.y, r.w, r.h, radius);
      else c.roundRect(r.x, r.y, r.w, r.h, Math.min(radius, r.w / 2, r.h / 2));
    };
    if (spec.shadow) {
      const sh_ = this.shadowFor(r.w, radius, !!spec.squircle);
      ctx.drawImage(sh_.canvas, r.x - sh_.pad, r.y - sh_.pad);
      bounds = { x: r.x - sh_.pad, y: r.y - sh_.pad, w: sh_.canvas.width, h: sh_.canvas.height };
    }
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (radius > 0) {
      frame(ctx);
      ctx.clip();
    }
    if (spec.mirror) {
      ctx.translate(r.x + r.w, r.y);
      ctx.scale(-1, 1);
      ctx.drawImage(src, sx, sy, sw, sh, 0, 0, r.w, r.h);
    } else ctx.drawImage(src, sx, sy, sw, sh, r.x, r.y, r.w, r.h);
    ctx.restore();
    if (spec.ring) {
      ctx.save();
      frame(ctx);
      ctx.lineWidth = Math.max(1.5, r.w * 0.018);
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.stroke();
      ctx.restore();
    }
    this.dirty = bounds;
  }

  /** The bubble's soft shadow (and dark backing), rendered once per size. */
  private shadowFor(d: number, radius: number, squircle: boolean): { canvas: HTMLCanvasElement; pad: number } {
    const key = `${d.toFixed(2)}|${radius.toFixed(2)}|${squircle}`;
    if (this.shadow?.key === key) return this.shadow;
    const pad = Math.ceil(d * 0.2);
    const c = makeCanvas(d + pad * 2, d + pad * 2);
    const x = c.getContext("2d")!;
    x.shadowColor = "rgba(0,0,0,0.35)";
    x.shadowBlur = d * 0.08;
    x.shadowOffsetY = d * 0.02;
    x.fillStyle = "#111";
    x.beginPath();
    if (squircle) squirclePath(x, pad, pad, d, d, radius);
    else x.roundRect(pad, pad, d, d, Math.min(radius, d / 2));
    x.fill();
    this.shadow = { key, canvas: c, pad };
    return this.shadow;
  }

  override destroy(): void {
    void this.cursor?.close();
    this.cursor = null;
    this.unpacker?.dispose();
    this.unpacker = null;
    this.input?.dispose();
    this.input = null;
    this.decodedBuffer = null;
    super.destroy();
  }
}

// ── Registration ────────────────────────────────────────────────────────────────────────────────────

let installed = false;

/** Route `settings.melon` children of a group to our layer classes (idempotent; everything else is VideoFlow's). */
export function installMelonLayers(): void {
  if (installed) return;
  installed = true;
  RuntimeGroupLayer.setChildFactory(
    (json: LayerJSON, fps: number, width: number, height: number, renderer: ILayerRenderer): RuntimeBaseLayer => {
      const role = (json.settings as { melon?: MelonLayerSpec }).melon?.role;
      if (role === "canvas") return new MelonCanvasLayer(json, fps, width, height, renderer);
      if (role === "video") return new MelonVideoLayer(json, fps, width, height, renderer);
      return createRuntimeLayer(json, fps, width, height, renderer);
    },
  );
}
