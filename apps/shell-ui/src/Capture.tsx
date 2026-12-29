import type { CaptureMode, Host } from "@melon/bridge";
import { forwardRef, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./icons.js";
import { Toggle } from "./settingsKit.js";
import "./capture.css";
import { t as tr } from "@melon/i18n";

/**
 * Screenshots and screen recordings, as macOS's capture flow: the "Take Screenshot" and "Record Screen" choosers
 * (UI/CaptureChooserUI.swift), the region overlay (RegionSelectWindow) and whether a recording runs. The native side
 * (desktop_shell/shell/capture.cc) takes the picture or records, then opens the studio in Little Melon.
 */
export type CaptureStep = "shot" | "record" | "region" | null;
export type RecordScope = "tab" | "window" | "display";
/** The webcam for a recording, by device name; `mic` "none" records no microphone, "" the system's default. */
export interface CameraChoice {
  camera: string;
  mic: string;
}

// CameraRecorder's preferences (melon.record.camera / cameraId / micId), by device name: Chrome's device ids differ
// from one page to another.
const PREF = { on: "melon.record.camera", camera: "melon.record.cameraName", mic: "melon.record.micName" };
const NO_MIC = "none";

/** "Record system audio" for the next recording (the sound the computer plays; off by default, remembered). */
export function systemAudioChoice(): boolean {
  return localStorage.getItem("melon.record.systemAudio") === "1";
}

/** What "Include camera" says for the next recording: the devices, or null when off. */
export function cameraChoice(): CameraChoice | null {
  if (localStorage.getItem(PREF.on) !== "1") return null;
  return { camera: localStorage.getItem(PREF.camera) ?? "", mic: localStorage.getItem(PREF.mic) ?? "" };
}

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
      <button aria-label={tr("Close")} onClick={cancel}>
        <Icon name="xmark" size={10} weight="bold" />
      </button>
    </div>
  );
}

const SHOTS: { mode: CaptureMode; icon: IconName; title: string; sub: string }[] = [
  { mode: "viewport", icon: "rectangle.inset.filled", title: tr("Visible"), sub: tr("Current view") },
  { mode: "window", icon: "macwindow", title: tr("Window"), sub: tr("Whole window") },
  { mode: "screen", icon: "display", title: tr("Full Screen"), sub: tr("The whole display") },
  { mode: "fullPage", icon: "doc.plaintext", title: tr("Full Page"), sub: tr("Top → bottom") },
  { mode: "region", icon: "crop", title: tr("Region"), sub: tr("Drag to select") },
  { mode: "element", icon: "square.dashed.inset.filled", title: tr("Element"), sub: tr("Pick on page") },
];

const SCOPES: { scope: RecordScope; icon: IconName; title: string; sub: string }[] = [
  { scope: "tab", icon: "rectangle.inset.filled", title: "Tab", sub: tr("Follows the active tab") },
  { scope: "window", icon: "macwindow", title: tr("Window"), sub: tr("The Melon window") },
  { scope: "display", icon: "display", title: tr("Full Screen"), sub: tr("The whole display") },
];

/** "Take Screenshot" (660 wide) or "Record Screen" (380 wide), floating over the window; Esc or a click outside closes it. */
export const CaptureChooser = forwardRef<
  HTMLDivElement,
  {
    step: "shot" | "record";
    shot(mode: CaptureMode): void;
    record(scope: RecordScope, camera: CameraChoice | null, systemAudio: boolean): void;
    cancel(): void;
  }
>(function CaptureChooser({ step, shot, record, cancel }, ref) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && cancel();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [cancel]);
  return (
    <>
      <div className="scrim" onPointerDown={cancel} />
      <div ref={ref} className={`capture-chooser panel-glass ${step}`} role="dialog" aria-label={step === "shot" ? tr("Take Screenshot") : tr("Record Screen")}>
        <Head title={step === "shot" ? tr("Take Screenshot") : tr("Record Screen")} cancel={cancel} />
        <div className="capture-cards">
          {step === "shot"
            ? SHOTS.map((c) => <Card key={c.mode} icon={c.icon} title={c.title} sub={c.sub} run={() => shot(c.mode)} />)
            : SCOPES.map((c) => <Card key={c.scope} icon={c.icon} title={c.title} sub={c.sub} run={() => record(c.scope, cameraChoice(), systemAudioChoice())} />)}
        </div>
        {step === "record" && <SystemAudioRow />}
        {step === "record" && <CameraRow />}
      </div>
    </>
  );
});

