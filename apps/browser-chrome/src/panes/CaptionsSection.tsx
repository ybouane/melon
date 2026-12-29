import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon, Segmented, Slider, TextButton } from "@melon/ui";
import { useOptionalClient } from "@melon/client";
import { Row, Section } from "./studioUi.js";
import { ensureModel, fmtBytes, type ModelCaller } from "./modelHost.js";
import { holdBusy } from "./busy.js";
import { groupWords, retext, textOf, type CapWord, type Caption } from "./captions.js";
import { CAPTION_ACCENTS, CAPTION_STYLES, drawCaption, type CaptionLook, type CaptionSize, type CaptionStyleId } from "./captionStyles.js";
import { t as tr } from "@melon/i18n";

export type CaptionSource = "mic" | "system";

const LINES_KEY = "melon.studio.captionLines";
const readLines = (): number => {
  try {
    return localStorage.getItem(LINES_KEY) === "2" ? 2 : 1;
  } catch {
    return 1;
  }
};

/** A few words, the second one being said, drawn in one style. */
function StyleTile(props: { style: CaptionStyleId; look: CaptionLook; on: boolean; label: string; note: string; onPick: () => void }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 120;
    const h = cv.clientHeight || 56;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const g = cv.getContext("2d")!;
    g.scale(dpr, dpr);
    g.fillStyle = "#2b2f3a";
    g.fillRect(0, 0, w, h);
    const grad = g.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, "#4b5568");
    grad.addColorStop(1, "#1f2430");
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
    const words: CapWord[] = [
      { text: tr("Hello"), t0: 0, t1: 1 },
      { text: "there", t0: 1, t1: 2 },
      { text: "world", t0: 2, t1: 3 },
    ];
    // The preview is a mock "screen" 3.4× the tile's height, scaled down.
    const k = h / 54;
    g.save();
    g.scale(k, k);
    drawCaption(g, w / k, 54 / 0.9, { id: "p", t0: 0, t1: 9, words }, 1.5, { ...props.look, style: props.style, size: "m", place: "middle", maxChars: 30, x: undefined, y: undefined });
    g.restore();
  }, [props.style, props.look.accent]);
  return (
    <button className={`vx-cap-tile${props.on ? " on" : ""}`} onClick={props.onPick} title={props.note} aria-pressed={props.on}>
      <canvas ref={ref} />
      <span>{props.label}</span>
    </button>
  );
}

/**
 * The "Captions" section: make captions from the recording's sound (Whisper, downloaded the first time), choose how
 * they look and how long they run, fix the words, and save them as an .srt.
 */
