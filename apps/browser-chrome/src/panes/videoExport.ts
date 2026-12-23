/**
 * Probing the clips, and the Video Studio's export: every frame drawn with videoDraw from frame-exact decoded
 * pictures, encoded as they come (WebCodecs through MediaBunny) with the sound mixed a second at a time. It waits on
 * the decoder and the encoder at each frame, so the page stays responsive throughout.
 */
import {
  ALL_FORMATS,
  AudioBufferSource,
  BlobSource,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  StreamTarget,
  VideoSampleSink,
  canEncodeVideo,
  type VideoSample,
} from "mediabunny";
import { SceneDrawer, type Picture, type Plates } from "./videoDraw.js";
import { cameraTimeAt, pieceAt, sceneFrames, type Scene } from "./videoScene.js";
import { Mixer, RATE, TrackReader, type Voice } from "./videoAudio.js";
import { BlobSink } from "./exportSink.js";

export interface ClipInfo {
  /** Display size (a stacked-alpha file shows at half its frame height). */
  w: number;
  h: number;
  duration: number;
  hasAudio: boolean;
  /** The original file, fetched once: the preview and the export read these bytes. */
  blob: Blob;
  objectUrl: string;
}

/** Fetch and probe a clip. `releaseClip(info)` when done with it. */
export async function probeClip(url: string, stacked: boolean): Promise<ClipInfo> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`clip ${res.status}`);
  const blob = await res.blob();
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const v = await input.getPrimaryVideoTrack();
    if (!v) throw new Error("no video track");
    const [duration, audio] = await Promise.all([v.computeDuration(), input.getPrimaryAudioTrack()]);
    return {
      w: v.displayWidth,
      h: stacked ? Math.floor(v.displayHeight / 2) : v.displayHeight,
      duration,
      hasAudio: !!audio,
      blob,
      objectUrl: URL.createObjectURL(blob),
    };
  } finally {
    input.dispose();
  }
}

export function releaseClip(info: ClipInfo): void {
  URL.revokeObjectURL(info.objectUrl);
}

/** Forward jumps longer than this restart the decoder at the target (from its key frame). */
const JUMP_RESTART_SEC = 1.5;

/** Hands out "the source frame displayed at time t", decoding in order. */
export class FrameCursor {
  private it: AsyncGenerator<VideoSample, void, unknown> | null = null;
  private cur: VideoSample | null = null;
  private next: VideoSample | null = null;

  constructor(
    private readonly sink: VideoSampleSink,
    private readonly firstTs: number,
  ) {}

  /** The sample showing at `t` (seconds, source time). Valid until the next call. */
  async at(t: number): Promise<VideoSample | null> {
    const target = Math.max(this.firstTs, t);
    const cur = this.cur;
    if (!cur || target < cur.timestamp - 1e-9 || target - cur.timestamp > JUMP_RESTART_SEC) {
      await this.close();
      this.it = this.sink.samples(target);
      this.cur = await this.pull();
      this.next = this.cur ? await this.pull() : null;
    }
    while (this.cur && this.next && this.next.timestamp <= target + 1e-9) {
      this.cur.close();
      this.cur = this.next;
      this.next = await this.pull();
    }
    return this.cur;
  }

  private async pull(): Promise<VideoSample | null> {
    const r = await this.it!.next();
    return r.done ? null : r.value;
  }

  async close(): Promise<void> {
    this.cur?.close();
    this.next?.close();
    this.cur = this.next = null;
    const it = this.it;
    this.it = null;
    await it?.return(undefined).catch(() => {});
  }
}

