/**
 * The pieces Settings is built from, after the macOS dialog's (DialogStyle.swift): uppercase section labels, rounded
 * cards of rows, a row with an icon tile, a title and a control, the pill segmented control, switches, popups, soft
 * buttons and the tick slider. Styles are in settings.css.
 */
import { useRef, useState, type ReactNode } from "react";
import { Icon, type IconName, type Weight } from "./icons.js";
import { t } from "@melon/i18n";

// MARK: - Glyphs

/** Row and field icons are the shell's SF-Symbol-named glyphs, at DialogRow's 12.5 pt Medium unless a spot says otherwise. */
export type LineName = IconName;

export function Line({ name, size = 15, weight = "medium" }: { name: LineName; size?: number; weight?: Weight }) {
  return <Icon name={name} size={size} weight={weight} />;
}

// MARK: - Layout

/** An uppercase label over a group of controls, with an optional grey note under it. */
export function Section({ title, footer, children }: { title: string; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="sd-section">
      <h5>{title}</h5>
      {children}
      {footer && <p className="sd-footnote">{footer}</p>}
    </section>
  );
}

/** A rounded card of rows separated by hairlines. */
export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `sd-card ${className}` : "sd-card"}>{children}</div>;
}

/**
 * One row of a card: an icon tile, a title with an optional detail line, and the control. Double-clicking the label puts
 * the setting back to its default when `reset` is given, with a brief flash (as on macOS).
 */
export function Row({
  icon,
  iconColor,
  title,
  detail,
  reset,
  children,
  onClick,
  unavailable,
}: {
  icon?: LineName;
  iconColor?: string;
  title: ReactNode;
  detail?: ReactNode;
  reset?: () => void;
  children?: ReactNode;
  onClick?: () => void;
  /** Shown as on macOS but greyed out, with this short note under the title: Windows doesn't have it yet. */
  unavailable?: string;
}) {
  const [flash, setFlash] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  if (unavailable) reset = undefined;
  const label = (
    <div
      className={`sd-label${reset ? " resets" : ""}${flash ? " flash" : ""}`}
      title={reset ? t("Double-click to reset to the default") : undefined}
      onDoubleClick={
        reset
          ? () => {
              reset();
              setFlash(true);
              window.clearTimeout(timer.current);
              timer.current = window.setTimeout(() => setFlash(false), 120);
            }
          : undefined
      }
    >
      {icon && (
        <span className="sd-rowicon" style={iconColor ? { color: iconColor } : undefined}>
          <Line name={icon} size={15} />
        </span>
      )}
      <span className="sd-titles">
        <span className="sd-title">{title}</span>
        {detail && <span className="sd-detail">{detail}</span>}
        {unavailable && <span className="sd-unavailable">{unavailable}</span>}
      </span>
    </div>
  );
  if (onClick)
    return (
      <button className={detail ? "sd-row tall link" : "sd-row link"} onClick={onClick}>
        {label}
        {children}
      </button>
    );
  return (
    <div className={`sd-row${detail || unavailable ? " tall" : ""}${unavailable ? " unavailable" : ""}`} aria-disabled={unavailable ? true : undefined}>
      {label}
      {children}
    </div>
  );
}

/** A row that opens a page in a new tab, with the ↗ arrow. */
export function PageRow({ icon, title, detail, open }: { icon: LineName; title: string; detail?: string; open(): void }) {
  return (
    <Row icon={icon} title={title} detail={detail} onClick={open}>
      <span className="sd-arrow">
        <Line name="arrow.up.right" size={12} weight="semibold" />
      </span>
    </Row>
  );
}

// MARK: - Controls

export function Toggle({ on, set, label, disabled }: { on: boolean; set(on: boolean): void; label?: string; disabled?: boolean }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      className={on ? "sd-switch on" : "sd-switch"}
      onClick={() => set(!on)}
    >
      <i />
    </button>
  );
}

