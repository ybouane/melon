/**
 * EffortSlider — a discrete reasoning-effort slider modeled on Claude Code's (a track with dots + a
 * draggable knob). Levels: Low · Medium · High · Max. Click a dot or drag the knob.
 */
import { useRef, type ReactNode } from "react";
import { t as tr } from "@melon/i18n";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export const EFFORTS: Effort[] = ["low", "medium", "high", "max"];
const LABEL: Record<Effort, string> = { low: tr("Low"), medium: tr("Medium"), high: tr("High"), xhigh: tr("X-High"), max: tr("Max"), ultra: tr("Ultra") };
export const effortLabel = (e: Effort): string => LABEL[e];
export const isEffort = (v: string): v is Effort => v in LABEL;

export function EffortSlider({
  value,
  onChange,
  levels = EFFORTS,
}: {
  value: Effort;
  onChange: (e: Effort) => void;
  levels?: Effort[];
}): ReactNode {
  const trackRef = useRef<HTMLDivElement>(null);
  const steps = levels.length > 1 ? levels : EFFORTS;
  const idx = Math.max(0, steps.indexOf(value));
  const last = steps.length - 1;

  const setFromX = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const t = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    onChange(steps[Math.round(t * last)]!);
  };
  const onDown = (e: React.MouseEvent) => {
    setFromX(e.clientX);
    const move = (ev: MouseEvent) => setFromX(ev.clientX);
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      onChange(steps[Math.min(last, idx + 1)]!);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      onChange(steps[Math.max(0, idx - 1)]!);
    }
  };
  const pct = (idx / last) * 100;

  return (
    <div className="eff">
      <div className="eff-label">{tr("Effort")}{" "}<b>{LABEL[value]}</b>
      </div>
      <div
        className="eff-track"
        ref={trackRef}
        onMouseDown={onDown}
        tabIndex={0}
        role="slider"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={idx}
        aria-label={tr("Reasoning effort")}
        onKeyDown={onKey}
      >
        <div className="eff-fill" style={{ width: `${pct}%` }} />
        {steps.map((e, i) => (
          <span
            key={e}
            className={`eff-dot ${i <= idx ? "on" : ""}`}
            style={{ left: `${(i / last) * 100}%` }}
            onMouseDown={(ev) => {
              ev.stopPropagation();
              onChange(e);
            }}
            title={LABEL[e]}
          />
        ))}
        <span className="eff-knob" style={{ left: `${pct}%` }} />
      </div>
      <style>{CSS}</style>
    </div>
  );
}

const CSS = `
.eff{display:flex;flex-direction:column;gap:7px}
.eff-label{font-size:11.5px;color:var(--text-muted)}
.eff-label b{color:var(--text);font-weight:600}
.eff-track{position:relative;height:18px;margin:0 9px;cursor:pointer;outline:none}
.eff-track::before{content:"";position:absolute;top:50%;left:-2px;right:-2px;height:4px;transform:translateY(-50%);background:var(--border);border-radius:3px}
.eff-fill{position:absolute;top:50%;left:-2px;height:4px;transform:translateY(-50%);background:var(--accent);border-radius:3px;pointer-events:none}
.eff-dot{position:absolute;top:50%;width:8px;height:8px;border-radius:50%;background:var(--bg);border:2px solid var(--border-strong);transform:translate(-50%,-50%);cursor:pointer}
.eff-dot.on{border-color:var(--accent)}
.eff-knob{position:absolute;top:50%;width:15px;height:15px;border-radius:50%;background:#fff;border:1px solid rgba(0,0,0,.25);box-shadow:0 1px 4px rgba(0,0,0,.4);transform:translate(-50%,-50%);pointer-events:none}
.eff-track:focus-visible .eff-knob{box-shadow:0 0 0 3px var(--accent-soft)}
`;
