import type { CaptureMode, Host } from "@melon/bridge";
import { forwardRef, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./icons.js";
import { Toggle } from "./settingsKit.js";
import "./capture.css";

/**
 * Screenshots and screen recordings, as macOS's capture flow: the "Take Screenshot" and "Record Screen" choosers
 * (UI/CaptureChooserUI.swift), the region overlay (RegionSelectWindow) and whether a recording runs. The native side
 * (desktop_shell/shell/capture.cc) takes the picture or records, then opens the studio in Little Melon.
 */
export type CaptureStep = "shot" | "record" | "region" | null;
export type RecordScope = "tab" | "window" | "display";

/** Whether a recording runs (the stop HUD is up): the page controls' Record turns into Stop. */
export function useRecording(host: Host) {
  const [on, setOn] = useState(false);
  useEffect(() => host.listen((e) => e.type === "capture.recording" && setOn(e.on)), [host]);
  return on;
}

interface CardProps {
  icon: IconName;
  title: string;
  sub: string;
  run(): void;
}

/** One choice: its symbol, name and what it takes; the Space colour on hover (CaptureCard). */
function Card({ icon, title, sub, run }: CardProps) {
  return (
    <button className="capture-card" onClick={run}>
      <Icon name={icon} size={26} weight="regular" />
      <b>{title}</b>
      <small>{sub}</small>
    </button>
  );
}

function Head({ title, cancel }: { title: string; cancel(): void }) {
  return (
    <div className="capture-head">
      <span>{title}</span>
      <button aria-label="Close" onClick={cancel}>
        <Icon name="xmark" size={10} weight="bold" />
      </button>
    </div>
  );
}

const SHOTS: { mode: CaptureMode; icon: IconName; title: string; sub: string }[] = [
  { mode: "viewport", icon: "rectangle.inset.filled", title: "Visible", sub: "Current view" },
  { mode: "window", icon: "macwindow", title: "Window", sub: "Whole window" },
  { mode: "fullPage", icon: "doc.plaintext", title: "Full Page", sub: "Top → bottom" },
  { mode: "region", icon: "crop", title: "Region", sub: "Drag to select" },
  { mode: "element", icon: "square.dashed.inset.filled", title: "Element", sub: "Pick on page" },
];

const SCOPES: { scope: RecordScope; icon: IconName; title: string; sub: string }[] = [
  { scope: "tab", icon: "rectangle.inset.filled", title: "Tab", sub: "Follows the active tab" },
  { scope: "window", icon: "macwindow", title: "Window", sub: "The Melon window" },
  { scope: "display", icon: "display", title: "Full Screen", sub: "The whole display" },
];

/** "Take Screenshot" (560 wide) or "Record Screen" (380 wide), floating over the window; Esc or a click outside closes it. */
export const CaptureChooser = forwardRef<
  HTMLDivElement,
  { step: "shot" | "record"; shot(mode: CaptureMode): void; record(scope: RecordScope): void; cancel(): void }
>(function CaptureChooser({ step, shot, record, cancel }, ref) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && cancel();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [cancel]);
  return (
    <>
      <div className="scrim" onPointerDown={cancel} />
      <div ref={ref} className={`capture-chooser panel-glass ${step}`} role="dialog" aria-label={step === "shot" ? "Take Screenshot" : "Record Screen"}>
        <Head title={step === "shot" ? "Take Screenshot" : "Record Screen"} cancel={cancel} />
        <div className="capture-cards">
          {step === "shot"
            ? SHOTS.map((c) => <Card key={c.mode} icon={c.icon} title={c.title} sub={c.sub} run={() => shot(c.mode)} />)
            : SCOPES.map((c) => <Card key={c.scope} icon={c.icon} title={c.title} sub={c.sub} run={() => record(c.scope)} />)}
        </div>
        {step === "record" && (
          // The webcam bubble (CameraRecorder) isn't recorded on Windows yet: the switch shows, off.
          <label className="capture-camera" title="The camera isn't recorded on Windows yet">
            <Icon name="web.camera" size={13} />
            Include camera
            <Toggle on={false} set={() => {}} label="Include camera" disabled />
          </label>
        )}
      </div>
    </>
  );
});

/**
 * Region select (RegionSelectWindow): the window dims (the page a little less), a rectangle is dragged over the page
 * (clamped to it), its size shows beside it; on release it is taken, in the page's own coordinates. Esc or a drag under
 * 32 × 32 cancels.
 */
