/**
 * Reading the text in a picture (Tesseract, in a worker), to find what should be hidden. Its worker, engine and English
 * data are the "ocr" model bundle the Core downloads on first use and serves from `/models/ocr/…`.
 */
import type { Worker } from "tesseract.js";
import type { OcrLine } from "./sensitive.js";

let worker: Promise<Worker> | null = null;

async function getWorker(): Promise<Worker> {
  const { createWorker, OEM } = await import("tesseract.js");
  const base = `${location.origin}/models/ocr`;
  return createWorker("eng", OEM.LSTM_ONLY, {
    workerPath: `${base}/worker.min.js`,
    corePath: base,
    langPath: `${base}/lang`,
    gzip: true,
    cacheMethod: "none",
  });
}

/** The lines of text in `image`, with their words and boxes in the image's own pixels. */
export async function recognize(image: HTMLCanvasElement): Promise<OcrLine[]> {
  worker ??= getWorker();
  let w: Worker;
  try {
    w = await worker;
  } catch (e) {
    worker = null;
    throw e;
  }
  const { data } = await w.recognize(image, {}, { blocks: true });
  const lines: OcrLine[] = [];
  for (const b of data.blocks ?? [])
    for (const p of b.paragraphs ?? [])
      for (const l of p.lines ?? [])
        lines.push({ words: l.words.filter((x) => x.text.trim()).map((x) => ({ text: x.text.trim(), box: { ...x.bbox } })) });
  return lines;
}

