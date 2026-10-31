/** Shared editor text controls (font picker) used by BOTH the screenshot and video studios. */
import { useState, type ReactNode } from "react";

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
        <span className="edfont-chev">⌄</span>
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
.edfont-btn{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:7px 10px;border:1px solid var(--border,#34353a);border-radius:8px;background:var(--bg-raised,#202126);color:var(--text,#e6e7ea);font-size:13px;cursor:pointer}
.edfont-chev{opacity:.6;font-size:11px}
.edfont-scrim{position:fixed;inset:0;z-index:40}
.edfont-menu{position:absolute;z-index:41;top:calc(100% + 4px);left:0;right:0;max-height:240px;overflow:auto;background:var(--bg-raised,#202126);border:1px solid var(--border,#34353a);border-radius:10px;box-shadow:0 12px 30px rgba(0,0,0,.45);padding:5px}
.edfont-opt{display:block;width:100%;text-align:left;padding:7px 9px;border:0;background:transparent;color:var(--text,#e6e7ea);font-size:15px;border-radius:7px;cursor:pointer}
.edfont-opt:hover{background:var(--bg-hover,#2a2b30)}
.edfont-opt.is-on{background:#2f5b97;color:#fff}
.edtextopts{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.edsizerow{display:flex;align-items:center;gap:8px}
`;
