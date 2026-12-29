/**
 * The Video Studio timeline. It always shows the WHOLE recording: cut pieces stay on it (hatched) and are simply not
 * exported; every piece has its own speed. Split at the playhead (S), click a piece to pick its speed or cut it
 * (Delete), drag the two outer handles to trim, zoom in to work on a long recording (⌘-scroll, pinch, the slider).
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "@melon/ui";
import { indexAt, SPEEDS, MAX_SPEED, MIN_SPEED, trimBounds, type Seg } from "./videoSegments.js";
import { t as tr } from "@melon/i18n";

export function fmtMs(t: number): string {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const cs = Math.floor((t * 100) % 100);
  return `${m}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}
export const fmtShort = (t: number): string => {
  t = Math.round(Math.max(0, t) * 10) / 10; // rounded first: 59.96 s is 1:00, not 0:60.0
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s < 10 ? "0" : ""}${s.toFixed(Math.abs(s - Math.round(s)) > 0.05 ? 1 : 0)}`;
};
export const fmtSpeed = (s: number): string => `${Number.isInteger(s) ? s : +s.toFixed(2)}×`;

const MAX_ZOOM = 40;
/** How close (px) the playhead has to get to snap to a piece edge, and to the edge of a cut piece. */
const MAGNET_PX = 8;
const MAGNET_CUT_PX = 18;
/** The track's inner height (56px less its border). */
const TRACK_H = 54;
const trackPxForSlots = (viewW: number, zoom: number): number => viewW * zoom;
const TICK_STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

export interface TimelineProps {
  duration: number;
  /** The playhead, in source seconds. */
  cur: number;
  segs: Seg[];
  /** A time inside the picked piece, or null. */
  selT: number | null;
  playing: boolean;
  filmstrip: string | null;
  /** The strip holds this many frames side by side, each `filmAspect` (width / height) wide. */
  filmCount?: number;
  filmAspect?: number;
  disabled?: boolean;
  /** Seconds the whole edit lasts, as exported. */
  outDuration: number;
  onTogglePlay: () => void;
  onSeek: (t: number) => void;
  onSelect: (t: number | null) => void;
  onTrimStart: (t: number) => void;
  onTrimEnd: (t: number) => void;
  onSplit: () => void;
  onSpeed: (i: number, speed: number) => void;
  onCut: (i: number, cut: boolean) => void;
  /** Hidden areas: each shows as a bar under the track, over the time it hides. */
  hides?: { id: string; t0: number; t1: number; label: string }[];
  hideSel?: string | null;
  onHideSelect?: (id: string | null) => void;
  onHideSpan?: (id: string, t0: number, t1: number) => void;
}

