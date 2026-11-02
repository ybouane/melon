/** Shared editor text controls (font picker) used by BOTH the screenshot and video studios. */
import { useState, type ReactNode } from "react";
import { Ico } from "./filesIcons.js";

export const EDITOR_FONTS = [
  "Inter",
  "Poppins",
  "Playfair Display",
  "Bebas Neue",
  "Caveat",
  "Kalam",
  "Dancing Script",
  "Permanent Marker",
];

export function FontPicker({ value, onChange }: { value: string; onChange: (f: string) => void }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div className="edfont">
      <button className="edfont-btn" style={{ fontFamily: `"${value}"` }} onClick={() => setOpen((o) => !o)}>
        <span>{value}</span>
        <span className="edfont-chev">
          <Ico name="chevronDown" size={14} />
        </span>
      </button>
      {open && (
        <>
          <div className="edfont-scrim" onClick={() => setOpen(false)} />
          <div className="edfont-menu mln-scroll">
            {EDITOR_FONTS.map((f) => (
              <button
                key={f}
                className={`edfont-opt${f === value ? " is-on" : ""}`}
                style={{ fontFamily: `"${f}"` }}
                onClick={() => {
                  onChange(f);
                  setOpen(false);
                }}
              >
                {f}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** CSS for FontPicker — inject once per editor pane (both reuse the same classes). */
export const EDITOR_CONTROLS_CSS = `
.edfont{position:relative}
.edfont-btn{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:7px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-raised);color:var(--text);font-size:13px;cursor:pointer;transition:background var(--dur) var(--ease),border-color var(--dur) var(--ease)}
.edfont-btn:hover{background:var(--bg-hover);border-color:var(--border-strong)}
.edfont-btn:focus-visible{outline:none;box-shadow:var(--ring)}
.edfont-chev{display:inline-flex;color:var(--text-muted)}
.edfont-scrim{position:fixed;inset:0;z-index:40}
.edfont-menu{position:absolute;z-index:41;top:calc(100% + 4px);left:0;right:0;max-height:240px;overflow:auto;background:var(--bg-raised);border:1px solid var(--border);border-radius:10px;box-shadow:var(--shadow-md);padding:5px}
.edfont-opt{display:block;width:100%;text-align:left;padding:7px 9px;border:0;background:transparent;color:var(--text);font-size:15px;border-radius:7px;cursor:pointer}
.edfont-opt:hover{background:var(--bg-hover)}
.edfont-opt.is-on{background:var(--accent-soft)}
.edtextopts{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.edsizerow{display:flex;align-items:center;gap:8px}
`;
