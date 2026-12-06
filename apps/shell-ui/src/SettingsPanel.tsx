import type { Material } from "@melon/bridge";
import { forwardRef } from "react";
import { ENGINES, type Settings } from "./settings.js";

const MATERIALS: { id: Material; name: string; note: string }[] = [
  { id: "acrylic", name: "Acrylic", note: "Frosted glass, blurs the desktop" },
  { id: "mica", name: "Mica", note: "Soft, tinted by your wallpaper" },
  { id: "mica-alt", name: "Mica Alt", note: "A deeper Mica" },
  { id: "none", name: "Solid", note: "No transparency" },
];

interface Props {
  settings: Settings;
  change(patch: Partial<Settings>): void;
  open(url: string): void;
  close(): void;
}

/** Melon's own settings: how the window looks and where searches go. Everything else is Chrome's settings page. */
export const SettingsPanel = forwardRef<HTMLDivElement, Props>(function SettingsPanel({ settings, change, open, close }, ref) {
  return (
    <div ref={ref} className="settings" role="dialog" aria-label="Settings">
      <header>
        <h3>Melon Settings</h3>
        <button aria-label="Close" onClick={close}>
          ✕
        </button>
      </header>
      <section>
        <h4>Window</h4>
        <div className="materials">
          {MATERIALS.map((m) => (
            <button
              key={m.id}
              className={m.id === settings.material ? "on" : ""}
              onClick={() => change({ material: m.id })}
              title={m.note}
            >
              <strong>{m.name}</strong>
              <small>{m.note}</small>
            </button>
          ))}
        </div>
        <label className="slider">
          Space color
          <input type="range" min={0} max={100} value={settings.tint} onChange={(e) => change({ tint: Number(e.target.value) })} />
          <span>{settings.tint}%</span>
        </label>
      </section>
      <section>
        <h4>Search</h4>
        <select value={settings.engine} onChange={(e) => change({ engine: e.target.value })}>
          {ENGINES.map((e) => (
            <option key={e.name}>{e.name}</option>
          ))}
        </select>
      </section>
      <section>
        <h4>Browser</h4>
        <div className="links">
          <button onClick={() => open("chrome://settings")}>Privacy, passwords, languages…</button>
          <button onClick={() => open("chrome://extensions")}>Extensions</button>
          <button onClick={() => open("chrome://history")}>History</button>
        </div>
      </section>
    </div>
  );
});
