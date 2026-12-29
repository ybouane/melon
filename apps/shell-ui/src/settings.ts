import { applyBlocking } from "./contentBlocker.js";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { Host, Material } from "@melon/bridge";
import { DEFAULT_BACKGROUND, parseBackground } from "./spaceBackground.js";
import type { Space } from "./spaces.js";
import { track, useTelemetryHost } from "./telemetry.js";
import { WINDOW_ROLE } from "./windowRole.js";
import { t } from "@melon/i18n";

/** Settings ▸ General ▸ Search engine, in the macOS order with its default first (SettingsDialog.swift GeneralPane). */
export const ENGINES = [
  { name: "Google", url: "https://www.google.com/search?q=%s" },
  { name: "Bing", url: "https://www.bing.com/search?q=%s" },
  { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s" },
  { name: "Brave", url: "https://search.brave.com/search?q=%s" },
] as const;

export interface Settings {
  /** Links from other apps open in Little Melon (Settings ▸ General ▸ Browsing); off opens them as tabs. */
  linksInLittleMelon: boolean;
  /** A playing video moves to Picture in Picture when you switch away from its tab (Settings ▸ General ▸ Browsing). */
  autoPictureInPicture: boolean;
  /** Block ads and trackers (Settings ▸ Privacy); a site can be exempted from the page controls. */
  blockAds: boolean;
  /** Block known malware and phishing sites with Melon's own list (Settings ▸ Privacy ▸ Safe Browsing). */
  localSafeBrowsing: boolean;
  /** Also check sites against Google Safe Browsing (off; only a build with a key offers it). */
  googleSafeBrowsing: boolean;
  /** Ask the Chrome Web Store for newer versions of extensions (Settings ▸ Privacy ▸ Google services). */
  extensionUpdates: boolean;
  /** Translate pages with Google Translate (off until turned on; Settings ▸ Privacy, or the first Translate Page). */
  googleTranslate: boolean;
  /** Offer to translate a page in another language when it loads. */
  offerTranslation: boolean;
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
  /** The search engine's suggestions as you type (every Space's profile; never private windows). */
  searchSuggestions: boolean;
  /** Who a question typed in the command bar goes to, in Quick Ask; "Off" always searches. */
  askProvider: AskProvider;
  /** The page a new window or Space starts on; melon://start is Melon's start page. */
  homepage: string;
  /** The mini apps' theme (terminal, agent, editor…): Match follows the Space's background. */
  toolTheme: "match" | "dark" | "light";
  /** The Space switcher: the Spaces' icons, or the current Space as an orb of its colours (as on macOS). */
  spaceSwitcher: "tiles" | "orbs";
  /** Where the Space switcher sits: along the bottom of the sidebar, or as a column down its left edge. */
  spaceSwitcherPosition: "bottom" | "left";
  /** How a split draws in the sidebar. */
  splitTabs: SplitTabStyle;
}

export const ASK_PROVIDERS = ["ChatGPT", "Claude", "Perplexity"] as const;
export type AskProvider = (typeof ASK_PROVIDERS)[number] | "Off";

/** The chat page that asks `q` right away, for the chosen provider (undefined when asking is off). */
export function askURL(provider: string, q: string): string | undefined {
  const ask = encodeURIComponent(q);
  switch (provider) {
    case "Claude":
      return `https://claude.ai/new?q=${ask}`;
    case "Perplexity":
      return `https://www.perplexity.ai/search?q=${ask}`;
    case "ChatGPT":
      return `https://chatgpt.com/?q=${ask}`;
    default:
      return undefined;
  }
}

/** Whether a command-bar query reads as a question for an AI rather than a search: five or more words, or a question
 * mark at the end (as on macOS). */
export const isQuestion = (q: string) => q.trim().split(/\s+/).length >= 5 || q.trim().endsWith("?");

/** How a split draws in the sidebar (Settings ▸ Appearance ▸ Split tabs), as on macOS. */
export type SplitTabStyle = "hybrid" | "map" | "rows" | "card";
export const SPLIT_TAB_STYLES: { id: SplitTabStyle; title: string; summary: string }[] = [
  { id: "hybrid", title: t("Hybrid"), summary: t("Chips with titles for two columns or two rows, and the grid card once there are three panes or a mix.") },
  { id: "map", title: "Mini-map", summary: t("The split's real shape: every pane is a chip in its place, and a pane that spans two rows is drawn two rows tall.") },
  { id: "rows", title: t("Rows"), summary: t("Like a folder: each pane is a full tab row with its title, marked with where it sits in the split.") },
  { id: "card", title: t("Grid card"), summary: t("One two-line row for any layout: the panes' icons in their positions, the focused pane's title, and the others' names.") },
];

export type Look = "flat" | "gradient" | "aurora" | "glass" | "midnight" | "paper";
export const LOOKS: { id: Look; name: string }[] = [
  { id: "flat", name: t("Flat") },
  { id: "gradient", name: t("Gradient") },
  { id: "aurora", name: t("Aurora") },
  { id: "glass", name: t("Glass") },
  { id: "midnight", name: t("Midnight") },
  { id: "paper", name: t("Paper") },
];

const KEY = "melon.shell.settings";
export const DEFAULTS: Settings = {
  linksInLittleMelon: true,
  autoPictureInPicture: true,
  blockAds: true,
  localSafeBrowsing: true,
  googleSafeBrowsing: false,
  extensionUpdates: true,
  googleTranslate: false,
  offerTranslation: true,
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
  pageCorners: 11,
  archiveHours: 168,
  searchSuggestions: true,
  askProvider: "ChatGPT",
  homepage: "melon://start",
  toolTheme: "match",
  spaceSwitcher: "tiles",
  spaceSwitcherPosition: "bottom",
  splitTabs: "hybrid",
};

/** What Settings ▸ Appearance ▸ Reset Appearance to Defaults puts back. */
export const APPEARANCE_KEYS = [
  "addressBar",
  "tabPill",
  "tabDensity",
  "pageMargin",
  "pageCorners",
  "paneHeaders",
  "toolTheme",
  "spaceSwitcher",
  "spaceSwitcherPosition",
  "splitTabs",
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

// The settings as last saved, for parts of the UI that read one look setting without App passing it down.
let live = load();
const watchers = new Set<() => void>();
const watch = (changed: () => void) => {
  watchers.add(changed);
  return () => void watchers.delete(changed);
};

/** One setting, kept current as Settings changes it. */
export function useSetting<K extends keyof Settings>(key: K): Settings[K] {
  return useSyncExternalStore(watch, () => live[key]);
}

export const searchURL = (s: Settings) => (ENGINES.find((e) => e.name === s.engine) ?? ENGINES[0]).url;

/** The mini apps' theme for a tool page opened in `space` (Settings ▸ Appearance ▸ Mini apps). */
export function toolThemeFor(space: Space | undefined): "light" | "dark" {
  const s = load();
  if (s.toolTheme !== "match") return s.toolTheme;
  // The Space's background decides, as on macOS (Prefs.resolvedToolTheme): its accent says nothing about light or dark.
  return (parseBackground(space?.background) ?? parseBackground(s.look) ?? DEFAULT_BACKGROUND).tone;
}

/** The usage statistics' name for each choice that is counted (Prefs.changed on macOS; enumerated values only). */
const COUNTED: Partial<Record<keyof Settings, [string, (v: never) => string]>> = {
  engine: ["search_engine", String],
  homepage: ["homepage", (v: string) => (v === "melon://start" ? "start" : "custom")],
  askProvider: ["ask_provider", String],
  searchSuggestions: ["search_suggestions", String],
  archiveHours: ["auto_archive_hours", String],
  linksInLittleMelon: ["links_in_little_melon", String],
  autoPictureInPicture: ["auto_pip", String],
  blockAds: ["block_ads", String],
  localSafeBrowsing: ["local_safe_browsing", String],
  googleSafeBrowsing: ["google_safe_browsing", String],
  extensionUpdates: ["extension_updates", String],
  googleTranslate: ["google_translate", String],
  offerTranslation: ["offer_translation", String],
  addressBar: ["address_placement", String],
  tabPill: ["tab_pill_style", String],
  spaceSwitcher: ["space_switcher", String],
  spaceSwitcherPosition: ["space_switcher_position", String],
  tabDensity: ["tab_density", String],
  toolTheme: ["tool_theme", String],
  splitTabs: ["split_tab_style", String],
};

/** With `host`, Chromium's search-suggestions preference follows the setting (every Space's profile). */
export function useSettings(apply: (material: Material) => void, host?: Host) {
  const [settings, setSettings] = useState(load);
  useEffect(() => {
    localStorage.setItem(KEY, JSON.stringify(settings));
    live = settings;
    watchers.forEach((changed) => changed());
  }, [settings]);
  useEffect(() => apply(settings.material), [apply, settings.material]);
  useEffect(() => host?.send({ type: "prefs.set", name: "searchSuggestions", value: settings.searchSuggestions }), [host, settings.searchSuggestions]);
  useEffect(() => host && applyBlocking(host.send, settings.blockAds), [host, settings.blockAds]);
  useEffect(
    () => host?.send({ type: "safeBrowsing.local", enabled: settings.localSafeBrowsing, google: settings.googleSafeBrowsing }),
    [host, settings.localSafeBrowsing, settings.googleSafeBrowsing],
  );
  useEffect(() => host?.send({ type: "extensions.updates", enabled: settings.extensionUpdates }), [host, settings.extensionUpdates]);
  useTelemetryHost(host, WINDOW_ROLE === "primary");
  const change = useCallback((patch: Partial<Settings>) => {
    for (const [key, value] of Object.entries(patch) as [keyof Settings, never][]) {
      const counted = COUNTED[key];
      if (counted && live[key] !== value) track("setting_change", { setting: counted[0], value: counted[1](value) });
    }
    setSettings((s) => ({ ...s, ...patch }));
  }, []);
  return { settings, change };
}
