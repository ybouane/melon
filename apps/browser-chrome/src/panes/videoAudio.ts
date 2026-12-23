/**
 * The export's sound, made a second at a time: each source is read in order from its file, stretched to its piece's
 * speed (pitch kept) and added to the output block. Memory stays flat however long the recording is.
 */
import { AudioBufferSink, type InputAudioTrack, type WrappedAudioBuffer } from "mediabunny";
import { stretchChannels } from "./audioStretch.js";
import { MAX_AUDIO_SPEED, type Piece } from "./videoScene.js";

export const RATE = 48000;
const FADE = Math.round(0.004 * RATE);
/** Overlap between two blocks of a stretched piece, crossfaded so the block boundary can't be heard. */
const XFADE_SEC = 0.03;

/** Reads a track's samples for spans of its own time, mostly forwards. Silence where it has none. */
export class TrackReader {
  private sink: AudioBufferSink;
  private it: AsyncGenerator<WrappedAudioBuffer, void, unknown> | null = null;
  private held: WrappedAudioBuffer[] = [];
  private from = 0;

  constructor(track: InputAudioTrack) {
    this.sink = new AudioBufferSink(track);
  }

  /** Stereo samples of `a`…`b` seconds, at the track's rate. */
  async read(a: number, b: number): Promise<{ channels: [Float32Array, Float32Array]; rate: number }> {
    if (!this.it || a < this.from - 1e-6 || a > (this.held[this.held.length - 1]?.timestamp ?? a) + 2) {
      await this.close();
      // A little early: the decoder needs a moment before its samples are right.
      this.it = this.sink.buffers(Math.max(0, a - 0.1));
    }
    this.from = a;
    this.held = this.held.filter((w) => w.timestamp + w.duration > a);
    while (!this.held.length || this.held[this.held.length - 1]!.timestamp + this.held[this.held.length - 1]!.duration < b) {
      const r = await this.it!.next();
      if (r.done) break;
      if (r.value.timestamp + r.value.duration > a) this.held.push(r.value);
    }
    const rate = this.held[0]?.buffer.sampleRate ?? RATE;
    const n = Math.max(0, Math.round((b - a) * rate));
    const out: [Float32Array, Float32Array] = [new Float32Array(n), new Float32Array(n)];
    for (const w of this.held) {
      const at = Math.round((w.timestamp - a) * rate);
      const skip = Math.max(0, -at);
      const count = Math.min(w.buffer.length - skip, n - Math.max(0, at));
      if (count <= 0) continue;
      for (let c = 0; c < 2; c++) {
        const src = w.buffer.getChannelData(Math.min(c, w.buffer.numberOfChannels - 1));
        out[c]!.set(src.subarray(skip, skip + count), Math.max(0, at));
      }
    }
    return { channels: out, rate };
  }

  async close(): Promise<void> {
    const it = this.it;
    this.it = null;
    this.held = [];
    await it?.return(undefined);
  }
}

/** Linear resample to `n` samples. */
export function resize(src: Float32Array, n: number): Float32Array {
  if (src.length === n) return src;
  const out = new Float32Array(n);
  if (!src.length) return out;
  const step = src.length / n;
  for (let i = 0; i < n; i++) {
    const x = i * step;
    const j = Math.floor(x);
    const f = x - j;
    out[i] = src[j]! * (1 - f) + src[Math.min(j + 1, src.length - 1)]! * f;
  }
  return out;
}

export interface Voice {
  reader: { read: TrackReader["read"] };
  gain: number;
  /** The file's time at recording time t is `t - offset`; it has sound from 0 to `duration`. */
  offset: number;
  duration: number;
}

/** Mixes the sound of `pieces` for any output span, asked for in order. */
export class Mixer {
  private tails = new Map<string, Float32Array[]>();

  constructor(
    private readonly pieces: Piece[],
    private readonly voices: Voice[],
  ) {}

  /** Stereo output samples `from`…`to` (sample numbers at `RATE`). */
  async block(from: number, to: number): Promise<[Float32Array, Float32Array]> {
    const out: [Float32Array, Float32Array] = [new Float32Array(to - from), new Float32Array(to - from)];
    for (let p = 0; p < this.pieces.length; p++) {
      const pc = this.pieces[p]!;
      const start = Math.round(pc.at * RATE);
      const end = Math.round((pc.at + (pc.b - pc.a) / pc.speed) * RATE);
      const lo = Math.max(from, start);
      const hi = Math.min(to, end);
      if (hi <= lo || pc.speed > MAX_AUDIO_SPEED) continue;
      const stretched = Math.abs(pc.speed - 1) > 1e-3;
      const extra = stretched && hi < end ? Math.min(end - hi, Math.round(XFADE_SEC * RATE)) : 0;
      for (let v = 0; v < this.voices.length; v++) {
        const voice = this.voices[v]!;
        // The stretch of the file this needs, and where its first sample lands in the output.
        const a = pc.a + ((lo - start) / RATE) * pc.speed - voice.offset;
        const b = pc.a + ((hi + extra - start) / RATE) * pc.speed - voice.offset;
        const ca = Math.max(0, a);
        const cb = Math.min(voice.duration, b);
        const key = `${p}:${v}`;
        const tail = this.tails.get(key);
        this.tails.delete(key);
        if (cb <= ca) continue;
        const read = await voice.reader.read(ca, cb);
        const n = Math.round(((cb - ca) / pc.speed) * RATE);
        if (n <= 0) continue;
        let chans: Float32Array[] = read.channels;
        if (stretched) chans = await stretchChannels(chans, read.rate, pc.speed);
        chans = chans.map((c) => resize(c, n));
        const at = lo + Math.round(((ca - a) / pc.speed) * RATE);
        for (let c = 0; c < 2; c++) {
          const s = chans[c]!;
          const o = out[c]!;
          for (let i = 0; i < n && at + i < hi; i++) {
            const k = at + i;
            // Short fades at the piece's own edges (no click at a cut).
            const edge = Math.min(1, (k - start) / FADE, (end - k) / FADE);
            let x = s[i]!;
            const prev = tail?.[c];
            if (prev && i < prev.length) x = prev[i]! + (x - prev[i]!) * (i / prev.length);
            o[k - from]! += x * voice.gain * Math.max(0, edge);
          }
        }
        if (extra) this.tails.set(key, chans.map((c) => c.slice(Math.max(0, hi - at))));
      }
    }
    return out;
  }
}
