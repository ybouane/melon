/**
 * The Video Studio's live preview. The clips play in <video> elements (the browser decodes and streams them, so a
 * recording's length costs nothing) and every screen refresh the current pictures are drawn with videoDraw. An edit
 * or a setting only swaps the scene: nothing is reloaded, and playback carries on.
 *
 * Time here is the RECORDING's own (source seconds). Cut pieces can be scrubbed over; playback jumps across them and
 * loops over the kept stretch. Sync: playback starts (and restarts after a jump) only once every clip has its picture,
 * and from then on the clip you HEAR leads: nudging or moving a sounding clip is heard as a hiccup, a silent one can be
 * sped up or slowed to follow without anyone noticing.
 */
import { SceneDrawer, type Picture, type Plates } from "./videoDraw.js";
import { cameraTimeAt, MAX_AUDIO_SPEED, type Scene } from "./videoScene.js";
import { indexAt, outTimeAll, trimBounds, type Seg } from "./videoSegments.js";

/** A follower this far off the leader is moved; a smaller drift is taken up by playing a little faster or slower. */
const RESYNC_SEC = 0.3;
/** How long a start waits for a slow clip before going without it. */
const START_WAIT_MS = 2000;

/** The rate that brings a follower `behind` seconds behind its leader (negative: ahead) back to it. */
export function followRate(behind: number, speed: number, audible: boolean): number {
  const most = audible ? 0.05 : 0.25;
  return speed * (1 + Math.max(-most, Math.min(most, behind * (audible ? 0.5 : 1.5))));
}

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
  /** Asked to play (and not paused since): a clip that only now has something to play joins with the others. */
  going = false;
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

  /** Whether it can start playing from where it is. */
  get settled(): boolean {
    return !this.el.seeking && (this.el.readyState >= 3 || this.el.ended || !!this.el.error);
  }

  play(): Promise<void> {
    this.going = true;
    return this.el.play().catch(() => {});
  }

  pause(): void {
    this.going = false;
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
  /** Waiting since this time (ms) for every clip to have its picture before they start together; 0: not waiting. */
  private starting = 0;
  /** The sounding clip started first: the silent ones join when it moves (sound takes a moment to get going). */
  private lead: { clip: Clip; from: number } | null = null;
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
    // A change in the middle of a start stops the clips again: line them up afresh.
    this.lead = null;
    this.clip(scene.rec.url);
    if (scene.cam?.picture) this.clip(scene.cam.picture.url);
    if (scene.cam?.voiceUrl) this.clip(scene.cam.voiceUrl);
    this.sync(this.time);
    this.draw();
  }

  seek(t: number): void {
    if (!this.scene) return;
    if (this.running) return this.startAt(t);
    this.clip(this.scene.rec.url)?.seek(t);
    this.sync(t);
    this.queue();
  }

  play(): void {
    const s = this.scene;
    const rec = s && this.clip(s.rec.url);
    if (!s || !rec || this.running) return;
    this.running = true;
    this.startAt(playableFrom(this.segs, rec.time, 1 / s.fps));
    this.onPlaying?.(true);
    this.raf = requestAnimationFrame(this.tick);
  }

  pause(): void {
    if (!this.running) return;
    this.running = false;
    this.starting = 0;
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

  /** Stop every clip, take it to `t`, and let the ticks start them together. */
  private startAt(t: number): void {
    this.starting = performance.now();
    this.lead = null;
    this.clips.forEach((c) => c.pause());
    this.clip(this.scene!.rec.url)?.seek(t);
    this.sync(t);
  }

  private readonly tick = (now: number): void => {
    const s = this.scene;
    const rec = s && this.clips.get(s.rec.url);
    if (!this.running || !s || !rec) return;
    if (this.starting) {
      const late = now - this.starting > START_WAIT_MS;
      if (this.lead ? this.lead.clip.el.currentTime > this.lead.from || late : late || [...this.clips.values()].every((c) => c.settled)) {
        const first = !this.lead && !late;
        this.sync(rec.el.currentTime, first ? "sound" : "all");
        const sounding = first ? [...this.clips.values()].find((c) => c.going) : undefined;
        if (sounding) this.lead = { clip: sounding, from: sounding.el.currentTime };
        else {
          if (first) this.sync(rec.el.currentTime, "all");
          this.starting = 0;
          this.lead = null;
        }
      }
    } else if (!rec.el.seeking) {
      const t = rec.el.currentTime;
      const next = playableFrom(this.segs, t, 1 / s.fps);
      if (rec.el.ended || Math.abs(next - t) > 1e-3) {
        this.startAt(rec.el.ended ? trimBounds(this.segs)[0] : next);
      } else {
        this.sync(t);
        this.draw();
      }
      if (now - this.lastUi >= 66) {
        this.lastUi = now;
        this.onTime?.(rec.time);
      }
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  /** Sound levels and speed at `t`, and every clip playing together there (or resting on its picture there).
   *  `join`: a start lining up, the clips that can be heard first ("sound"), then everything ("all"). */
  private sync(t: number, join?: "sound" | "all"): void {
    const s = this.scene;
    if (!s) return;
    const speed = this.segs[indexAt(this.segs, t)]?.speed ?? 1;
    const heard = speed <= MAX_AUDIO_SPEED;
    const cam = s.cam;
    const used = new Set([s.rec.url, cam?.picture?.url, cam?.voiceUrl]);
    const hold = s.pieces.length === 1;
    /** Whether the camera has pictures (not just its first or last one, resting) at the recording's time `x`. */
    const camRuns = (x: number) => !!cam && cameraTimeAt(x, cam.offset, cam.duration, hold) != null && x >= cam.offset && x - cam.offset < cam.duration - 0.05;
    const play = this.running && (!this.starting || !!join);
    // The voice leads while the recording itself is silent and both are playing.
    const voice = cam?.voiceUrl ? this.clips.get(cam.voiceUrl) : undefined;
    const voiceLeads = play && heard && s.rec.gain <= 0 && !!voice && !voice.el.paused && !voice.el.seeking && camRuns(t);
    const at = voiceLeads ? voice!.el.currentTime + cam!.offset : t;
    for (const [url, c] of this.clips) {
      if (!used.has(url)) {
        c.pause();
        continue;
      }
      const isRec = url === s.rec.url;
      const gain = isRec ? s.rec.gain : url === cam?.voiceUrl ? 1 : 0;
      const audible = heard && gain > 0;
      c.el.muted = !audible;
      c.el.volume = gain > 0 ? gain : 1;
      const want = isRec ? at : cameraTimeAt(at, cam!.offset, cam!.duration, hold);
      if (want == null) {
        c.pause();
        continue;
      }
      if (!play || (!isRec && !camRuns(at))) {
        c.pause();
        // The recording is put in place by whoever moved the playhead.
        if (!isRec) c.seek(want);
        continue;
      }
      if (join === "sound" && !audible) continue;
      // A clip coming into its range mid-playback would start behind: everything starts again, together.
      if (!join && !isRec && !c.going) return this.startAt(at);
      const behind = want - c.el.currentTime;
      const leads = voiceLeads ? c === voice : isRec;
      if (leads) {
        if (c.el.playbackRate !== speed) c.el.playbackRate = speed;
        if (c.el.paused || !c.going) void c.play();
      } else if (c.el.paused || Math.abs(behind) > RESYNC_SEC * Math.max(1, speed)) {
        if (!c.el.seeking && Math.abs(behind) > 0.04) c.seek(want);
        c.el.playbackRate = speed;
        void c.play();
      } else {
        const rate = followRate(behind, speed, audible);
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
    // While a start is being lined up, the last frame stays: never the new screen beside the old camera.
    if (!s || (this.starting && this.ready)) return;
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