export function CaptionsSection(props: {
  caps: Caption[];
  setCaps: (c: Caption[]) => void;
  look: CaptionLook;
  setLook: (l: CaptionLook) => void;
  hasMic: boolean;
  hasSystem: boolean;
  /** The file holding that sound and how many seconds into the recording it starts. */
  sourceOf: (s: CaptionSource) => { url: string; offset: number } | null;
  /** The playhead, in the recording's seconds. */
  now: number;
  onSeek: (t: number) => void;
  /** The .srt text for the current captions as exported. */
  srt: () => string;
}): ReactNode {
  const { caps, look } = props;
  const client = useOptionalClient();
  const [source, setSource] = useState<CaptionSource>(props.hasMic ? "mic" : "system");
  const [lines, setLinesState] = useState<number>(readLines);
  const [busy, setBusy] = useState<string | null>(null);
  const [pct, setPct] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    if (source === "mic" && !props.hasMic && props.hasSystem) setSource("system");
  }, [props.hasMic, props.hasSystem, source]);

  const regroup = (maxChars: number, maxLines: number) => {
    if (!caps.length) return;
    props.setCaps(groupWords(caps.flatMap((c) => c.words), maxChars, maxLines));
  };
  const setChars = (n: number) => {
    props.setLook({ ...look, maxChars: n });
    regroup(n, lines);
  };
  const setLines = (n: number) => {
    setLinesState(n);
    try {
      localStorage.setItem(LINES_KEY, String(n));
    } catch {
      /* this session only */
    }
    regroup(look.maxChars, n);
  };

  // The caption under the playhead is marked, and kept in view while the video plays.
  const current = caps.find((c) => props.now >= c.t0 && props.now < c.t1)?.id ?? null;
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(".vx-cap.on");
    if (!list || !row || list.contains(document.activeElement)) return;
    // Only the list scrolls (scrollIntoView would move the whole side panel).
    const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (top < 0 || top + row.offsetHeight > list.clientHeight) list.scrollTop += top - (list.clientHeight - row.offsetHeight) / 2;
  }, [current]);
  /** When the listening started (ms), to say how long is left. */
  const [since, setSince] = useState(0);
  const left = since && pct ? Math.ceil(((Date.now() - since) / 1000) * (1 / pct - 1)) : 0;

  const generate = async () => {
    const src = props.sourceOf(source);
    if (!src) return;
    const ac = new AbortController();
    abort.current = ac;
    setNote(null);
    setPct(null);
    setBusy(tr("Getting ready…"));
    setSince(0);
    const release = holdBusy();
    try {
      await ensureModel(
        client as unknown as ModelCaller | null,
        "whisper-base",
        (s) => {
          if (s.state === "downloading") {
            setBusy(tr("Downloading the speech model ({value}, once)…", { value: fmtBytes(s.total) }));
            setPct(s.total ? s.received / s.total : null);
          }
        },
        ac.signal,
      );
      setBusy(tr("Reading the sound…"));
      setPct(null);
      const { audioOf, hasSpeechLevel, transcribe } = await import("./transcribe.js");
      const blob = await (await fetch(src.url)).blob();
      const audio = await audioOf(blob);
      if (!audio || !hasSpeechLevel(audio)) {
        setNote(tr("No speech found in that sound."));
        return;
      }
      setSince(Date.now());
      const words = await transcribe(audio, {
        signal: ac.signal,
        onStatus: (s) => {
          setBusy(s);
          setPct(null);
        },
        onProgress: (d, t) => {
          // The last window is read: the words are still being timed, for a moment there's nothing to count.
          if (d >= t) setBusy(tr("Finishing…"));
          setPct(t && d < t ? d / t : null);
        },
      });
      if (!words.length) {
        setNote(tr("No speech found in that sound."));
        return;
      }
      props.setCaps(groupWords(words.map((w) => ({ ...w, t0: w.t0 + src.offset, t1: w.t1 + src.offset })), look.maxChars, lines));
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setNote(e instanceof Error ? e.message : tr("Couldn't make captions."));
    } finally {
      release();
      setBusy(null);
      setPct(null);
      abort.current = null;
    }
  };

  const saveSrt = () => {
    const url = URL.createObjectURL(new Blob([props.srt()], { type: "application/x-subrip" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "Melon Captions.srt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  const canMake = props.hasMic || props.hasSystem;
  return (
    <Section title={tr("Captions")}>
      <div className="sx-stack">
        {!caps.length && (
          <>
            {props.hasMic && props.hasSystem && (
              <Row label={tr("Listen to")}>
                <Segmented<CaptionSource>
                  options={[
                    { value: "mic", label: tr("Microphone") },
                    { value: "system", label: tr("Computer") },
                  ]}
                  value={source}
                  onChange={setSource}
                />
              </Row>
            )}
            {busy ? (
              <>
                <div className="vx-trimnote">
                  {busy}
                  {pct != null ? ` ${Math.round(pct * 100)}%` : ""}
                  {pct != null && pct < 1 && left > 0 ? ` · ${tr("about {time} left", { time: left < 60 ? tr("{count} s", { count: left }) : tr("{count} min", { count: Math.ceil(left / 60) }) })}` : ""}
                </div>
                <div className={`vx-progress${pct == null ? " any" : ""}`} role="progressbar" aria-label={busy} aria-valuenow={pct == null ? undefined : Math.round(pct * 100)}>
                  <i style={pct == null ? undefined : { width: `${pct * 100}%` }} />
                </div>
                <TextButton onClick={() => abort.current?.abort()}>{tr("Cancel")}</TextButton>
              </>
            ) : canMake ? (
              <TextButton variant="primary" onClick={() => void generate()} title={tr("Writes what is said, on this Mac")}>
                <Icon name="captions" size={14} />{" "}{tr("Generate captions")}</TextButton>
            ) : (
              <div className="vx-trimnote">{tr("This recording has no sound to caption.")}</div>
            )}
            {!busy && canMake && <div className="vx-trimnote">{tr("Runs on this Mac. The speech model (about 80 MB) downloads the first time.")}</div>}
            {note && <div className="vx-trimnote">{note}</div>}
          </>
        )}
        {caps.length > 0 && (
          <>
            <div className="vx-cap-tiles">
              {CAPTION_STYLES.map((s) => (
                <StyleTile key={s.value} style={s.value} look={look} on={look.style === s.value} label={s.label} note={s.note} onPick={() => props.setLook({ ...look, style: s.value })} />
              ))}
            </div>
            <Row label={tr("Letters per line")} value={String(look.maxChars)}>
              <Slider value={look.maxChars} min={12} max={48} onChange={setChars} />
            </Row>
            <Row label={tr("Lines")}>
              <Segmented<"1" | "2">
                options={[
                  { value: "1", label: "1" },
                  { value: "2", label: "2" },
                ]}
                value={String(lines) as "1" | "2"}
                onChange={(v) => setLines(Number(v))}
              />
            </Row>
            <Row label={tr("Size")}>
              <Segmented<CaptionSize>
                options={[
                  { value: "s", label: "S" },
                  { value: "m", label: "M" },
                  { value: "l", label: "L" },
                ]}
                value={look.size}
                onChange={(size) => props.setLook({ ...look, size })}
              />
            </Row>
            <Row label={tr("Position")}>
              <div className="vx-cap-pos">
                <span>{tr("Drag the captions on the video")}</span>
                <button className="mln-btn" disabled={look.x === undefined} onClick={() => props.setLook({ ...look, x: undefined, y: undefined })}>{tr("Reset")}</button>
              </div>
            </Row>
            {look.style !== "clean" && look.style !== "minimal" && (
              <Row label={tr("Colour")}>
                <div className="vx-cap-swatches">
                  {CAPTION_ACCENTS.map((c) => (
                    <button key={c} className={`vx-cap-sw${look.accent === c ? " on" : ""}`} style={{ background: c }} aria-label={c} onClick={() => props.setLook({ ...look, accent: c })} />
                  ))}
                </div>
              </Row>
            )}
            <div className="vx-caps" role="list" ref={listRef}>
              {caps.map((c) => (
                <div key={c.id} className={`vx-cap${c.id === current ? " on" : ""}`} role="listitem" aria-current={c.id === current || undefined}>
                  <button className="vx-cap-t" onClick={() => props.onSeek(c.t0)} title={tr("Go to this caption")}>
                    {fmt(c.t0)}
                  </button>
                  <input
                    className="vx-cap-in"
                    defaultValue={textOf(c)}
                    key={`${c.id}:${textOf(c)}`}
                    aria-label={tr("Caption text")}
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v === textOf(c)) return;
                      props.setCaps(v ? caps.map((x) => (x.id === c.id ? retext(x, v) : x)) : caps.filter((x) => x.id !== c.id));
                    }}
                    onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                  />
                  <button className="vx-hide-x" aria-label={tr("Remove caption")} title={tr("Remove")} onClick={() => props.setCaps(caps.filter((x) => x.id !== c.id))}>
                    <Icon name="close" size={12} />
                  </button>
                </div>
              ))}
            </div>
            <div className="vx-cap-actions">
              <TextButton onClick={saveSrt}>{tr("Save .srt")}</TextButton>
              <TextButton onClick={() => props.setCaps([])}>{tr("Remove captions")}</TextButton>
            </div>
          </>
        )}
      </div>
    </Section>
  );
}

function fmt(t: number): string {
  const s = Math.max(0, Math.round(t));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
