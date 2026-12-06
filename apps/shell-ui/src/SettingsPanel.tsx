import type { Host, Material } from "@melon/bridge";
import { Account } from "./Account.js";
import { Connections } from "./Connections.js";
import { UpdatesSection, type Update } from "./Updates.js";
import { forwardRef, useState } from "react";
import { Icon } from "./icons.js";
import { ENGINES, LOOKS, type Settings } from "./settings.js";
import type { Space } from "./spaces.js";

const MATERIALS: { id: Material; name: string; note: string }[] = [
  { id: "acrylic", name: "Acrylic", note: "Frosted glass, blurs the desktop" },
  { id: "mica", name: "Mica", note: "Soft, tinted by your wallpaper" },
  { id: "mica-alt", name: "Mica Alt", note: "A deeper Mica" },
  { id: "none", name: "Solid", note: "No transparency" },
];

const SHORTCUTS: [string, string][] = [
  ["Go somewhere, search, run a command", "Ctrl T  ·  Ctrl K"],
  ["Edit the address", "Ctrl L"],
  ["Close tab", "Ctrl W"],
  ["Reopen closed tab", "Ctrl Shift T"],
  ["Switch to a recent tab", "Ctrl Tab"],
  ["Go to tab 1–8, last tab", "Ctrl 1–8, Ctrl 9"],
  ["Reload", "Ctrl R"],
  ["Find in page", "Ctrl F"],
  ["Open in a split", "Alt Enter (command bar)"],
  ["Open in the background", "Ctrl Enter (command bar)"],
  ["Zoom in, out, reset", "Ctrl +  ·  Ctrl −  ·  Ctrl 0"],
  ["Developer tools", "F12  ·  Ctrl Shift I"],
  ["Look at a link in Little Melon", "Shift or Alt click"],
  ["Settings", "Ctrl ,"],
];

const SECTIONS = [
  { id: "general", name: "General", icon: "gear" },
  { id: "appearance", name: "Appearance", icon: "sparkles" },
  { id: "spaces", name: "Spaces", icon: "folder" },
  { id: "account", name: "Account & Sync", icon: "lock" },
  { id: "connections", name: "Connections", icon: "globe" },
  { id: "shortcuts", name: "Shortcuts", icon: "terminal" },
  { id: "privacy", name: "Privacy", icon: "lock" },
  { id: "about", name: "About Melon", icon: "globe" },
] as const;

type Section = (typeof SECTIONS)[number]["id"];

interface Props {
  host: Host;
  update: Update;
  quit(): void;
  settings: Settings;
  change(patch: Partial<Settings>): void;
  spaces: readonly Space[];
  newSpace(): void;
  editSpace(id: string): void;
  open(url: string): void;
  close(): void;
}

const Link = ({ label, note, run }: { label: string; note?: string; run(): void }) => (
  <button className="link" onClick={run}>
    <span>
      {label}
      {note && <small>{note}</small>}
    </span>
    <Icon name="chevron.right" size={12} />
  </button>
);

