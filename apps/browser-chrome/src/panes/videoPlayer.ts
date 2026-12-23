/**
 * The Video Studio's live preview. The clips play in <video> elements (the browser decodes and streams them, so a
 * recording's length costs nothing) and every screen refresh the current pictures are drawn with videoDraw. An edit
 * or a setting only swaps the scene: nothing is reloaded, and playback carries on.
 *
 * Time here is the RECORDING's own (source seconds): the screen clip is the clock. Cut pieces can be scrubbed over;
 * playback jumps across them and loops over the kept stretch. The camera follows the screen's clock.
 */
import { SceneDrawer, type Picture, type Plates } from "./videoDraw.js";
import { cameraTimeAt, MAX_AUDIO_SPEED, type Scene } from "./videoScene.js";
import { indexAt, outTimeAll, trimBounds, type Seg } from "./videoSegments.js";

/** A follower this far off the clock is moved; a smaller drift is taken up by playing a little faster or slower. */
const RESYNC_SEC = 0.25;

/** Where playback should be at `t`: there, the next kept piece when `t` is cut, or the start when past the end. */
export function playableFrom(segs: Seg[], t: number, frame: number): number {
  const [a, b] = trimBounds(segs);
  if (t < a - 1e-6 || t >= b - frame) return a;
  const i = indexAt(segs, t);
  if (segs[i]?.cut) return segs.slice(i + 1).find((x) => !x.cut)?.a ?? a;
  return t;
}

/** One clip's element: seeks are coalesced, so scrubbing never queues up behind a slow one. */
class Clip {
  readonly el = document.createElement("video");
  private want: number | null = null;
  private shown = false;

  constructor(url: string, onPicture: () => void) {
    this.el.preload = "auto";
    this.el.playsInline = true;
    this.el.muted = true;
    this.el.preservesPitch = true;
    this.el.src = url;
    this.el.addEventListener("loadeddata", onPicture);
    this.el.addEventListener("seeked", () => {
      const w = this.want;
      this.want = null;
      if (w != null && Math.abs(w - this.el.currentTime) > 1e-3) this.el.currentTime = w;
      onPicture();
    });
  }

  /** Where it is, or is on its way to. */
  get time(): number {
    return this.want ?? this.el.currentTime;
  }

  seek(to: number): void {
    // Past the end the element would stop short of `t` and be asked again every frame.
    const t = Math.min(to, this.el.duration || to);
    if (this.el.seeking) this.want = t;
    else if (Math.abs(this.el.currentTime - t) > 1e-3) this.el.currentTime = t;
  }

  play(): Promise<void> {
    return this.el.play().catch(() => {});
  }

  pause(): void {
    if (!this.el.paused) this.el.pause();
  }

  picture(): Picture | null {
    const v = this.el;
    this.shown ||= v.readyState >= 2;
    // While it seeks, the element still draws the picture it had: keep it on screen (no blinking bubble).
    return v.videoWidth && (v.readyState >= 2 || (this.shown && v.seeking)) ? { src: v, w: v.videoWidth, h: v.videoHeight } : null;
  }

  destroy(): void {
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
  }
}

export class ScenePlayer {
  /** The playhead moved (source seconds). Called at most ~15 times a second while playing. */
  onTime: ((t: number) => void) | null = null;
  onPlaying: ((playing: boolean) => void) | null = null;
  /** The first picture is on screen. */
  onReady: (() => void) | null = null;

  private readonly ctx: CanvasRenderingContext2D;
  private readonly drawer = new SceneDrawer();
  private readonly clips = new Map<string, Clip>();
  private scene: Scene | null = null;
  private segs: Seg[] = [];
  private plates: Plates = { bg: null, glass: null, overlay: null };
  private raf = 0;
  private queued = 0;
  private lastUi = 0;
  private ready = false;
  private running = false;
  private destroyed = false;