export interface ExportOptions {
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

/** Whether this engine can run the export (WebCodecs H.264 at this size). */
export async function canExport(w: number, h: number): Promise<boolean> {
  if (typeof VideoEncoder === "undefined" || typeof VideoDecoder === "undefined") return false;
  try {
    return await canEncodeVideo("avc", { width: w, height: h });
  } catch {
    return false;
  }
}

/** The AVC encoder runs on the GPU only up to a size (Apple's is about 4096×2304). Beyond it the browser quietly uses
 *  a software encoder, 5–10× slower. Returns the largest size with the same proportions that the hardware encoder
 *  accepts; the size itself when it already does, or when there is no hardware encoder at all. */
export async function fitEncodableSize(w: number, h: number): Promise<{ w: number; h: number }> {
  if (typeof VideoEncoder === "undefined") return { w, h };
  const hw = (ww: number, hh: number) => canEncodeVideo("avc", { width: ww, height: hh, hardwareAcceleration: "prefer-hardware" }).catch(() => false);
  if (await hw(w, h)) return { w, h };
  if (!(await hw(1280, 720))) return { w, h };
  const even = (n: number) => Math.max(2, Math.round(n) - (Math.round(n) % 2));
  let lo = 0.25;
  let hi = 1;
  for (let i = 0; i < 7; i++) {
    const mid = (lo + hi) / 2;
    if (await hw(even(w * mid), even(h * mid))) lo = mid;
    else hi = mid;
  }
  return { w: even(w * lo), h: even(h * lo) };
}

/** The clips a scene reads, opened: a frame source per picture, a sample source per sound. */
async function openScene(scene: Scene, blobOf: (url: string) => Blob) {
  const inputs: Input[] = [];
  const cursors: FrameCursor[] = [];
  const readers: TrackReader[] = [];
  const open = (url: string) => {
    const input = new Input({ source: new BlobSource(blobOf(url)), formats: ALL_FORMATS });
    inputs.push(input);
    return input;
  };
  const cursorFor = async (url: string) => {
    const track = await open(url).getPrimaryVideoTrack();
    if (!track) throw new Error("no video track");
    if (!(await track.canDecode())) throw new Error("this video can't be decoded here");
    const c = new FrameCursor(new VideoSampleSink(track), await track.getFirstTimestamp());
    cursors.push(c);
    return c;
  };
  const voices: Voice[] = [];
  const voiceFor = async (url: string, gain: number, offset: number) => {
    const track = await open(url).getPrimaryAudioTrack();
    if (!track) return;
    const reader = new TrackReader(track);
    readers.push(reader);
    voices.push({ reader, gain, offset, duration: await track.computeDuration() });
  };
  const rec = await cursorFor(scene.rec.url);
  const cam = scene.cam?.picture ? await cursorFor(scene.cam.picture.url) : null;
  if (scene.rec.gain > 0) await voiceFor(scene.rec.url, scene.rec.gain, 0);
  if (scene.cam?.voiceUrl) await voiceFor(scene.cam.voiceUrl, 1, scene.cam.offset);
  return {
    rec,
    cam,
    mixer: voices.length ? new Mixer(scene.pieces, voices) : null,
    close: async () => {
      await Promise.all([...cursors.map((c) => c.close()), ...readers.map((r) => r.close().catch(() => {}))]);
      inputs.forEach((i) => i.dispose());
    },
  };
}

/** Draws frame `f` of the output. */
async function drawAt(
  f: number,
  scene: Scene,
  o: Awaited<ReturnType<typeof openScene>>,
  drawer: SceneDrawer,
  ctx: CanvasRenderingContext2D,
  plates: Plates,
): Promise<void> {
  const tOut = f / scene.fps;
  const pc = pieceAt(scene.pieces, tOut)!;
  const t = Math.min(pc.b, pc.a + (tOut - pc.at) * pc.speed);
  // A quarter frame of slack against the rounding of container timestamps.
  const slack = 0.25 / scene.fps;
  const picture = (s: VideoSample | null): Picture | null => (s ? { src: s.toCanvasImageSource(), w: s.displayWidth, h: s.displayHeight } : null);
  const rec = await o.rec.at(t + slack);
  const camT = scene.cam ? cameraTimeAt(t, scene.cam.offset, scene.cam.duration, scene.pieces.length === 1) : null;
  const cam = o.cam && camT != null ? await o.cam.at(camT + slack) : null;
  drawer.draw(ctx, scene, plates, picture(rec), picture(cam), t, tOut);
}

function buffer(channels: [Float32Array, Float32Array]): AudioBuffer {
  const b = new AudioBuffer({ numberOfChannels: 2, length: channels[0].length, sampleRate: RATE });
  b.getChannelData(0).set(channels[0]);
  b.getChannelData(1).set(channels[1]);
  return b;
}

const aborted = () => new DOMException("Render aborted", "AbortError");

/** Render the scene to an MP4 (H.264 + AAC when there's sound), as fast as the machine allows. */
export async function exportScene(
  scene: Scene,
  plates: Plates,
  blobOf: (url: string) => Blob,
  opts: ExportOptions = {},
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = scene.width;
  canvas.height = scene.height;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const drawer = new SceneDrawer();
  const o = await openScene(scene, blobOf);
  const sink = new BlobSink();
  const output = new Output({
    // The index at the front, with room set aside for it from the frame count: nothing else has to be held back.
    format: new Mp4OutputFormat({ fastStart: "reserve" }),
    target: new StreamTarget(new WritableStream({ write: (c) => sink.write(c.data, c.position) }), { chunked: true }),
  });
  let done = false;
  try {
    const video = new CanvasSource(canvas, { codec: "avc", bitrate: QUALITY_HIGH });
    const frames = sceneFrames(scene.duration, scene.fps);
    const samples = Math.round((frames / scene.fps) * RATE);
    output.addVideoTrack(video, { frameRate: scene.fps, maximumPacketCount: frames + 16 });
    const audio = o.mixer ? new AudioBufferSource({ codec: "aac", bitrate: QUALITY_HIGH }) : null;
    // AAC packets carry 1024 samples each, plus the encoder's priming and flushing ones.
    if (audio) output.addAudioTrack(audio, { maximumPacketCount: Math.ceil(samples / 1024) + 16 });
    await output.start();
    let mixed = 0;
    for (let f = 0; f < frames; f++) {
      if (opts.signal?.aborted) throw aborted();
      // The sound stays just ahead of the picture, so neither piles up in the file writer.
      if (audio && f % scene.fps === 0 && mixed < samples) {
        const to = Math.min(samples, mixed + RATE);
        await audio.add(buffer(await o.mixer!.block(mixed, to)));
        mixed = to;
      }
      await drawAt(f, scene, o, drawer, ctx, plates);
      await video.add(f / scene.fps, 1 / scene.fps);
      opts.onProgress?.((f + 1) / frames);
    }
    if (audio && mixed < samples) await audio.add(buffer(await o.mixer!.block(mixed, samples)));
    await output.finalize();
    done = true;
    return sink.blob("video/mp4");
  } finally {
    if (!done) await output.cancel().catch(() => {});
    await o.close();
    drawer.dispose();
  }
}

/** For an engine with no WebCodecs H.264 encoder: the same frames and sound, recorded by MediaRecorder as they're
 *  played, in real time. */
export async function recordSceneRealtime(
  scene: Scene,
  plates: Plates,
  blobOf: (url: string) => Blob,
  mime: string,
  opts: ExportOptions = {},
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = scene.width;
  canvas.height = scene.height;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const drawer = new SceneDrawer();
  const o = await openScene(scene, blobOf);
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  const ac = o.mixer ? new AudioContext({ sampleRate: RATE }) : null;
  try {
    const dest = ac?.createMediaStreamDestination();
    dest?.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
    const rec = new MediaRecorder(stream, { mimeType: mime });
    const chunks: BlobPart[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    const stopped = new Promise<void>((res) => (rec.onstop = () => res()));
    const frames = sceneFrames(scene.duration, scene.fps);
    const samples = Math.round((frames / scene.fps) * RATE);
    let mixed = 0;
    await drawAt(0, scene, o, drawer, ctx, plates);
    rec.start(200);
    const t0 = performance.now();
    const at0 = (ac?.currentTime ?? 0) + 0.05;
    for (let f = 0; f < frames; f++) {
      if (opts.signal?.aborted) break;
      if (ac && f % scene.fps === 0 && mixed < samples) {
        const to = Math.min(samples, mixed + RATE);
        const src = ac.createBufferSource();
        src.buffer = buffer(await o.mixer!.block(mixed, to));
        src.connect(dest!);
        src.start(at0 + mixed / RATE);
        mixed = to;
      }
      await drawAt(f, scene, o, drawer, ctx, plates);
      const wait = t0 + (f * 1000) / scene.fps - performance.now();
      if (wait > 0) await new Promise((res) => setTimeout(res, wait));
      track.requestFrame();
      opts.onProgress?.((f + 1) / frames);
    }
    await new Promise((res) => setTimeout(res, 1000 / scene.fps));
    rec.stop();
    await stopped;
    if (opts.signal?.aborted) throw aborted();
    return new Blob(chunks, { type: mime.split(";")[0] });
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    void ac?.close().catch(() => {});
    await o.close();
    drawer.dispose();
  }
}