/** Melon's own settings, grouped as on macOS. What Chrome already does is one click away on its own pages. */
export const SettingsPanel = forwardRef<HTMLDivElement, Props>(function SettingsPanel(
  { host, update, quit, settings, change, spaces, newSpace, editSpace, open, close },
  ref,
) {
  const [section, setSection] = useState<Section>("general");
  const chromium = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? "";
  return (
    <div ref={ref} className="settings" role="dialog" aria-label="Settings">
      <nav>
        {SECTIONS.map((s) => (
          <button key={s.id} className={s.id === section ? "on" : undefined} onClick={() => setSection(s.id)}>
            <Icon name={s.icon} size={15} />
            {s.name}
          </button>
        ))}
      </nav>
      <div className="pane">
        <header>
          <h3>{SECTIONS.find((s) => s.id === section)!.name}</h3>
          <button aria-label="Close" onClick={close}>
            ✕
          </button>
        </header>
        {section === "general" && (
          <>
            <h4>Search</h4>
            <select value={settings.engine} onChange={(e) => change({ engine: e.target.value })}>
              {ENGINES.map((e) => (
                <option key={e.name}>{e.name}</option>
              ))}
            </select>
            <h4>Browser</h4>
            <div className="links">
              <Link label="Startup, languages, downloads" note="Chrome's settings" run={() => open("chrome://settings")} />
              <Link label="Downloads location" run={() => open("chrome://settings/downloads")} />
              <Link label="Languages and spelling" run={() => open("chrome://settings/languages")} />
              <Link label="Import from another browser" note="Bookmarks, history, passwords" run={() => open("chrome://settings/importData")} />
              <Link label="Extensions" run={() => open("chrome://extensions")} />
              <Link label="History" run={() => open("chrome://history")} />
            </div>
          </>
        )}
        {section === "appearance" && (
          <>
            <h4>Background</h4>
            <div className="looks">
              {LOOKS.map((l) => (
                <button key={l.id} className={l.id === settings.look ? "on" : ""} onClick={() => change({ look: l.id })}>
                  <span className={`preview look-${l.id}`}>
                    <i />
                    <i />
                    <i />
                    <b />
                  </span>
                  <span className="radio">
                    <em className={l.id === settings.look ? "on" : ""} />
                    {l.name}
                  </span>
                </button>
              ))}
            </div>
            <label className="slider">
              Grain
              <input type="range" min={0} max={100} value={settings.grain} onChange={(e) => change({ grain: Number(e.target.value) })} />
              <span>{settings.grain}%</span>
            </label>
            <div className="option">
              Address bar
              <select value={settings.addressBar} onChange={(e) => change({ addressBar: e.target.value as "top" | "sidebar" })}>
                <option value="top">Above page</option>
                <option value="sidebar">In sidebar</option>
              </select>
            </div>
            <h4>Window</h4>
            <div className="materials">
              {MATERIALS.map((m) => (
                <button key={m.id} className={m.id === settings.material ? "on" : ""} onClick={() => change({ material: m.id })} title={m.note}>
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
            <h4>Splits</h4>
            <label className="check">
              <input type="checkbox" checked={settings.paneHeaders} onChange={(e) => change({ paneHeaders: e.target.checked })} />
              Show a header above each pane
            </label>
          </>
        )}
        {section === "spaces" && (
          <>
            <div className="links">
              {spaces.map((s) => (
                <Link key={s.id} label={`${s.icon ?? ""} ${s.name}`.trim()} note={s.folder?.path ?? "No folder"} run={() => editSpace(s.id)} />
              ))}
            </div>
            <button className="add" onClick={newSpace}>
              <Icon name="plus" size={13} /> New Space
            </button>
          </>
        )}
        {section === "account" && <Account host={host} />}
        {section === "connections" && <Connections host={host} />}
        {section === "shortcuts" && (
          <table>
            <tbody>
              {SHORTCUTS.map(([what, keys]) => (
                <tr key={what}>
                  <td>{what}</td>
                  <td>
                    <kbd>{keys}</kbd>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {section === "privacy" && (
          <div className="links">
            <Link label="Clear browsing data" run={() => open("chrome://settings/clearBrowserData")} />
            <Link label="Cookies and site data" run={() => open("chrome://settings/cookies")} />
            <Link label="Site permissions" run={() => open("chrome://settings/content")} />
            <Link label="Passwords" note="Saved on this computer, encrypted" run={() => open("chrome://password-manager/passwords")} />
            <Link label="Security" run={() => open("chrome://settings/security")} />
          </div>
        )}
        {section === "about" && (
          <>
            <p className="about">
              <strong>Melon</strong>
              <br />
              The browser built around your projects.
              <br />
              <small>Chromium {chromium}</small>
            </p>
            <UpdatesSection update={update} quit={quit} />
            <div className="links">
              <Link label="Version details" run={() => open("chrome://version")} />
              <Link label="Open source licenses" run={() => open("chrome://credits")} />
            </div>
          </>
        )}
      </div>
    </div>
  );
});