/** "Record system audio": the sound the computer plays goes into the recording (beside the camera's microphone). */
function SystemAudioRow() {
  const [on, setOn] = useState(systemAudioChoice);
  return (
    <label className="capture-camera">
      <Icon name="speaker.wave.2" size={13} />{tr("Record system audio")}<Toggle
        on={on}
        label={tr("Record system audio")}
        set={(v) => {
          setOn(v);
          localStorage.setItem("melon.record.systemAudio", v ? "1" : "0");
        }}
      />
    </label>
  );
}

/** A compact device menu with its symbol (RecordChooserView.devicePicker): the name, the system list over it. */
function DevicePicker({
  icon,
  label,
  value,
  options,
  set,
}: {
  icon: IconName;
  label: string;
  value: string;
  options: { id: string; title: string }[];
  set(id: string): void;
}) {
  const current = options.find((o) => o.id === value) ?? options[0];
  return (
    <div className="capture-device">
      <Icon name={icon} size={13} />
      <span className="capture-popup">
        <span>{current?.title ?? tr("None")}</span>
        <Icon name="chevron.up.chevron.down" size={10} weight="semibold" />
        <select aria-label={label} value={current?.id ?? ""} onChange={(e) => set(e.target.value)}>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.title}
            </option>
          ))}
        </select>
      </span>
    </div>
  );
}

/** Chrome's stand-ins for the system's choice ("Default - …", "Communications - …"): the real devices are listed. */
const realDevice = (d: MediaDeviceInfo) => d.deviceId !== "default" && d.deviceId !== "communications" && d.deviceId !== "";

/** The microphone's level (0…1) while `active`, and whether nothing has been heard for a few seconds: proof it works. */
function useMicLevel(active: boolean, deviceName: string): { level: number; silent: boolean; blocked: boolean } {
  const [state, setState] = useState({ level: 0, silent: false, blocked: false });
  useEffect(() => {
    if (!active) {
      setState({ level: 0, silent: false, blocked: false });
      return;
    }
    let gone = false;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let raf = 0;
    void (async () => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const id = all.find((d) => d.kind === "audioinput" && d.label === deviceName && realDevice(d))?.deviceId;
        stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { exact: id } } : true });
        if (gone) return stream.getTracks().forEach((t) => t.stop());
        ctx = new AudioContext();
        const an = ctx.createAnalyser();
        an.fftSize = 1024;
        ctx.createMediaStreamSource(stream).connect(an);
        const buf = new Float32Array(an.fftSize);
        const t0 = performance.now();
        let heard = false;
        let level = 0;
        const tick = () => {
          an.getFloatTimeDomainData(buf);
          let peak = 0;
          for (const v of buf) peak = Math.max(peak, Math.abs(v));
          const v = Math.min(1, Math.max(0, (20 * Math.log10(Math.max(peak, 1e-5)) + 50) / 50));
          level = v > level ? v : Math.max(v, level * 0.85);
          if (v > 0.08) heard = true;
          setState({ level, silent: !heard && performance.now() - t0 > 3500, blocked: false });
          raf = requestAnimationFrame(tick);
        };
        tick();
      } catch {
        if (!gone) setState({ level: 0, silent: false, blocked: true });
      }
    })();
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close().catch(() => {});
    };
  }, [active, deviceName]);
  return state;
}

/**
 * "Include camera" (RecordChooserView): the switch, and while it's on the camera live in a small circle with the camera
 * and microphone menus beside it. The preview lets go of the camera when the chooser closes, before the recording
 * opens it.
 */