/** The speed of the picked piece: a button showing it, with the usual speeds and a typed one in a menu. */
function SpeedMenu({ speed, onPick }: { speed: number; onPick: (v: number) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const standard = SPEEDS.some((s) => Math.abs(s - speed) < 1e-6);
  const commit = () => {
    const v = Number(text);
    if (text.trim() && v >= MIN_SPEED && v <= MAX_SPEED) {
      onPick(v);
      setOpen(false);
    }
  };
  return (
    <div className="vid-speedmenu" ref={box}>
      <button className="vid-tool" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} title={tr("Playback speed of this part")}>
        <Icon name="gauge" size={14} /> {fmtSpeed(speed)} <Icon name="chevron-down" size={12} />
      </button>
      {open && (
        <div className="vid-speedpop" role="menu">
          {SPEEDS.map((s) => (
            <button
              key={s}
              role="menuitemradio"
              aria-checked={Math.abs(speed - s) < 1e-6}
              className={`vid-speeditem${Math.abs(speed - s) < 1e-6 ? " on" : ""}`}
              onClick={() => {
                onPick(s);
                setOpen(false);
              }}
            >
              <span>{fmtSpeed(s)}</span>
              {s === 1 && <small>{tr("Normal")}</small>}
            </button>
          ))}
          <div className={`vid-speedcustom${standard ? "" : " on"}`}>
            <input
              type="number"
              min={MIN_SPEED}
              max={MAX_SPEED}
              step={0.25}
              placeholder={standard ? tr("Custom") : String(+speed.toFixed(2))}
              value={text}
              aria-label={tr("Custom speed")}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && commit()}
            />
            <button className="vid-tool" onClick={commit} disabled={!text.trim()}>{tr("Set")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

export function Timeline(p: TimelineProps): ReactNode {
  const { duration, cur, segs, selT, playing, disabled } = p;
  const scroller = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<null | "start" | "end" | "scrub">(null);
  const [zoom, setZoom] = useState(1);
  const [viewW, setViewW] = useState(600);
  const dur = duration || 1;
  const pct = (t: number) => `${Math.max(0, Math.min(100, (t / dur) * 100))}%`;
  const [tStart, tEnd] = trimBounds(segs);
  const selIndex = selT == null ? -1 : indexAt(segs, selT);
  const sel = selIndex >= 0 ? segs[selIndex] : undefined;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    setViewW(el.clientWidth);
    const ro = new ResizeObserver(() => setViewW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const timeAt = (clientX: number): number => {
    const r = trackRef.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * dur;
  };

  // Zoom around a point of the view (keeps the time under it where it was).
  const zoomTo = (next: number, anchorX?: number) => {
    const el = scroller.current;
    const z = Math.min(MAX_ZOOM, Math.max(1, next));
    if (!el) return setZoom(z);
    const ax = anchorX ?? el.clientWidth / 2;
    const frac = (el.scrollLeft + ax) / (el.clientWidth * zoom);
    setZoom(z);
    requestAnimationFrame(() => {
      el.scrollLeft = Math.max(0, frac * el.clientWidth * z - ax);
    });
  };
  const onWheel = (e: React.WheelEvent) => {
    const el = scroller.current;
    if (!el) return;
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      zoomTo(zoom * Math.exp(-e.deltaY * 0.01), e.clientX - el.getBoundingClientRect().left);
    } else if (zoom > 1 && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY;
    }
  };
  // preventDefault on a React wheel handler is passive: attach natively so ⌘-scroll doesn't zoom the page.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const stop = (e: WheelEvent) => (e.metaKey || e.ctrlKey) && e.preventDefault();
    el.addEventListener("wheel", stop, { passive: false });
    return () => el.removeEventListener("wheel", stop);
  }, []);

  // Follow the playhead while it plays in a zoomed view.
  useEffect(() => {
    const el = scroller.current;
    if (!el || zoom <= 1 || !playing) return;
    const x = (cur / dur) * el.clientWidth * zoom;
    if (x < el.scrollLeft + 24 || x > el.scrollLeft + el.clientWidth - 24) el.scrollLeft = Math.max(0, x - el.clientWidth * 0.2);
  }, [cur, zoom, playing, dur]);

  const apply = (mode: "start" | "end" | "scrub", t: number) => {
    if (mode === "start") p.onTrimStart(t);
    else if (mode === "end") p.onTrimEnd(t);
    else p.onSeek(magnet(Math.min(Math.max(t, 0), dur)));
  };
  // The playhead sticks to where pieces start and end, and a little more to the edges of a cut piece.
  const magnet = (t: number): number => {
    const pps = (viewW * zoom) / dur; // pixels per second
    let best = t;
    let bestD = Infinity;
    const consider = (at: number, reachPx: number) => {
      const d = Math.abs(t - at) * pps;
      if (d <= reachPx && d < bestD) {
        best = at;
        bestD = d;
      }
    };
    consider(0, MAGNET_PX);
    consider(dur, MAGNET_PX);
    segs.forEach((s, i) => {
      consider(s.a, s.cut || segs[i - 1]?.cut ? MAGNET_CUT_PX : MAGNET_PX);
      consider(s.b, s.cut || segs[i + 1]?.cut ? MAGNET_CUT_PX : MAGNET_PX);
    });
    return best;
  };
  const down = (mode: "start" | "end" | "scrub", pick?: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = mode;
    if (pick !== undefined) p.onSelect(pick);
    apply(mode, timeAt(e.clientX));
  };
  const onMove = (e: React.PointerEvent) => {
    if (dragRef.current) apply(dragRef.current, timeAt(e.clientX));
  };
  const onUp = () => {
    dragRef.current = null;
    laneDrag.current = null;
  };
  // Hidden-area bars: drag an end to change when it hides, or the middle to slide it.
  const laneDrag = useRef<null | { id: string; mode: "s" | "e" | "m"; from: number; t0: number; t1: number }>(null);
  const laneDown = (id: string, mode: "s" | "e" | "m", t0: number, t1: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    p.onHideSelect?.(id);
    laneDrag.current = { id, mode, from: timeAt(e.clientX), t0, t1 };
  };
  const laneMove = (e: React.PointerEvent) => {
    const d = laneDrag.current;
    if (!d || !p.onHideSpan) return;
    const t = timeAt(e.clientX);
    const MIN = 0.2;
    if (d.mode === "s") p.onHideSpan(d.id, Math.min(t, d.t1 - MIN), d.t1);
    else if (d.mode === "e") p.onHideSpan(d.id, d.t0, Math.max(t, d.t0 + MIN));
    else {
      const len = d.t1 - d.t0;
      const a = Math.min(Math.max(0, d.t0 + (t - d.from)), dur - len);
      p.onHideSpan(d.id, a, a + len);
    }
  };

  // Thumbnails keep their shape: as many fit side by side as the (zoomed) track is wide, each the nearest sampled frame.
  const filmN = Math.max(1, p.filmCount ?? 1);
  const slotW = Math.max(16, Math.round(TRACK_H * (p.filmAspect ?? 16 / 9)));
  const slots = p.filmstrip ? Math.min(600, Math.ceil(trackPxForSlots(viewW, zoom) / slotW)) : 0;

  // Ruler: ticks at a step that keeps them ~70px apart.
  const trackPx = viewW * zoom;
  const step = TICK_STEPS.find((s) => (s / dur) * trackPx >= 70) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
  const ticks: number[] = [];
  for (let t = 0; t < dur && ticks.length < 400; t += step) ticks.push(t);

  return (
    <div className="vid-timeline" aria-disabled={disabled || undefined}>
      <div className="vid-bar">
        <button className="vid-play" onClick={p.onTogglePlay} title={playing ? tr("Pause (Space)") : tr("Play (Space)")} disabled={disabled}>
          <Icon name={playing ? "stop" : "play"} filled size={14} />
        </button>
        <span className="vid-tc">
          {fmtMs(cur)}
          <span className="vid-tc-dim"> / {fmtMs(dur)}</span>
        </span>
        <button className="vid-tool" onClick={p.onSplit} title={tr("Split at the playhead (S)")} disabled={disabled}>
          <Icon name="scissors" size={14} />{" "}{tr("Split")}</button>
        {sel ? (
          <div className="vid-segbar" role="group" aria-label={tr("Selected piece")}>
            <span className="vid-seglabel">
              {fmtShort(sel.a)} – {fmtShort(sel.b)}
            </span>
            {!sel.cut && (
              <SpeedMenu speed={sel.speed} onPick={(v) => p.onSpeed(selIndex, v)} />
            )}
            <button
              className={`vid-tool${sel.cut ? "" : " danger"}`}
              onClick={() => p.onCut(selIndex, !sel.cut)}
              title={sel.cut ? tr("Put this part back in the video") : tr("Cut this part out of the video (Delete)")}
            >
              <Icon name={sel.cut ? "undo" : "trash"} size={14} /> {sel.cut ? tr("Restore") : tr("Cut")}
            </button>
          </div>
        ) : (
          <span className="vid-hint">{tr("Click a part of the timeline to cut it or change its speed.")}</span>
        )}
        <span className="vid-grow" />
        <span className="vid-out" title={tr("Length of the exported video")}>{tr("Exports {value}", { value: fmtShort(p.outDuration) })}</span>
        <div className="vid-zoom" role="group" aria-label={tr("Zoom")}>
          <button className="vid-tool icon" onClick={() => zoomTo(zoom / 1.6)} disabled={zoom <= 1} title={tr("Zoom out")} aria-label={tr("Zoom out")}>
            <Icon name="minus" size={13} />
          </button>
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round((Math.log(zoom) / Math.log(MAX_ZOOM)) * 100)}
            aria-label={tr("Zoom")}
            onChange={(e) => zoomTo(Math.pow(MAX_ZOOM, Number(e.target.value) / 100))}
          />
          <button className="vid-tool icon" onClick={() => zoomTo(zoom * 1.6)} disabled={zoom >= MAX_ZOOM} title={tr("Zoom in")} aria-label={tr("Zoom in")}>
            <Icon name="plus" size={13} />
          </button>
        </div>
      </div>
      <div className="vid-scroll" ref={scroller} onWheel={onWheel}>
        <div className="vid-inner" style={{ width: `${zoom * 100}%` }}>
          <div className="vid-ruler" aria-hidden="true">
            {ticks.map((t) => (
              <span key={t} style={{ left: pct(t) }}>
                {fmtShort(t)}
              </span>
            ))}
          </div>
          <div className="vid-track" ref={trackRef} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={onUp}>
            <div className="vid-strip" onPointerDown={down("scrub")}>
              {p.filmstrip &&
                Array.from({ length: slots }, (_, j) => {
                  const idx = Math.min(filmN - 1, Math.floor((((j + 0.5) * slotW) / trackPx) * filmN));
                  return (
                    <span
                      key={j}
                      style={{
                        width: slotW,
                        backgroundImage: `url(${p.filmstrip})`,
                        backgroundSize: `${filmN * 100}% 100%`,
                        backgroundPosition: `${filmN > 1 ? (idx / (filmN - 1)) * 100 : 0}% 0`,
                      }}
                    />
                  );
                })}
            </div>
            {segs.map((s, i) => (
              <div
                key={`${s.a}-${i}`}
                className={`vid-seg${s.cut ? " cut" : ""}${i === selIndex ? " sel" : ""}`}
                style={{ left: pct(s.a), width: `${Math.max(0, ((s.b - s.a) / dur) * 100)}%` }}
                onPointerDown={down("scrub", (s.a + s.b) / 2)}
                title={s.cut ? tr("Cut: not in the exported video") : undefined}
              >
                {(s.speed !== 1 || s.cut) && (
                  <span className="vid-segtag">{s.cut ? tr("Cut") : fmtSpeed(s.speed)}</span>
                )}
              </div>
            ))}
            <div className="vid-handle" style={{ left: pct(tStart) }} onPointerDown={down("start")} title={tr("Trim the start")}>
              <span />
            </div>
            <div className="vid-handle" style={{ left: pct(tEnd) }} onPointerDown={down("end")} title={tr("Trim the end")}>
              <span />
            </div>
            <div className="vid-playhead" style={{ left: pct(cur) }} />
          </div>
          {(p.hides?.length ?? 0) > 0 && (
            <div className="vid-lanes" onPointerMove={laneMove} onPointerUp={onUp}>
              {p.hides!.map((h) => (
                <div className="vid-lane" key={h.id}>
                  <div
                    className={`vid-hbar${h.id === p.hideSel ? " on" : ""}`}
                    style={{ left: pct(h.t0), width: `${Math.max(0.5, ((h.t1 - h.t0) / dur) * 100)}%` }}
                    onPointerDown={laneDown(h.id, "m", h.t0, h.t1)}
                    title={tr("Drag to move when it hides")}
                  >
                    <span className="vid-hgrip s" onPointerDown={laneDown(h.id, "s", h.t0, h.t1)} title={tr("Hide from here")} />
                    <span className="vid-hlabel">{h.label}</span>
                    <span className="vid-hgrip e" onPointerDown={laneDown(h.id, "e", h.t0, h.t1)} title={tr("Hide until here")} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export const TIMELINE_CSS = `
.vid-timeline{display:flex;flex-direction:column;gap:8px;padding:10px 14px;background:var(--bg-panel);border-top:1px solid var(--border-subtle)}
.vid-timeline[aria-disabled]{opacity:.5;pointer-events:none}
.vid-bar{display:flex;align-items:center;gap:10px;min-height:34px;flex-wrap:wrap}
.vid-grow{flex:1}
.vid-play{flex:none;width:34px;height:34px;display:grid;place-items:center;border:0;border-radius:10px;background:var(--accent-grad);color:var(--on-accent);cursor:pointer;box-shadow:var(--shadow-sm)}
.vid-play:hover{filter:brightness(1.08)}
.vid-play:active{transform:scale(.95)}
.vid-play:focus-visible{outline:none;box-shadow:var(--ring)}
.vid-tc{flex:none;font:600 12px/1 var(--font-mono);color:var(--text);min-width:120px;font-variant-numeric:tabular-nums}
.vid-tc-dim{color:var(--text-faint)}
.vid-out{font:12px/1 var(--font-mono);color:var(--text-muted);font-variant-numeric:tabular-nums}
.vid-hint{font-size:12px;color:var(--text-faint)}
.vid-tool{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg-elevated,var(--bg-panel));color:var(--text);font:500 12px/1 var(--font-ui,inherit);cursor:pointer}
.vid-tool:hover:not(:disabled){background:var(--bg-hover)}
.vid-tool:disabled{opacity:.4;cursor:default}
.vid-tool.icon{width:26px;padding:0;justify-content:center}
.vid-tool.danger{color:var(--danger,#e5484d)}
.vid-tool:focus-visible,.vid-chip:focus-visible{outline:none;box-shadow:var(--ring)}
.vid-segbar{display:flex;align-items:center;gap:8px;padding-block: 3px 3px; padding-inline: 10px 4px;border-radius:10px;background:var(--bg-sunken);border:1px solid var(--border)}
.vid-seglabel{font:12px/1 var(--font-mono);color:var(--text-muted);font-variant-numeric:tabular-nums}
.vid-speedmenu{position:relative}
.vid-speedpop{position:absolute;bottom:calc(100% + 6px);left:0;z-index:20;min-width:150px;padding:4px;border-radius:10px;border:1px solid var(--border);background:var(--bg-elevated,var(--bg-panel));box-shadow:var(--shadow-md,0 8px 24px rgba(0,0,0,.35));display:flex;flex-direction:column;gap:1px}
.vid-speeditem{display:flex;align-items:center;justify-content:space-between;gap:12px;height:28px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--text);font:600 12px/1 var(--font-mono);cursor:pointer;text-align: start}
.vid-speeditem small{font:11px/1 var(--font-ui,inherit);color:var(--text-faint)}
.vid-speeditem:hover{background:var(--bg-hover)}
.vid-speeditem.on{background:var(--accent);color:var(--on-accent)}
.vid-speeditem.on small{color:inherit;opacity:.8}
.vid-speedcustom{display:flex;gap:6px;padding:6px 4px 2px;margin-top:3px;border-top:1px solid var(--border-subtle)}
.vid-speedcustom input{flex:1;min-width:0;height:26px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--text);font:12px/1 var(--font-mono);padding:0 6px}
.vid-speedcustom.on input{border-color:var(--accent)}
.vid-chip{height:24px;min-width:34px;padding:0 6px;border-radius:6px;border:0;background:transparent;color:var(--text-muted);font:600 12px/1 var(--font-mono);cursor:pointer}
.vid-chip:hover{background:var(--bg-hover);color:var(--text)}
.vid-chip.on{background:var(--accent);color:var(--on-accent)}
.vid-speedin{width:52px;height:24px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--text);font:12px/1 var(--font-mono);padding:0 4px;margin-inline-start:4px}
.vid-zoom{display:flex;align-items:center;gap:6px}
.vid-zoom input[type=range]{width:90px}
.vid-scroll{overflow-x:auto;overflow-y:hidden;padding-bottom:2px}
.vid-inner{position:relative}
.vid-ruler{position:relative;height:14px;font:10px/14px var(--font-mono);color:var(--text-faint);user-select:none;pointer-events:none}
.vid-ruler span{position:absolute;top:0;padding-inline-start:3px;border-inline-start:1px solid var(--border);white-space:nowrap}
.vid-track{position:relative;height:56px;border-radius:10px;overflow:hidden;cursor:pointer;background:var(--bg-sunken);border:1px solid var(--border)}
.vid-strip{position:absolute;inset:0;display:flex;overflow:hidden}
.vid-strip span{flex:none;height:100%;background-repeat:no-repeat}
.vid-seg{position:absolute;top:0;bottom:0;box-sizing:border-box;border-inline-start:1px solid color-mix(in srgb,var(--text) 35%,transparent)}
.vid-seg:first-of-type{border-inline-start:0}
.vid-seg.cut{background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--bg-sunken) 82%,transparent) 0 6px,color-mix(in srgb,var(--bg-sunken) 60%,transparent) 6px 12px)}
.vid-seg.sel{box-shadow:inset 0 0 0 2px var(--accent);background-color:color-mix(in srgb,var(--accent) 12%,transparent)}
.vid-seg.cut.sel{background-color:transparent}
.vid-segtag{position:absolute;top:3px;left:4px;padding:2px 5px;border-radius:5px;background:color-mix(in srgb,var(--bg) 82%,transparent);color:var(--text);font:700 10px/1 var(--font-mono);pointer-events:none}
.vid-handle{position:absolute;top:0;bottom:0;width:14px;margin-inline-start:-7px;display:grid;place-items:center;cursor:ew-resize;z-index:3}
.vid-handle span{display:block;width:6px;height:56%;border-radius:3px;background:var(--accent);box-shadow:var(--shadow-sm)}
.vid-handle:hover span{filter:brightness(1.15)}
.vid-lanes{display:flex;flex-direction:column;gap:3px;margin-top:4px;max-height:84px;overflow-y:auto}
.vid-lane{position:relative;height:20px;flex:none;border-radius:6px;background:color-mix(in srgb,var(--bg-sunken) 70%,transparent)}
.vid-hbar{position:absolute;top:0;bottom:0;display:flex;align-items:center;border-radius:6px;background:color-mix(in srgb,var(--accent) 45%,var(--bg-sunken));cursor:grab;overflow:hidden;min-width:10px}
.vid-hbar.on{background:var(--accent);color:var(--on-accent)}
.vid-hlabel{flex:1;text-align:center;font:600 10px/1 var(--font-ui,inherit);pointer-events:none;white-space:nowrap;overflow:hidden}
.vid-hgrip{width:8px;align-self:stretch;cursor:ew-resize;background:color-mix(in srgb,var(--text) 35%,transparent);flex:none}
.vid-playhead{position:absolute;top:-2px;bottom:-2px;width:2px;margin-inline-start:-1px;background:var(--text);pointer-events:none;box-shadow:0 0 0 1px color-mix(in srgb,var(--bg) 60%,transparent);z-index:4}
.vid-playhead::before{content:"";position:absolute;top:-1px;left:-4px;width:10px;height:6px;border-radius:2px;background:var(--text)}
`;
