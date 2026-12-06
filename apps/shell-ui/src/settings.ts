import { useCallback, useEffect, useState } from "react";
import type { Material } from "@melon/bridge";

export const ENGINES = [
  { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s" },
  { name: "Google", url: "https://www.google.com/search?q=%s" },
  { name: "Bing", url: "https://www.bing.com/search?q=%s" },
  { name: "Brave", url: "https://search.brave.com/search?q=%s" },
  { name: "Ecosia", url: "https://www.ecosia.org/search?q=%s" },
] as const;

export interface Settings {
  /** The window's glass: what shows through the sidebar and edges. */
  material: Material;
  /** How strongly the Space's color covers it, 0 to 100. */
  tint: number;
  engine: string;
  /** The strip above each pane of a split. */
  paneHeaders: boolean;
}

const KEY = "melon.shell.settings";
const DEFAULTS: Settings = { material: "acrylic", tint: 78, engine: ENGINES[0].name, paneHeaders: true };

function load(): Settings {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>) };
  } catch {
    return DEFAULTS;
  }
}

export const searchURL = (s: Settings) => (ENGINES.find((e) => e.name === s.engine) ?? ENGINES[0]).url;

export function useSettings(apply: (material: Material) => void) {
  const [settings, setSettings] = useState(load);
  useEffect(() => localStorage.setItem(KEY, JSON.stringify(settings)), [settings]);
  useEffect(() => apply(settings.material), [apply, settings.material]);
  const change = useCallback((patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch })), []);
  return { settings, change };
}