  /** `urlOf` turns a clip's address in the scene into what the element should load (the bytes already fetched). */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly urlOf: (url: string) => string | null,
  ) {
    this.ctx = canvas.getContext("2d")!;
  }

  get playing(): boolean {
    return this.running;
  }

  get time(): number {
    return this.scene ? (this.clips.get(this.scene.rec.url)?.time ?? 0) : 0;
  }

  /** The new state of the edit. Cheap: call it as often as something changes. */
  set(scene: Scene, segs: Seg[], plates: Plates): void {
    this.scene = scene;
    this.segs = segs;
    this.plates = plates;
    if (this.canvas.width !== scene.width || this.canvas.height !== scene.height) {
      this.canvas.width = scene.width;
      this.canvas.height = scene.height;
    }
    this.clip(scene.rec.url);
    if (scene.cam?.picture) this.clip(scene.cam.picture.url);
    if (scene.cam?.voiceUrl) this.clip(scene.cam.voiceUrl);
    this.sync(this.time);
    this.draw();
  }

  seek(t: number): void {
    if (!this.scene) return;
    this.clip(this.scene.rec.url)?.seek(t);
    this.sync(t);
    this.queue();
  }

  play(): void {
    const s = this.scene;
    const rec = s && this.clip(s.rec.url);
    if (!s || !rec || this.running) return;
    this.running = true;
    const from = playableFrom(this.segs, rec.time, 1 / s.fps);
    rec.seek(from);
    this.sync(from);
    void rec.play();
    this.onPlaying?.(true);
    this.raf = requestAnimationFrame(this.tick);
  }

  pause(): void {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.clips.forEach((c) => c.pause());
    const t = this.time;
    this.sync(t);
    this.onTime?.(t);
    this.onPlaying?.(false);
  }

  destroy(): void {
    this.destroyed = true;
    this.running = false;
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.queued);
    this.clips.forEach((c) => c.destroy());
    this.clips.clear();
    this.drawer.dispose();
  }

  private clip(url: string): Clip | null {
    let c = this.clips.get(url);
    if (!c) {
      const src = this.urlOf(url);
      if (!src) return null;
      c = new Clip(src, () => this.queue());
      this.clips.set(url, c);
    }
    return c;
  }

  private readonly tick = (now: number): void => {
    const s = this.scene;
    const rec = s && this.clips.get(s.rec.url);
    if (!this.running || !s || !rec) return;
    if (!rec.el.seeking) {
      const t = rec.el.currentTime;
      const next = playableFrom(this.segs, t, 1 / s.fps);
      if (rec.el.ended || Math.abs(next - t) > 1e-3) {
        const to = rec.el.ended ? trimBounds(this.segs)[0] : next;
        rec.seek(to);
        this.sync(to);
        void rec.play();
      } else {
        this.sync(t);
        if (rec.el.paused) void rec.play();
        this.draw();
      }
      if (now - this.lastUi >= 66) {
        this.lastUi = now;
        this.onTime?.(rec.time);
      }
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  /** Sound levels, speed, and the camera brought onto the screen's clock at `t`. */
  private sync(t: number): void {
    const s = this.scene;
    if (!s) return;
    const speed = this.segs[indexAt(this.segs, t)]?.speed ?? 1;
    const heard = speed <= MAX_AUDIO_SPEED;
    const cam = s.cam;
    const used = new Set([s.rec.url, cam?.picture?.url, cam?.voiceUrl]);
    for (const [url, c] of this.clips) {
      if (!used.has(url)) {
        c.pause();
        continue;
      }
      const isRec = url === s.rec.url;
      const gain = isRec ? s.rec.gain : url === cam?.voiceUrl ? 1 : 0;
      c.el.muted = !(heard && gain > 0);
      c.el.volume = gain > 0 ? gain : 1;
      if (isRec) {
        if (c.el.playbackRate !== speed) c.el.playbackRate = speed;
        continue;
      }
      const want = cameraTimeAt(t, cam!.offset, cam!.duration, s.pieces.length === 1);
      // Outside the camera's own range it rests on its first or last picture.
      const moving = want != null && t >= cam!.offset && t - cam!.offset < cam!.duration - 0.05;
      if (want == null) {
        c.pause();
        continue;
      }
      const drift = c.el.currentTime - want;
      if (!this.running || !moving) {
        c.pause();
        c.seek(want);
      } else if (c.el.paused || Math.abs(drift) > RESYNC_SEC * Math.max(1, speed)) {
        if (!c.el.seeking) c.seek(want);
        c.el.playbackRate = speed;
        void c.play();
      } else {
        const rate = speed * (1 - Math.max(-0.05, Math.min(0.05, drift * 0.5)));
        if (Math.abs(c.el.playbackRate - rate) > 0.004) c.el.playbackRate = rate;
      }
    }
  }

  /** Draw on the next refresh (several pictures arriving together make one frame). */
  private queue(): void {
    if (this.queued || this.destroyed) return;
    this.queued = requestAnimationFrame(() => {
      this.queued = 0;
      this.draw();
    });
  }

  private draw(): void {
    const s = this.scene;
    if (!s) return;
    const rec = this.clips.get(s.rec.url);
    const picture = rec?.picture();
    if (!rec || !picture) return;
    const t = rec.el.currentTime;
    const cam = s.cam?.picture ? this.clips.get(s.cam.picture.url) : null;
    const showCam = cam && cameraTimeAt(t, s.cam!.offset, s.cam!.duration, s.pieces.length === 1) != null;
    this.drawer.draw(this.ctx, s, this.plates, picture, showCam ? cam.picture() : null, t, outTimeAll(this.segs, t));
    if (!this.ready) {
      this.ready = true;
      this.onReady?.();
    }
  }
}
