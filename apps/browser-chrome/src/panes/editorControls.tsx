/** Shared editor text controls (font picker) used by BOTH the screenshot and video studios. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Ico } from "./filesIcons.js";
import { FONT_GROUPS, STUDIO_FONTS } from "./studioFonts.js";
import { t } from "@melon/i18n";

/** Every face the studios offer (bundled locally, see studioFonts). */
export const EDITOR_FONTS = STUDIO_FONTS.map((f) => f.family);

/** A font menu grouped by style, each name drawn in its own face. Closes on Escape / outside click; arrows move. */
export function FontPicker({ value, onChange }: { value: string; onChange: (f: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    window.addEventListener("pointerdown", onDown, true);
    // Focus the current face so arrows/Return work right away.
    ref.current?.querySelector<HTMLButtonElement>(".edfont-opt.is-on, .edfont-opt")?.focus();
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open, close]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
      ref.current?.querySelector<HTMLButtonElement>(".edfont-btn")?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const opts = [...(ref.current?.querySelectorAll<HTMLButtonElement>(".edfont-opt") ?? [])];
      const i = opts.indexOf(document.activeElement as HTMLButtonElement);
      const n = opts[Math.max(0, Math.min(opts.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
      n?.focus();
    }
  };
  return (
    <div className="edfont" ref={ref} onKeyDown={onKey}>
      <button
        className="edfont-btn"
        style={{ fontFamily: `"${value}"` }}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={(e) => {
          // Stay inside the viewport: open upward when there isn't room for the menu below.
          const r = e.currentTarget.getBoundingClientRect();
          setUp(window.innerHeight - r.bottom < 310 && r.top > window.innerHeight - r.bottom);
          setOpen((o) => !o);
        }}
      >
        <span>{value}</span>
        <span className="edfont-chev">
          <Ico name="chevronDown" size={14} />
        </span>
      </button>
      {open && (
        <div className={`edfont-menu mln-pop mln-scroll${up ? " is-up" : ""}`} role="listbox" aria-label={t("Font")}>
          {FONT_GROUPS.map((g) => (
            <div key={g.id} className="edfont-group">
              <div className="edfont-glabel">{g.label}</div>
              {STUDIO_FONTS.filter((f) => f.group === g.id).map((f) => (
                <button
                  key={f.family}
                  role="option"
                  aria-selected={f.family === value}
                  className={`edfont-opt${f.family === value ? " is-on" : ""}`}
                  style={{ fontFamily: `"${f.family}"`, fontWeight: f.group === "serif" ? 400 : 500 }}
                  onClick={() => {
                    onChange(f.family);
                    close();
                  }}
                >
                  {f.family}
                  {f.family === value && <Ico name="check" size={14} />}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** CSS for FontPicker — inject once per editor pane (both reuse the same classes). */
export const EDITOR_CONTROLS_CSS = `
.edfont{position:relative}
.edfont-btn{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;height:28px;padding-block: 0 0; padding-inline: 10px 8px;border:1px solid var(--border);border-radius:8px;background:var(--bg-raised);color:var(--text);font-size:13.5px;cursor:pointer;transition:background var(--dur) var(--ease),border-color var(--dur) var(--ease)}
.edfont-btn:hover{background:var(--bg-hover);border-color:var(--border-strong)}
.edfont-btn:focus-visible{outline:none;box-shadow:var(--ring)}
.edfont-btn>span:first-child{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.edfont-chev{display:inline-flex;color:var(--text-muted)}
.edfont-menu{position:absolute;z-index:41;top:calc(100% + 4px);inset-inline-start:0;inset-inline-end:0;max-height:300px;overflow:auto;padding:4px}
.edfont-menu.is-up{top:auto;bottom:calc(100% + 4px)}
.edfont-group+.edfont-group{margin-top:2px;padding-top:2px;border-top:1px solid var(--border-subtle)}
.edfont-glabel{padding:6px 9px 3px;font:500 11px/1 var(--font-ui);color:var(--text-faint)}
.edfont-opt{display:flex;align-items:center;justify-content:space-between;width:100%;min-height:30px;text-align: start;padding:5px 9px;border:0;background:transparent;color:var(--text);font-size:15px;border-radius:7px;cursor:pointer;transition:background var(--dur) var(--ease)}
.edfont-opt svg{color:var(--accent-text);flex:none}
.edfont-opt:hover{background:var(--bg-hover)}
.edfont-opt:active{background:var(--bg-active)}
.edfont-opt:focus-visible{outline:none;box-shadow:var(--ring)}
.edfont-opt.is-on{background:var(--accent-soft)}
`;
