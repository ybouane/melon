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
  /** The window's background style, as on macOS. */
  look: Look;
  /** Film grain over the background, 0 to 100. */
  grain: number;
  /** Where the address and the navigation buttons sit. */
  addressBar: "top" | "sidebar";
  /** How the selected tab reads in the sidebar: a translucent pill, or a solid light one (as on macOS). */
  tabPill: "soft" | "solid";
  /** How tall the sidebar's tab rows are. */
  tabDensity: "compact" | "regular" | "comfortable";
  /** The space around the page and between the panes of a split, in points (3 to 18). */
  pageMargin: number;
  /** The page's corner radius, in points (0 to 22). */
  pageCorners: number;
  /** Tabs left alone this many hours go to the archive; 0 never archives. */
  archiveHours: number;
}

export type Look = "flat" | "gradient" | "aurora" | "glass" | "midnight" | "paper";
export const LOOKS: { id: Look; name: string }[] = [
  { id: "flat", name: "Flat" },
  { id: "gradient", name: "Gradient" },
  { id: "aurora", name: "Aurora" },
  { id: "glass", name: "Glass" },
  { id: "midnight", name: "Midnight" },
  { id: "paper", name: "Paper" },
];

const KEY = "melon.shell.settings";
export const DEFAULTS: Settings = {
  material: "acrylic",
  tint: 78,
  engine: ENGINES[0].name,
  paneHeaders: true,
  look: "gradient",
  grain: 50,
  addressBar: "top",
  tabPill: "soft",
  tabDensity: "regular",
  pageMargin: 8,
  pageCorners: 10,
  archiveHours: 12,
};

/** What Settings ▸ Appearance ▸ Reset Appearance to Defaults puts back. */
export const APPEARANCE_KEYS = [
  "addressBar",
  "tabPill",
  "tabDensity",
  "pageMargin",
  "pageCorners",
  "paneHeaders",
  "material",
  "tint",
  "grain",
] as const satisfies readonly (keyof Settings)[];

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
