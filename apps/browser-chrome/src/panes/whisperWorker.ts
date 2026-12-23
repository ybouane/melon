/// <reference lib="webworker" />
/**
 * Speech to text, off the page's thread: Whisper (base, 8-bit) through transformers.js on the ONNX runtime's wasm.
 * Its files are the "whisper-base" bundle the Core downloads on first use and serves at `/models/whisper-base/…`.
 */
import type { AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";

export interface WhisperWord {
  text: string;
  t0: number;
  t1: number;
}
export type ToWorker = { type: "run"; origin: string; audio: Float32Array; language: string | null };
export type FromWorker =
  | { type: "ready" }
  | { type: "status"; text: string }
  | { type: "progress"; done: number; total: number }
  | { type: "done"; words: WhisperWord[]; language: string | null }
  | { type: "error"; message: string };

const say = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
let pipe: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

async function load(origin: string): Promise<AutomaticSpeechRecognitionPipeline> {
  const tf = await import("@huggingface/transformers");
  // The Core's /models route plays the part of the model hub. The library only fetches http(s) URLs itself, and the
  // page's own scheme (melon://) isn't one, so every file is handed over through a custom "cache" that fetches it.
  const host = `${origin}/models/`;
  tf.env.allowRemoteModels = true;
  tf.env.allowLocalModels = false;
  tf.env.remoteHost = host;
  tf.env.remotePathTemplate = "{model}/";
  tf.env.useBrowserCache = false;
  tf.env.useCustomCache = true;
  tf.env.customCache = {
    match: async (key: string) => {
      if (!key.startsWith(host)) return undefined;
      const r = await fetch(key);
      return r.ok ? r : undefined;
    },
    put: async () => {},
  };
  const wasm = tf.env.backends.onnx.wasm!;
  wasm.wasmPaths = { mjs: `${origin}/models/whisper-base/ort/ort-wasm-simd-threaded.mjs`, wasm: `${origin}/models/whisper-base/ort/ort-wasm-simd-threaded.wasm` };
  wasm.numThreads = 1;
  return (await tf.pipeline("automatic-speech-recognition", "whisper-base", { dtype: "q8", device: "wasm" })) as AutomaticSpeechRecognitionPipeline;
}

self.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  if (m.type !== "run") return;
  try {
    say({ type: "status", text: "Loading the speech model…" });
    pipe ??= load(m.origin);
    const p = await pipe.catch((e) => {
      pipe = null;
      throw e;
    });
    say({ type: "status", text: "Listening…" });
    // The sound is read in 30-second windows that overlap by 5 on each side, one generation each: the library ends the
    // "streamer" after every one, which is the progress there is to report.
    const total = m.audio.length <= 30 * 16000 ? 1 : Math.ceil((m.audio.length / 16000 - 30) / 20) + 1;
    let done = 0;
    const streamer = { put: () => {}, end: () => say({ type: "progress", done: Math.min(total, ++done), total }) };
    const out = (await p(m.audio, {
      return_timestamps: "word",
      chunk_length_s: 30,
      stride_length_s: 5,
      ...(m.language ? { language: m.language, task: "transcribe" } : {}),
      streamer,
    } as never)) as { chunks?: { text: string; timestamp: [number, number | null] }[] };
    const words: WhisperWord[] = [];
    for (const c of out.chunks ?? []) {
      const text = c.text.trim();
      if (!text) continue;
      const t0 = c.timestamp[0] ?? 0;
      words.push({ text, t0, t1: c.timestamp[1] ?? t0 + 0.3 });
    }
    say({ type: "done", words, language: m.language });
  } catch (e) {
    say({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
};
