/**
 * The Video Studio's two VideoFlow renderers: the live preview (renderer-dom, in the stage) and the export
 * (renderer-browser: WebCodecs + MediaBunny, offline and frame-exact, audio mixed with an OfflineAudioContext).
 * Both run the scene from videoScene through our layer types (vfLayers).
 *
 * The renderers are subclassed only to keep them offline: our scene bakes its text into canvases, so VideoFlow never
 * needs a web font — and its default font loader would fetch Google Fonts.
 */
import { loadedMedia, type VideoJSON } from "@videoflow/core";
import BrowserRenderer, { RuntimeGroupLayer } from "@videoflow/renderer-browser";
import DomRenderer from "@videoflow/renderer-dom";
import { ALL_FORMATS, BlobSource, Input, canEncodeVideo } from "mediabunny";
import { installMelonLayers } from "./vfLayers.js";
export { deleteSceneCanvas, setSceneCanvas } from "./vfLayers.js";
import { sameShape } from "./videoScene.js";

class LocalBrowserRenderer extends BrowserRenderer {
  override async loadFont(): Promise<void> {}
}
class LocalDomRenderer extends DomRenderer {
  override async loadFont(): Promise<void> {}
}

export interface ExportOptions {
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

/** Whether this engine can run the VideoFlow export (WebCodecs H.264 at this size). */
export async function canExportWithVideoFlow(w: number, h: number): Promise<boolean> {
  if (typeof VideoEncoder === "undefined" || typeof VideoDecoder === "undefined") return false;
  try {
    return await canEncodeVideo("avc", { width: w, height: h });
  } catch {
    return false;
  }
}

/** Render the scene to an MP4 (H.264 + AAC when there's sound), as fast as the machine allows. */
export async function exportScene(json: VideoJSON, opts: ExportOptions = {}): Promise<Blob> {
  installMelonLayers();
  const r = new LocalBrowserRenderer(json);
  try {
    // Main-thread encode: MediaBunny's encoder backpressure paces frame production (the worker path queues every
    // frame bitmap with no limit). Encoding itself is hardware anyway.
    return await r.exportVideo({ signal: opts.signal, onProgress: opts.onProgress, worker: false });
  } finally {
    r.destroy();
  }
}

/** Fallback when the engine has no WebCodecs H.264 encoder: VideoFlow still draws every frame (same scene, same
 *  layers), and MediaRecorder encodes them as they're shown, in real time. */
export async function recordSceneRealtime(json: VideoJSON, mime: string, opts: ExportOptions = {}): Promise<Blob> {
  installMelonLayers();
  const r = new LocalBrowserRenderer(json);
  const out = document.createElement("canvas");
  out.width = json.width;
  out.height = json.height;
  const octx = out.getContext("2d")!;
  const stream = out.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  let ac: AudioContext | null = null;
  try {
    const n = Math.max(1, Math.round(json.duration * json.fps));
    octx.drawImage(await r.captureFrame(0), 0, 0);
    const audio = await r.renderAudio();
    let src: AudioBufferSourceNode | null = null;
    if (audio) {
      ac = new AudioContext();
      const dest = ac.createMediaStreamDestination();
      src = ac.createBufferSource();
      src.buffer = audio;
      src.connect(dest);
      for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);
    }
    const rec = new MediaRecorder(stream, { mimeType: mime });
    const chunks: BlobPart[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    const done = new Promise<void>((res) => (rec.onstop = () => res()));
    rec.start(200);
    src?.start();
    track.requestFrame();
    const t0 = performance.now();
    for (let f = 1; f < n; f++) {
      if (opts.signal?.aborted) break;
      const frame = await r.captureFrame(f);
      const wait = t0 + (f * 1000) / json.fps - performance.now();
      if (wait > 0) await new Promise((res) => setTimeout(res, wait));
      octx.drawImage(frame, 0, 0);
      track.requestFrame();
      opts.onProgress?.((f + 1) / n);
    }
    await new Promise((res) => setTimeout(res, 1000 / json.fps));
    rec.stop();
    await done;
    if (opts.signal?.aborted) throw new DOMException("Render aborted", "AbortError");
    return new Blob(chunks, { type: mime.split(";")[0] });
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    void ac?.close().catch(() => {});
    r.destroy();
  }
}

/** The live preview: a DomRenderer in `host`. `show()` applies a rebuilt scene IN PLACE when only layer settings
 *  changed (geometry, radius, camera, voice, canvases — our layers read their settings every frame) and reloads only
 *  when the project's size, length, fps or layer set changed. */
export class ScenePreview {
  readonly dom: DomRenderer;
  private loaded: VideoJSON | null = null;
  private loading: Promise<void> | null = null;

  constructor(host: HTMLElement) {
    installMelonLayers();
    this.dom = new LocalDomRenderer(host);
  }

  async show(json: VideoJSON): Promise<void> {
    if (this.loading) await this.loading.catch(() => {});
    const prev = this.loaded;
    const group = this.dom.layers[0];
    if (prev && group instanceof RuntimeGroupLayer && sameShape(prev, json)) {
      const next = json.layers[0]!.children ?? [];
      group.children.forEach((c, i) => {
        const n = next[i]!;
        c.json.settings = { ...c.json.settings, ...n.settings };
        c.json.properties = { ...n.properties };
      });
      this.loaded = json;
      await this.dom.renderFrame(Math.max(0, this.dom.currentFrame), true);
      return;
    }
    this.loaded = json;
    // VideoFlow keeps (and mutates) the JSON it's given: hand it a copy.
    this.loading = this.dom.loadVideo(structuredClone(json));
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
  }

  destroy(): void {
    this.dom.destroy();
    this.loaded = null;
  }
}

export interface ClipInfo {
  /** Display size (a stacked-alpha file shows at half its frame height). */
  w: number;
  h: number;
  duration: number;
  hasAudio: boolean;
  /** The original file (shared with the layers through VideoFlow's media cache — fetched once). */
  blob: Blob;
  objectUrl: string;
}

/** Fetch (into VideoFlow's media cache) and probe a clip. The caller holds the cache reference until
 *  `releaseClip(url)`, so the preview, its reloads and the export all reuse the same bytes. */
export async function probeClip(url: string, stacked: boolean): Promise<ClipInfo> {
  const entry = await loadedMedia.acquire(url);
  const input = new Input({ source: new BlobSource(entry.blob), formats: ALL_FORMATS });
  try {
    const v = await input.getPrimaryVideoTrack();
    if (!v) throw new Error("no video track");
    const [duration, audio] = await Promise.all([v.computeDuration(), input.getPrimaryAudioTrack()]);
    return {
      w: v.displayWidth,
      h: stacked ? Math.floor(v.displayHeight / 2) : v.displayHeight,
      duration,
      hasAudio: !!audio,
      blob: entry.blob,
      objectUrl: entry.objectUrl,
    };
  } catch (e) {
    loadedMedia.release(url);
    throw e;
  } finally {
    input.dispose();
  }
}
export function releaseClip(url: string): void {
  loadedMedia.release(url);
}