function CameraRow() {
  const [on, setOn] = useState(() => localStorage.getItem(PREF.on) === "1");
  const [camera, setCamera] = useState(() => localStorage.getItem(PREF.camera) ?? "");
  const [mic, setMic] = useState(() => localStorage.getItem(PREF.mic) ?? "");
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [live, setLive] = useState(false);
  const video = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!on) return;
    let gone = false;
    let stream: MediaStream | null = null;
    const list = () =>
      navigator.mediaDevices
        .enumerateDevices()
        .then((all) => !gone && setDevices(all))
        .catch(() => {});
    void (async () => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const cams = all.filter((d) => d.kind === "videoinput" && realDevice(d));
        const id = (cams.find((d) => d.label === camera) ?? cams[0])?.deviceId;
        const size = { width: { ideal: 160 }, height: { ideal: 120 } };
        stream = await navigator.mediaDevices.getUserMedia({ video: id ? { ...size, deviceId: { exact: id } } : size });
        if (gone) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (video.current) video.current.srcObject = stream;
        setLive(true);
      } catch {
        setLive(false);
      }
      await list();
    })();
    return () => {
      gone = true;
      stream?.getTracks().forEach((t) => t.stop());
      if (video.current) video.current.srcObject = null;
      setLive(false);
    };
  }, [on, camera]);

  const name = (d: MediaDeviceInfo, i: number, what: string) => d.label || `${what} ${i + 1}`;
  const cams = devices.filter((d) => d.kind === "videoinput" && realDevice(d)).map((d, i) => name(d, i, tr("Camera")));
  const mics = devices.filter((d) => d.kind === "audioinput" && realDevice(d)).map((d, i) => name(d, i, tr("Microphone")));
  // The system's microphone when none was picked (the Mac's default device).
  const systemMic = devices.find((d) => d.kind === "audioinput" && d.deviceId === "default");
  const defaultMic = mics.find((m) => systemMic?.label.endsWith(m)) ?? mics[0] ?? NO_MIC;
  const remember = (key: string, value: string) => localStorage.setItem(key, value);
  const micName = mic === NO_MIC || mics.includes(mic) ? mic : defaultMic;
  const meter = useMicLevel(on && micName !== NO_MIC, micName);

  return (
    <>
      <label className="capture-camera">
        <Icon name="web.camera" size={13} />{tr("Include camera")}<Toggle
          on={on}
          label={tr("Include camera")}
          set={(v) => {
            setOn(v);
            remember(PREF.on, v ? "1" : "0");
          }}
        />
      </label>
      {on && (
        <div className="capture-camera-row">
          <div className="capture-preview" aria-label={tr("Camera preview")}>
            <video ref={video} autoPlay muted playsInline />
            {!live && <Icon name="video.slash" size={17} />}
          </div>
          <div className="capture-devices">
            <DevicePicker
              icon="web.camera"
              label={tr("Camera")}
              value={cams.includes(camera) ? camera : (cams[0] ?? "")}
              options={cams.map((c) => ({ id: c, title: c }))}
              set={(c) => {
                setCamera(c);
                remember(PREF.camera, c);
              }}
            />
            <DevicePicker
              icon="mic"
              label={tr("Microphone")}
              value={mic === NO_MIC || mics.includes(mic) ? mic : defaultMic}
              options={[{ id: NO_MIC, title: tr("No microphone") }, ...mics.map((m) => ({ id: m, title: m }))]}
              set={(m) => {
                setMic(m);
                remember(PREF.mic, m);
              }}
            />
            {micName !== NO_MIC && (
              <div className="capture-meter" role="meter" aria-label={tr("Microphone level")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(meter.level * 100)}>
                <span className="capture-meter-bar" style={{ width: `${Math.max(2, meter.level * 100)}%`, opacity: meter.level > 0.02 ? 1 : 0 }} />
                {(meter.silent || meter.blocked) && (
                  <span className="capture-meter-note">{meter.blocked ? tr("Microphone access is off") : tr("No sound detected")}</span>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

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
  /** The selection, relative to `page`'s frame, and where that frame is. */
  done(rect: { x: number; y: number; width: number; height: number } | null, frame?: { x: number; y: number; width: number; height: number }): void;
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
      const hint = tr("Drag to select a region   ·   Esc to cancel");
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
        const at = { x: Math.round(page.x), y: Math.round(page.y), width: Math.round(page.width), height: Math.round(page.height) };
        done(
          {
            x: Math.round(Math.min(drag.x0, drag.x1) - at.x),
            y: Math.round(Math.min(drag.y0, drag.y1) - at.y),
            width: Math.round(w),
            height: Math.round(h),
          },
          at,
        );
      }}
    />
  );
}
