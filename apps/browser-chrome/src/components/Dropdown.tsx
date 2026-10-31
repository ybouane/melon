/**
 * Dropdown — a premium custom select used across the native web tool apps (replaces the OS <select>,
 * which never matches the dark chrome). Trigger button + popover list with keyboard nav, an optional
 * sub-label and disabled options. Closes on outside-click / Escape.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";

export interface DropdownOption<T extends string> {
  value: T;
  label: ReactNode;
  sub?: ReactNode;
  disabled?: boolean;
}

export function Dropdown<T extends string>({
  value,
  options,
  onChange,
  placeholder,
  minWidth = 180,
  align = "left",
  ariaLabel,
}: {
  value: T;
  options: DropdownOption<T>[];
  onChange: (v: T) => void;
  placeholder?: string;
  minWidth?: number;
  align?: "left" | "right";
  ariaLabel?: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    setHi(
      Math.max(
        0,
        options.findIndex((o) => o.value === value),
      ),
    );
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDoc);
    return () => window.removeEventListener("mousedown", onDoc);
  }, [open, options, value]);

  const pick = (o: DropdownOption<T>) => {
    if (o.disabled) return;
    onChange(o.value);
    setOpen(false);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setHi((h) => Math.min(options.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHi((h) => Math.max(0, h - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const o = options[hi];
      if (o) pick(o);
    }
  };

  return (
    <div className="ui-dd" ref={ref}>
      <button
        type="button"
        className={`ui-dd-trigger ${open ? "open" : ""}`}
        aria-label={ariaLabel}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onKey}
      >
        <span className="ui-dd-val">
          {selected?.label ?? <span className="ui-dd-ph">{placeholder ?? "Select…"}</span>}
        </span>
        <span className="ui-dd-caret">▾</span>
      </button>
      {open && (
        <div className={`ui-dd-menu ${align}`} style={{ minWidth }} role="listbox">
          {options.map((o, i) => (
            <button
              type="button"
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={`ui-dd-opt ${o.value === value ? "sel" : ""} ${i === hi ? "hi" : ""} ${o.disabled ? "dis" : ""}`}
              onMouseEnter={() => setHi(i)}
              onClick={() => pick(o)}
              disabled={o.disabled}
            >
              <span className="ui-dd-opt-l">{o.label}</span>
              {o.sub && <span className="ui-dd-opt-sub">{o.sub}</span>}
              {o.value === value && <span className="ui-dd-check">✓</span>}
            </button>
          ))}
        </div>
      )}
      <style>{CSS}</style>
    </div>
  );
}

const CSS = `
.ui-dd{position:relative;display:inline-block}
.ui-dd-trigger{display:inline-flex;align-items:center;gap:8px;min-height:32px;padding:5px 10px;border:1px solid var(--border,#34353a);background:var(--bg-raised,#232327);color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;border-radius:9px;cursor:pointer;width:100%}
.ui-dd-trigger:hover{border-color:#4279c4}
.ui-dd-trigger.open{border-color:#4f8ff7;box-shadow:0 0 0 2px rgba(79,143,247,.18)}
.ui-dd-val{flex:1;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ui-dd-ph{color:var(--text-faint,#83848a)}
.ui-dd-caret{color:var(--text-faint,#83848a);font-size:9px}
.ui-dd-menu{position:absolute;top:calc(100% + 5px);z-index:60;max-height:320px;overflow:auto;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:11px;box-shadow:0 16px 42px rgba(0,0,0,.55);padding:5px;display:flex;flex-direction:column;gap:1px}
.ui-dd-menu.left{left:0}.ui-dd-menu.right{right:0}
.ui-dd-opt{display:flex;align-items:center;gap:8px;text-align:left;border:0;background:transparent;color:var(--text,#e6e7ea);font:inherit;font-size:12.5px;padding:7px 10px;border-radius:7px;cursor:pointer}
.ui-dd-opt.hi:not(.dis){background:#2f5b97;color:#fff}
.ui-dd-opt.sel{color:#6ca8ff}
.ui-dd-opt.sel.hi{color:#fff}
.ui-dd-opt.dis{opacity:.4;cursor:default}
.ui-dd-opt-l{flex:1;white-space:nowrap}
.ui-dd-opt-sub{font-size:11px;color:var(--text-faint,#9a9b9f)}
.ui-dd-opt.hi .ui-dd-opt-sub{color:#cfe3ff}
.ui-dd-check{color:inherit;font-size:11px}
`;