export function RegionSelect({
  page,
  done,
}: {
  /** The page's frame in the window. */
  page: { x: number; y: number; width: number; height: number };
  done(rect: { x: number; y: number; width: number; height: number } | null): void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const clamp = (x: number, y: number) => ({
    x: Math.min(Math.max(x, page.x), page.x + page.width),
    y: Math.min(Math.max(y, page.y), page.y + page.height),
  });
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && done(null);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [done]);

  useLayoutEffect(() => {
    const c = canvas.current!;
    const dpr = window.devicePixelRatio || 1;
    const W = window.innerWidth;
    const H = window.innerHeight;
    c.width = Math.round(W * dpr);
    c.height = Math.round(H * dpr);
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    // Everything dims; the page, the capturable area, a little less (RegionView.draw).
    g.fillStyle = "rgba(0,0,0,0.45)";
    g.fillRect(0, 0, W, H);
    g.clearRect(page.x, page.y, page.width, page.height);
    g.fillStyle = "rgba(0,0,0,0.28)";
    g.fillRect(page.x, page.y, page.width, page.height);
    g.strokeStyle = "rgba(255,255,255,0.18)";
    g.lineWidth = 1;
    g.strokeRect(page.x + 0.5, page.y + 0.5, page.width - 1, page.height - 1);
    if (!drag) {
      const hint = "Drag to select a region   ·   Esc to cancel";
      g.font = '500 13px "Segoe UI", system-ui, sans-serif';
      const w = g.measureText(hint).width;
      const bx = page.x + page.width / 2 - w / 2 - 14;
      const by = page.y + page.height / 2 - 16;
      g.fillStyle = "rgba(0,0,0,0.66)";
      g.beginPath();
      g.roundRect(bx, by, w + 28, 32, 9);
      g.fill();
      g.fillStyle = "#fff";
      g.textBaseline = "middle";
      g.fillText(hint, bx + 14, by + 16);
      return;
    }
    const x = Math.min(drag.x0, drag.x1);
    const y = Math.min(drag.y0, drag.y1);
    const w = Math.abs(drag.x1 - drag.x0);
    const h = Math.abs(drag.y1 - drag.y0);
    g.clearRect(x, y, w, h);
    g.strokeStyle = "rgba(255,255,255,0.95)";
    g.lineWidth = 1.5;
    g.strokeRect(x, y, w, h);
    // The size, above the selection (below it when it would leave the window).
    const dims = `${Math.round(w)} × ${Math.round(h)}`;
    g.font = '600 11px "Segoe UI", system-ui, sans-serif';
    const bw = g.measureText(dims).width + 12;
    const bh = 20;
    let by = y - 6 - bh;
    if (by < 2) by = y + h + 6;
    const bx = Math.min(Math.max(x, 2), W - bw - 2);
    g.fillStyle = "rgba(0,0,0,0.78)";
    g.beginPath();
    g.roundRect(bx, by, bw, bh, 5);
    g.fill();
    g.fillStyle = "#fff";
    g.textBaseline = "middle";
    g.fillText(dims, bx + 6, by + bh / 2);
  }, [drag, page.x, page.y, page.width, page.height]);

  const inside = (e: React.PointerEvent) =>
    e.clientX >= page.x && e.clientX <= page.x + page.width && e.clientY >= page.y && e.clientY <= page.y + page.height;
  return (
    <canvas
      ref={canvas}
      className="capture-region"
      style={{ cursor: "crosshair" }}
      onPointerMove={(e) => {
        e.currentTarget.style.cursor = inside(e) || drag ? "crosshair" : "default";
        if (!drag) return;
        const p = clamp(e.clientX, e.clientY);
        setDrag({ ...drag, x1: p.x, y1: p.y });
      }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        const p = clamp(e.clientX, e.clientY);
        setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
      }}
      onPointerUp={() => {
        if (!drag) return done(null);
        const w = Math.abs(drag.x1 - drag.x0);
        const h = Math.abs(drag.y1 - drag.y0);
        // At least 32 × 32 (the editor's crop minimum); smaller is a cancel.
        if (w < 32 || h < 32) return done(null);
        done({
          x: Math.round(Math.min(drag.x0, drag.x1) - page.x),
          y: Math.round(Math.min(drag.y0, drag.y1) - page.y),
          width: Math.round(w),
          height: Math.round(h),
        });
      }}
    />
  );
}