export function Segmented<T extends string>({
  options,
  value,
  set,
  label,
  disabled,
}: {
  options: readonly { id: T; title: string }[];
  value: T;
  set(value: T): void;
  label?: string;
  disabled?: boolean;
}) {
  const at = Math.max(0, options.findIndex((o) => o.id === value));
  return (
    <div className={disabled ? "sd-seg disabled" : "sd-seg"} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} style={{ "--n": options.length, "--at": at } as React.CSSProperties}>
      <span className="sd-seg-thumb" aria-hidden="true" />
      {options.map((o) => (
        <button key={o.id} role="radio" aria-checked={o.id === value} disabled={disabled} className={o.id === value ? "on" : undefined} onClick={() => set(o.id)}>
          {o.title}
        </button>
      ))}
    </div>
  );
}

/** The ↕ popup: the value as plain text with the up-down chevrons before it, opening the system list. */
export function Popup<T extends string | number>({
  options,
  value,
  set,
  label,
  disabled,
}: {
  options: readonly { id: T; title: string }[];
  value: T;
  set(value: T): void;
  label?: string;
  disabled?: boolean;
}) {
  const current = options.find((o) => o.id === value) ?? options[0];
  return (
    <span className={disabled ? "sd-popup disabled" : "sd-popup"}>
      <Line name="chevron.up.chevron.down" size={13} weight="medium" />
      <span>{current?.title}</span>
      <select
        aria-label={label}
        disabled={disabled}
        value={String(value)}
        onChange={(e) => {
          const picked = options.find((o) => String(o.id) === e.target.value);
          if (picked) set(picked.id);
        }}
      >
        {options.map((o) => (
          <option key={String(o.id)} value={String(o.id)}>
            {o.title}
          </option>
        ))}
      </select>
    </span>
  );
}

/** A slider in whole points with a tick per step (as AppKit draws a stepped slider) and the value after it. */
export function PointsSlider({
  value,
  min,
  max,
  set,
  label,
  unit = "pt",
  ticks = true,
}: {
  value: number;
  min: number;
  max: number;
  set(value: number): void;
  label: string;
  unit?: string;
  ticks?: boolean;
}) {
  const steps = max - min;
  return (
    <span className="sd-slider">
      <span className="sd-track">
        {ticks && (
          <span className="sd-ticks" aria-hidden="true">
            {Array.from({ length: steps + 1 }, (_, i) => (
              <i key={i} style={{ "--t": i / steps } as React.CSSProperties} />
            ))}
          </span>
        )}
        <input
          type="range"
          min={min}
          max={max}
          step={1}
          value={value}
          aria-label={label}
          aria-valuetext={`${value} ${unit === "pt" ? "points" : unit}`}
          style={{ "--fill": `${((value - min) / steps) * 100}%` } as React.CSSProperties}
          onChange={(e) => set(Number(e.target.value))}
        />
      </span>
      <span className="sd-value">
        {value} {unit}
      </span>
    </span>
  );
}

export function SoftButton({
  children,
  prominent,
  destructive,
  disabled,
  onClick,
  type = "button",
  tint,
}: {
  children: ReactNode;
  prominent?: boolean;
  /** A prominent button's fill instead of the white (the Mac's SoftButton tint, e.g. DialogTheme.accent). */
  tint?: string;
  destructive?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  type?: "button" | "submit";
}) {
  return (
    <button type={type} className={`sd-button${prominent ? " prominent" : ""}${destructive ? " destructive" : ""}`} disabled={disabled} onClick={onClick} style={prominent && tint ? { background: tint } : undefined}>
      {children}
    </button>
  );
}

export function Field({
  value,
  set,
  placeholder,
  label,
  icon,
  mono,
  width,
  type = "text",
  autoFocus,
  commit,
}: {
  value: string;
  set(value: string): void;
  placeholder?: string;
  /** The spoken name (the placeholder when not given). */
  label?: string;
  icon?: LineName;
  mono?: boolean;
  width?: number;
  type?: string;
  autoFocus?: boolean;
  /** Called when the field loses focus or Enter is pressed. */
  commit?: () => void;
}) {
  return (
    <label className={mono ? "sd-field mono" : "sd-field"} style={width ? { width, flex: "none" } : undefined}>
      {icon && <Line name={icon} size={13} />}
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        aria-label={label ?? placeholder}
        autoFocus={autoFocus}
        onChange={(e) => set(e.target.value)}
        onBlur={commit}
        onKeyDown={commit ? (e) => e.key === "Enter" && commit() : undefined}
        spellCheck={false}
      />
    </label>
  );
}
