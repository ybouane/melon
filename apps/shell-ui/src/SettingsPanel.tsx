import type { ChromePref, ChromePrivacyPref, Host, Material } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Account } from "./Account.js";
import { AgentsPane } from "./AgentsSettings.js";
import { ConnectionsWindow } from "./ConnectionsWindow.js";
import { ImportPanel, useImport } from "./ImportPanel.js";
import { showMenu } from "./menu.js";
import { isCustomized, onShortcutsChange, resetAllShortcuts, resetShortcut, setCustomKeys, setCustomPriority } from "./shortcutPrefs.js";
import { effectiveKeys, effectivePriority, keyLabel, SHORTCUTS as SHORTCUT_TABLE, type Combo, type Priority, type Shortcut } from "./shortcuts.js";
import { callCore } from "./core.js";
import { track, useTelemetry } from "./telemetry.js";
import type { Update } from "./Updates.js";
import { APPEARANCE_KEYS, ASK_PROVIDERS, DEFAULTS, ENGINES, type AskProvider, type Settings } from "./settings.js";
import { accentOf, type Space } from "./spaces.js";
import { SplitStylePicker } from "./SplitGroup.js";
import { DEFAULT_BACKGROUND, parseBackground } from "./spaceBackground.js";
import {
  Card,
  Field,
  Line,
  PageRow,
  PointsSlider,
  Popup,
  Row,
  Section,
  Segmented,
  SoftButton,
  Toggle,
  type LineName,
} from "./settingsKit.js";
import "./settings.css";
import { onLinux, OS } from "./os";

/** The panes, in the macOS order, with its icon tiles and their colours (SettingsDialog.Pane). */
const PANES = [
  { id: "general", title: "General", glyph: "gearshape.fill", tint: "#9AA4B2" },
  { id: "appearance", title: "Appearance", glyph: "paintpalette.fill", tint: "#F0A0C8" },
  { id: "spaces", title: "Spaces", glyph: "square.grid.2x2.fill", tint: "#8FD1C7" },
  { id: "shortcuts", title: "Shortcuts", glyph: "keyboard.fill", tint: "#F5A97D", gap: true },
  { id: "account", title: "Account & Sync", glyph: "person.crop.circle.fill", tint: "#7DB7F5" },
  { id: "privacy", title: "Privacy", glyph: "hand.raised.fill", tint: "#6FD3A8" },
  { id: "importing", title: "Import", glyph: "square.and.arrow.down.fill", tint: "#F5C47D" },
  { id: "connections", title: "Connections", glyph: "network", tint: "#A8A0F5" },
  { id: "remoteAccess", title: "Remote Access", glyph: "lock.shield.fill", tint: "#8FC7E8" },
  { id: "agents", title: "Agents", glyph: "sparkles", tint: "#C7A0F0", gap: true },
  { id: "about", title: "About Melon", glyph: "info.circle.fill", tint: "#8FD19E" },
  { id: "advanced", title: "Advanced", glyph: "slider.horizontal.3", tint: "#B9B9C2" },
] as const satisfies readonly { id: string; title: string; glyph: LineName; tint: string; gap?: boolean }[];

export type SettingsPane = (typeof PANES)[number]["id"];

interface Props {
  host: Host;
  update: Update;
  quit(): void;
  settings: Settings;
  change(patch: Partial<Settings>): void;
  spaces: readonly Space[];
  /** The Space in front, and how many tabs each Space has (for Settings ▸ Spaces). */
  currentSpace?: string;
  tabCounts: Readonly<Record<string, number>>;
  switchSpace(id: string): void;
  /** Reads the Spaces again (after Settings ▸ Spaces reordered them in the Core). */
  reloadSpaces?(): Promise<void> | void;
  deleteSpace?(id: string): Promise<void>;
  /** The profile imports land in: the current Space's. */
  profile: string;
  newSpace(): void;
  editSpace(id: string): void;
  open(url: string): void;
  close(): void;
  /** The pane it opens on (General when not given). */
  initialPane?: SettingsPane;
  /** Report a problem (Settings ▸ Privacy), over Settings. */
  reportProblem?(): void;
}

/** Melon's own settings, laid out as the macOS dialog: the panes in a sidebar, each a column of sections. */
export const SettingsPanel = forwardRef<HTMLDivElement, Props>(function SettingsPanel(props, ref) {
  const [pane, setPaneState] = useState<SettingsPane>(props.initialPane ?? "general");
  useEffect(() => track("settings_open", { pane }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const scroller = useRef<HTMLDivElement>(null);
  // Each pane opens at its top, as macOS swaps the scroll view's content.
  const setPane = (next: SettingsPane) => {
    setPaneState(next);
    if (scroller.current) scroller.current.scrollTop = 0;
  };
  const current = PANES.find((p) => p.id === pane)!;
  const version = props.update.status?.current;
  // Connections ▸ Open…: macOS opens the Connections window; here it takes the dialog's place until closed.
  const [connections, setConnections] = useState(false);
  if (connections)
    return (
      <div ref={ref} className="sd cw" role="dialog" aria-label="Connections">
        <ConnectionsWindow host={props.host} close={() => setConnections(false)} openSpace={props.switchSpace} />
      </div>
    );
  return (
    <div ref={ref} className="sd" role="dialog" aria-label="Settings">
      <nav className="sd-nav">
        <div className="sd-brand">
          <img src="appicon.png" alt="" width={26} height={26} draggable={false} />
          <span>Settings</span>
        </div>
        {PANES.map((p) => (
          <div key={p.id} className="sd-navslot" style={"gap" in p && p.gap ? { marginBottom: 10 } : undefined}>
            <button className={p.id === pane ? "sd-navitem on" : "sd-navitem"} aria-current={p.id === pane ? "page" : undefined} onClick={() => setPane(p.id)}>
              <span className="sd-navtile" style={{ background: p.tint, color: "rgb(0 0 0 / 75%)" }}>
                <Line name={p.glyph} size={13} weight="semibold" />
              </span>
              <span>{p.title}</span>
            </button>
          </div>
        ))}
        <span className="sd-grow" />
        {/* The product version, as macOS shows it; About has the Chromium base too. */}
        <span className="sd-version">{version ? `Melon ${version.split("-").pop()}` : "Melon"}</span>
      </nav>
      <div className="sd-main">
        <header className="sd-head">
          <h2 key={pane}>{current.title}</h2>
          <button className="sd-close" aria-label="Close Settings" title="Close Settings" onClick={props.close}>
            <Line name="xmark" size={12} weight="bold" />
          </button>
        </header>
        <div className="sd-scroll" ref={scroller}>
          <div className="sd-pane" key={pane}>
            {pane === "general" && <GeneralPane {...props} />}
            {pane === "appearance" && <AppearancePane {...props} />}
            {pane === "spaces" && <SpacesPane {...props} />}
            {pane === "shortcuts" && <ShortcutsPane host={props.host} />}
            {pane === "account" && <Account host={props.host} spaces={props.spaces} reloadSpaces={props.reloadSpaces} />}
            {pane === "privacy" && <PrivacyPane {...props} />}
            {pane === "importing" && <ImportPane host={props.host} profile={props.profile} />}
            {pane === "connections" && <ConnectionsPane go={setPane} open={() => setConnections(true)} />}
            {pane === "remoteAccess" && <RemoteAccessPane />}
            {pane === "agents" && <AgentsPane host={props.host} />}
            {pane === "about" && <AboutPane {...props} />}
            {pane === "advanced" && <AdvancedPane {...props} />}
          </div>
        </div>
      </div>
    </div>
  );
});

// MARK: - General

const ARCHIVE = [12, 24, 168, 720, 0].map((h) => ({
  id: h,
  title: h === 0 ? "Never" : h === 168 ? "7 days" : h === 720 ? "30 days" : `${h} hours`,
}));

const ASK_OPTIONS: { id: AskProvider; title: string }[] = [...ASK_PROVIDERS.map((p) => ({ id: p, title: p })), { id: "Off", title: "Off (always search)" }];

/** What Windows doesn't have yet, said the same way on every greyed-out row. */
const NOT_YET = `Not available on ${OS} yet.`;

/**
 * Chromium's own preferences (Memory Saver, search suggestions, and the Privacy switches this build has: Safe Browsing,
 * Translate, Cast), as the engine has them; null until it answers.
 */
function useChromePrefs(host: Host) {
  const [prefs, setPrefs] = useState<(Record<ChromePref, boolean> & Partial<Record<ChromePrivacyPref, boolean>> & { safeBrowsingKey?: boolean }) | null>(null);
  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type !== "prefs.state") return;
      const { type: _, ...state } = e;
      setPrefs(state);
      launchPrefs ??= state;
    });
    host.send({ type: "prefs.get" });
    return stop;
  }, [host]);
  const set = (name: ChromePref | ChromePrivacyPref, value: boolean) => {
    setPrefs((now) => (now ? { ...now, [name]: value } : now));
    host.send({ type: "prefs.set", name, value });
  };
  return { prefs, set };
}
/** The engine's switches as this run started with them (Cast takes a change at the next launch). */
let launchPrefs: Partial<Record<ChromePref | ChromePrivacyPref, boolean>> | undefined;

function GeneralPane({ settings, change, host }: Props) {
  const chrome = useChromePrefs(host);
  const [homepage, setHomepage] = useState(settings.homepage);
  // Committed on Enter, on leaving the field, and when the pane goes (as on macOS).
  const latest = useRef({ homepage, saved: settings.homepage, change });
  latest.current = { homepage, saved: settings.homepage, change };
  const commitHomepage = () => {
    const h = latest.current.homepage.trim();
    if (h && h !== latest.current.saved) latest.current.change({ homepage: h });
  };
  useEffect(() => () => commitHomepage(), []);
  return (
    <>
      <Section title="Search" footer="Type five or more words, or end with a question mark, and Enter asks it in a small Quick Ask window. Shorter queries search the web.">
        <Card>
          <Row icon="magnifyingglass" title="Search engine" reset={() => change({ engine: DEFAULTS.engine })}>
            <Popup label="Search engine" options={ENGINES.map((e) => ({ id: e.name as string, title: e.name }))} value={settings.engine} set={(engine) => change({ engine })} />
          </Row>
          <Row
            icon="text.magnifyingglass"
            title="Search suggestions"
            detail={`Suggestions from ${settings.engine} as you type. Never in private windows.`}
            reset={() => change({ searchSuggestions: DEFAULTS.searchSuggestions })}
          >
            <Toggle label="Search suggestions" on={settings.searchSuggestions} set={(searchSuggestions) => change({ searchSuggestions })} />
          </Row>
          <Row icon="sparkles" title="Ask questions with" reset={() => change({ askProvider: DEFAULTS.askProvider })}>
            <Popup label="Ask questions with" options={ASK_OPTIONS} value={settings.askProvider} set={(askProvider) => change({ askProvider })} />
          </Row>
        </Card>
      </Section>
      <Section title="New tabs">
        <Card>
          <Row
            icon="house"
            title="Homepage"
            detail="melon://start is Melon's start page."
            reset={() => {
              setHomepage(DEFAULTS.homepage);
              change({ homepage: DEFAULTS.homepage });
            }}
          >
            <Field value={homepage} set={setHomepage} commit={commitHomepage} width={220} label="Homepage" />
          </Row>
        </Card>
      </Section>
      <Section
        title="Tabs"
        footer="Pinned tabs and tabs in folders are never archived. Find archived tabs with the archive button at the bottom of the sidebar, or by right-clicking the sidebar. Memory Saver unloads a tab you haven't looked at for a few hours (it stays in the sidebar and reloads when you open it); tabs playing sound or sharing your camera, microphone or screen are kept."
      >
        <Card>
          <Row icon="archivebox" title="Archive tabs after" reset={() => change({ archiveHours: DEFAULTS.archiveHours })}>
            <Popup label="Archive tabs after" options={ARCHIVE} value={settings.archiveHours} set={(archiveHours) => change({ archiveHours })} />
          </Row>
          {chrome.prefs && (
            <Row icon="memorychip" title="Memory Saver" reset={() => chrome.set("memorySaver", true)}>
              <Toggle label="Memory Saver" on={chrome.prefs.memorySaver} set={(on) => chrome.set("memorySaver", on)} />
            </Row>
          )}
        </Card>
      </Section>
      <Section title="Browsing">
        <Card>
          <Row icon="macwindow.on.rectangle" title="Open links from other apps in Little Melon" detail="Off opens them as tabs." reset={() => change({ linksInLittleMelon: DEFAULTS.linksInLittleMelon })}>
            <Toggle label="Open links from other apps in Little Melon" on={settings.linksInLittleMelon} set={(linksInLittleMelon) => change({ linksInLittleMelon })} />
          </Row>
          <Row icon="pip" title="Picture in Picture when you switch tabs" detail="A playing video keeps playing in a small window." reset={() => change({ autoPictureInPicture: DEFAULTS.autoPictureInPicture })}>
            <Toggle label="Picture in Picture when you switch tabs" on={settings.autoPictureInPicture} set={(autoPictureInPicture) => change({ autoPictureInPicture })} />
          </Row>
        </Card>
      </Section>
      <DefaultBrowser host={host} />
    </>
  );
}

/** Whether Melon opens links from other apps, with the button to make it so (Windows' Default apps settings confirm it). */
function DefaultBrowser({ host }: { host: Host }) {
  const [isDefault, setIsDefault] = useState<boolean | null>(null);
  const [asking, setAsking] = useState(false);
  // The browser links open in until then, and whether the system's settings were opened without the choice being made.
  const [current, setCurrent] = useState<string>();
  const [tried, setTried] = useState(false);
  const askedRef = useRef(false);
  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type === "browser.default") {
        setIsDefault(e.isDefault);
        setCurrent(e.current);
        if (e.isDefault) {
          setAsking((was) => (was && track("default_browser_set", { ok: true }), false));
          setTried(false);
        } else if (askedRef.current) setTried(true);
      }
    });
    host.send({ type: "browser.default" });
    // Back from Windows' default-apps settings: look again.
    const again = () => {
      host.send({ type: "browser.default" });
      setAsking(false);
    };
    window.addEventListener("focus", again);
    return () => {
      stop();
      window.removeEventListener("focus", again);
    };
  }, [host]);
  if (isDefault === null) return null;
  return (
    <Section title="Default browser">
      <Card>
        <Row
          icon="link"
          iconColor={isDefault ? "#6FD3A8" : undefined}
          title={isDefault ? "Melon is your default browser" : "Make Melon the default browser"}
          detail={
            isDefault
              ? "Links from Mail, Teams and other apps open in Melon."
              : tried && !onLinux
                ? "Windows only lets you make this choice yourself: in Default apps, open Melon and press Set default."
                : `Links from other apps open in ${current ?? "another browser"} now. ${onLinux ? "Your desktop may ask you to confirm." : "Windows asks you to confirm."}`
          }
        >
          {isDefault ? (
            <span className="sd-ok">
              <Line name="checkmark.circle.fill" size={14} />
            </span>
          ) : (
            <SoftButton
              disabled={asking}
              onClick={() => {
                setAsking(true);
                askedRef.current = true;
                host.send({ type: "browser.makeDefault" });
              }}
            >
              {asking ? "Waiting…" : tried ? "Open Default Apps" : "Make Default"}
            </SoftButton>
          )}
        </Row>
      </Card>
    </Section>
  );
}

// MARK: - Appearance

/** The window's glass on Windows (the one Appearance row macOS doesn't have: there it is always the system's material). */
const MATERIALS: { id: Material; title: string }[] = [
  { id: "acrylic", title: "Acrylic" },
  { id: "mica", title: "Mica" },
  { id: "mica-alt", title: "Mica Alt" },
  { id: "none", title: "Clear" },
];
const MATERIAL_NOTE: Partial<Record<Material, string>> = {
  acrylic: "How Glass Spaces show the desktop: frosted, blurred.",
  mica: "How Glass Spaces show the desktop: soft, tinted by your wallpaper.",
  "mica-alt": "How Glass Spaces show the desktop: a deeper Mica.",
  none: "How Glass Spaces show the desktop: see-through, without blur.",
};

function AppearancePane({ settings, change }: Props) {
  const reset = <K extends keyof Settings>(key: K) => () => change({ [key]: DEFAULTS[key] } as Partial<Settings>);
  return (
    <>
      <Section
        title="Layout"
        footer="Each Space has its own color and background: right-click it in the sidebar and choose Edit Space. Double-click a setting to put it back to its default."
      >
        <Card>
          <Row icon="rectangle.topthird.inset.filled" title="Address bar" reset={reset("addressBar")}>
            <Segmented
              label="Address bar"
              options={[
                { id: "top", title: "Above page" },
                { id: "sidebar", title: "In sidebar" },
              ]}
              value={settings.addressBar}
              set={(addressBar) => change({ addressBar })}
            />
          </Row>
          {settings.addressBar === "sidebar" && (
            <Row
              icon="sidebar.left"
              title="In the sidebar"
              detail="The field follows the focused pane. In a split, each pane keeps a small label, and a mini map in the field shows which pane it means."
            />
          )}
          <Row icon="capsule" title="Active tab" reset={reset("tabPill")}>
            <Segmented
              label="Active tab"
              options={[
                { id: "soft", title: "Soft" },
                { id: "solid", title: "Solid" },
              ]}
              value={settings.tabPill}
              set={(tabPill) => change({ tabPill })}
            />
          </Row>
          <Row icon="list.bullet" title="Tab rows" reset={reset("tabDensity")}>
            <Segmented
              label="Tab rows"
              options={[
                { id: "compact", title: "Compact" },
                { id: "regular", title: "Regular" },
                { id: "comfortable", title: "Comfortable" },
              ]}
              value={settings.tabDensity}
              set={(tabDensity) => change({ tabDensity })}
            />
          </Row>
          <Row icon="circle.grid.2x1" title="Space switcher" reset={reset("spaceSwitcher")}>
            <Segmented
              label="Space switcher"
              options={[
                { id: "tiles", title: "Icons" },
                { id: "orbs", title: "Orbs" },
              ]}
              value={settings.spaceSwitcher}
              set={(spaceSwitcher) => change({ spaceSwitcher })}
            />
          </Row>
          <Row icon="sidebar.left" title="Switcher position" reset={reset("spaceSwitcherPosition")}>
            <Segmented
              label="Space switcher position"
              options={[
                { id: "bottom", title: "Bottom" },
                { id: "left", title: "Left" },
              ]}
              value={settings.spaceSwitcherPosition}
              set={(spaceSwitcherPosition) => change({ spaceSwitcherPosition })}
            />
          </Row>
          <Row icon="rectangle.inset.filled" title="Page margin" reset={reset("pageMargin")}>
            <PointsSlider label="Page margin" min={3} max={18} value={settings.pageMargin} set={(pageMargin) => change({ pageMargin })} />
          </Row>
          <Row icon="app" title="Page corners" reset={reset("pageCorners")}>
            <PointsSlider label="Page corners" min={0} max={22} value={settings.pageCorners} set={(pageCorners) => change({ pageCorners })} />
          </Row>
          {/* Windows only: which of the system's materials Glass Spaces use. */}
          <Row icon="macwindow" title="Glass material" detail={MATERIAL_NOTE[settings.material]} reset={reset("material")}>
            <Segmented label="Glass material" options={MATERIALS} value={settings.material} set={(material) => change({ material })} />
          </Row>
        </Card>
      </Section>
      <Section title="Split tabs">
        <Card>
          <SplitStylePicker label="Split tabs" value={settings.splitTabs} set={(splitTabs) => change({ splitTabs })} background={parseBackground(settings.look) ?? DEFAULT_BACKGROUND} />
        </Card>
      </Section>
      <Section title="Mini apps">
        <Card>
          <Row icon="terminal" title="Theme" reset={reset("toolTheme")}>
            <Segmented
              label="Mini apps theme"
              options={[
                { id: "match", title: "Match" },
                { id: "dark", title: "Dark" },
                { id: "light", title: "Light" },
              ]}
              value={settings.toolTheme}
              set={(toolTheme) => change({ toolTheme })}
            />
          </Row>
        </Card>
      </Section>
      <div>
        <SoftButton onClick={() => change(Object.fromEntries(APPEARANCE_KEYS.map((k) => [k, DEFAULTS[k]])) as Partial<Settings>)}>
          Reset Appearance to Defaults
        </SoftButton>
      </div>
    </>
  );
}

// MARK: - Spaces

/** Every Space in the switcher's order, to reorder (drag a row, or its arrows), edit, switch to, or delete, and a new one. */
function SpacesPane({ host, spaces, currentSpace, tabCounts, switchSpace, editSpace, newSpace, reloadSpaces, deleteSpace }: Props) {
  // The order while a move is on its way to the Core (and until the Spaces are read again).
  const [order, setOrder] = useState<string[] | null>(null);
  // The row being dragged, its slot when the drag began, and how far it sits from its current slot (the live offset).
  const [drag, setDrag] = useState<{ id: string; start: number; offset: number } | null>(null);

  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useMemo(() => {
    if (!order) return spaces;
    const byId = new Map(spaces.map((s) => [s.id, s]));
    const ordered = order.flatMap((id) => byId.get(id) ?? []);
    return [...ordered, ...spaces.filter((s) => !order.includes(s.id))];
  }, [spaces, order]);
  useEffect(() => setOrder(null), [spaces]);

  const reorder = (ids: string[]) => {
    setOrder(ids);
    setError(null);
    callCore(host, "spaces.reorder", { order: ids })
      .then(() => reloadSpaces?.())
      .catch((e: Error) => {
        setOrder(null);
        setError(e.message);
      });
  };
  const move = (id: string, by: number) => {
    const ids = list.map((s) => s.id);
    const i = ids.indexOf(id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    reorder(ids);
  };
  /** A row's height plus the card's hairline between rows: one step of a drag (SpacesSettings.swift). */
  const STEP = 53;
  /** Drag a row up or down: the list reorders live as it passes other rows, and the order is saved on release. */
  const dragTo = (id: string, dy: number) => {
    const ids = list.map((s) => s.id);
    const current = ids.indexOf(id);
    if (current < 0) return;
    const start = drag?.id === id ? drag.start : current;
    const target = Math.min(Math.max(start + Math.round(dy / STEP), 0), ids.length - 1);
    if (target !== current) {
      ids.splice(current, 1);
      ids.splice(target, 0, id);
      setOrder(ids);
    }
    setDrag({ id, start, offset: dy - (target - start) * STEP });
  };
  const endDrag = () => {
    if (drag && list.findIndex((s) => s.id === drag.id) !== drag.start) reorder(list.map((s) => s.id));
    setDrag(null);
  };
  const live = useRef({ dragTo, endDrag, edit: editSpace });
  live.current = { dragTo, endDrag, edit: (id: string) => deleting !== id && editSpace(id) };

  const detail = (s: Space) => {
    const where = s.folder?.ssh
      ? s.folder.path
        ? `${s.folder.ssh}: ${s.folder.path}`
        : s.folder.ssh
      : s.folder?.environmentId
        ? s.folder.path
          ? `Melon Server: ${s.folder.path}`
          : "On a Melon Server"
        : s.folder?.path || "No folder";
    const n = tabCounts[s.id] ?? 0;
    return `${where} · ${n === 1 ? "1 tab" : `${n} tabs`}`;
  };
  return (
    <>
      <Section
        title="Your Spaces"
        footer="Click a Space to edit its name, icon, colours and location. Drag one up or down to reorder; the order is the Space switcher's, left to right."
      >
        {list.length === 0 ? (
          <Card className="sd-empty">No Spaces yet.</Card>
        ) : (
          <Card>
            {list.map((s, index) => {
              const active = s.id === currentSpace;
              const n = tabCounts[s.id] ?? 0;
              const lifted = drag?.id === s.id;
              return (
                <div
                  key={s.id}
                  className={lifted ? "sd-spacerow dragging" : drag ? "sd-spacerow moving" : "sd-spacerow"}
                  style={{ "--c": accentOf(s), translate: lifted ? `0 ${drag.offset}px` : undefined } as React.CSSProperties}
                  onPointerDown={(e) => {
                    if (e.button !== 0 || deleting === s.id || (e.target as HTMLElement).closest("button, .sd-confirm")) return;
                    // Followed on the window: the row moves in the list while it is dragged.
                    const y = e.clientY;
                    let moved = false;
                    const move = (m: PointerEvent) => {
                      if (!moved && Math.abs(m.clientY - y) < 4) return;
                      moved = true;
                      live.current.dragTo(s.id, m.clientY - y);
                    };
                    const up = () => {
                      window.removeEventListener("pointermove", move);
                      window.removeEventListener("pointerup", up);
                      window.removeEventListener("pointercancel", up);
                      if (moved) live.current.endDrag();
                      else live.current.edit(s.id);
                    };
                    window.addEventListener("pointermove", move);
                    window.addEventListener("pointerup", up);
                    window.addEventListener("pointercancel", up);
                  }}
                >
                  <span className="sd-grip" title="Drag up or down to reorder">
                    <Line name="line.3.horizontal" size={13} weight="semibold" />
                  </span>
                  <span className="sd-spaceicon">{s.icon || s.name.slice(0, 1).toUpperCase()}</span>
                  <span className="sd-titles">
                    <span className="sd-spacename">
                      <strong>{s.name}</strong>
                      {active && <em>Current</em>}
                    </span>
                    <span className="sd-detail">{detail(s)}</span>
                  </span>
                  {(
                    <span className="sd-rowtools" onClick={(e) => e.stopPropagation()}>
                      <button title="Move up" aria-label="Move up" disabled={index === 0} onClick={() => move(s.id, -1)}>
                        <Line name="chevron.up" size={14} />
                      </button>
                      <button title="Move down" aria-label="Move down" disabled={index === list.length - 1} onClick={() => move(s.id, 1)}>
                        <Line name="chevron.down" size={14} />
                      </button>
                      {!active && (
                        <button title="Switch to this Space" aria-label="Switch to this Space" onClick={() => switchSpace(s.id)}>
                          <Line name="arrow.right.circle" size={14} />
                        </button>
                      )}
                      <button title="Edit name, icon, colours and location" aria-label="Edit" onClick={() => editSpace(s.id)}>
                        <Line name="pencil" size={14} />
                      </button>
                      <button
                        className="danger"
                        title="Delete this Space"
                        aria-label="Delete this Space"
                        disabled={list.length <= 1 || !deleteSpace}
                        // Asks first, as on macOS (SpaceDeleteDialog): what goes with it, its notes listed.
                        onClick={() => void deleteSpace?.(s.id).catch((e: Error) => setError(e.message))}
                      >
                        <Line name="trash" size={14} />
                      </button>
                    </span>
                  )}
                </div>
              );
            })}
          </Card>
        )}
        {error && (
          <p className="sd-error">
            <Line name="exclamationmark.triangle.fill" size={12} /> {error}
          </p>
        )}
      </Section>
      <div>
        <SoftButton onClick={newSpace}>
          <Line name="plus" size={13} /> New Space…
        </SoftButton>
      </div>
    </>
  );
}

// MARK: - Shortcuts

/** Who wins when a page uses the same keys (WebPriority), with the help each choice shows on macOS. */
const PRIORITY: { id: Priority; title: string; detail: string }[] = [
  { id: "melon", title: "Prefer Melon", detail: "Melon always handles this shortcut." },
  { id: "website", title: "Prefer Websites", detail: "The page gets the key first; Melon handles it only if the page doesn't." },
  { id: "both", title: "Use Both", detail: "Press once for the page, twice quickly for Melon." },
];
const PRIORITY_NOTE =
  "When a page uses the same keys: Prefer Melon always runs Melon's shortcut, Prefer Websites lets the page have the keys (Melon's runs only if the page ignores them), and Use Both gives the page one press and Melon a quick second press. Copy, paste, undo and select all always go to what you're typing in.";
/** The menu-only keys macOS doesn't list in Settings (Help ▸ Keyboard Shortcuts, the main menu). */
const UNLISTED = new Set(["help", "mainMenu"]);

/** "ctrl shift t", "Ctrl+Shift+T" and "shift+control+t" all become the same set of keys. */
const keySet = (s: string) => {
  const out = new Set<string>();
  for (const part of s.toLowerCase().replace(/control/g, "ctrl").replace(/option/g, "alt").split(/[\s+]+/)) if (part) out.add(part);
  return out;
};
const sameKeys = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((k) => b.has(k));
const MODIFIER_KEYS = new Set([16, 17, 18, 91, 92]);

/**
 * Settings ▸ Shortcuts, after macOS's ShortcutsPane (Arc's): search by name or keys, click a shortcut to record new
 * keys (Esc cancels, Delete or Backspace removes it), right-click to reset or remove, and pick per shortcut who wins
 * when a page uses the same keys. Customized shortcuts come first; a red mark flags two commands on the same keys.
 */
function ShortcutsPane({ host }: { host: Host }) {
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<string | null>(null);
  const [, bump] = useState(0);
  useEffect(() => onShortcutsChange(() => bump((n) => n + 1)), []);

  // While recording, the next key press (with a modifier, or a function key) becomes the shortcut; nothing else sees it.
  useEffect(() => {
    if (!recording) return;
    const down = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (MODIFIER_KEYS.has(e.keyCode)) return;
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) return setRecording(null);
      if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.altKey) {
        setCustomKeys(recording, []);
        return setRecording(null);
      }
      const fn = e.keyCode >= 112 && e.keyCode <= 135;
      if (!e.ctrlKey && !e.altKey && !fn) return;
      const combo: Combo = { key: e.keyCode, ...(e.ctrlKey ? { ctrl: true } : {}), ...(e.shiftKey ? { shift: true } : {}), ...(e.altKey ? { alt: true } : {}) };
      const def = SHORTCUT_TABLE.find((x) => x.id === recording);
      const isDefault = def && def.keys.length === 1 && keyLabel(def.keys[0]!) === keyLabel(combo);
      setCustomKeys(recording, isDefault ? undefined : [combo]);
      setRecording(null);
    };
    window.addEventListener("keydown", down, true);
    return () => window.removeEventListener("keydown", down, true);
  }, [recording]);

  const listed = SHORTCUT_TABLE.filter((c) => !UNLISTED.has(c.id));
  const first = (c: Shortcut) => effectiveKeys(c)[0];
  const conflicts = (c: Shortcut) => {
    const k = first(c);
    if (!k) return [];
    const label = keyLabel(k);
    return listed.filter((o) => o !== c && effectiveKeys(o).some((x) => keyLabel(x) === label));
  };
  const q = query.trim().toLowerCase();
  const matches = (c: Shortcut) => {
    if (!q) return true;
    if (c.title.toLowerCase().includes(q) || c.group.toLowerCase().includes(q)) return true;
    const k = first(c);
    return !!k && sameKeys(keySet(q), keySet(keyLabel(k)));
  };
  const matching = listed.filter(matches);
  const sections: { title: string; items: Shortcut[] }[] = [];
  const custom = matching.filter((c) => isCustomized(c.id));
  if (custom.length) sections.push({ title: "Customized", items: custom });
  const groups = new Map<string, Shortcut[]>();
  for (const c of matching) if (!isCustomized(c.id)) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  for (const [title, items] of groups) sections.push({ title, items });

  const row = (c: Shortcut) => {
    const k = first(c);
    const others = conflicts(c);
    const rec = recording === c.id;
    return (
      <div
        key={c.id}
        className="sd-row sd-shortcut"
        onContextMenu={(e) => {
          e.preventDefault();
          void showMenu(host.send, e, [
            { label: "Reset Shortcut to Default", disabled: !isCustomized(c.id), run: () => resetShortcut(c.id) },
            { label: "Remove Shortcut", disabled: !k, run: () => setCustomKeys(c.id, []) },
            ...(others.length ? [{ label: "Remove Conflicting Shortcut", run: () => others.forEach((o) => setCustomKeys(o.id, [])) }] : []),
          ]);
        }}
      >
        <span className="sd-title">{c.title}</span>
        {others[0] && (
          <button
            type="button"
            className="sd-conflict"
            title={`Also used by “${others[0].title}”. Click to see both.`}
            aria-label={`Conflicts with ${others[0].title}`}
            onClick={() => k && setQuery(keyLabel(k))}
          >
            <Line name="exclamationmark.circle.fill" size={14} />
          </button>
        )}
        <button
          type="button"
          className={rec ? "sd-keys recording" : k ? "sd-keys" : "sd-keys none"}
          title={rec ? "Press the new keys. Esc cancels, Delete removes the shortcut." : "Click to record a new shortcut"}
          onClick={() => setRecording(rec ? null : c.id)}
        >
          {rec ? "Type shortcut…" : k ? keyLabel(k) : "– – –"}
        </button>
        <span className="sd-priority" style={k ? undefined : { opacity: 0.4 }}>
          <Popup label="When a website uses these keys" disabled={!k} options={PRIORITY} value={effectivePriority(c)} set={(p) => setCustomPriority(c.id, p === c.priority ? undefined : p)} />
        </span>
      </div>
    );
  };

  return (
    <>
      <div className="sd-shortcutbar">
        <div className="sd-search">
          <label className="sd-field">
            <Line name="magnifyingglass" size={11.5} />
            <input value={query} placeholder="Search by name or keys (Ctrl+N, ctrl shift t)" spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
            {query && (
              <button type="button" className="sd-clear" aria-label="Clear search" onClick={() => setQuery("")}>
                <Line name="xmark.circle.fill" size={13} />
              </button>
            )}
          </label>
        </div>
        <SoftButton onClick={resetAllShortcuts}>Reset All</SoftButton>
      </div>
      {sections.map((s, i) => (
        <Section key={s.title} title={s.title} footer={i === sections.length - 1 ? PRIORITY_NOTE : undefined}>
          <Card>{s.items.map(row)}</Card>
        </Section>
      ))}
      {sections.length === 0 && <p className="sd-lead">No shortcut matches “{query}”.</p>}
    </>
  );
}

// MARK: - Privacy

/** A switch for a row Windows doesn't have yet: off and greyed out. */
const Off = ({ label }: { label: string }) => <Toggle label={label} disabled on={false} set={() => {}} />;

function PrivacyPane({ host, open, reportProblem, settings, change }: Props) {
  const telemetry = useTelemetry(host);
  const chrome = useChromePrefs(host);
  const t = telemetry.state;
  const p = chrome.prefs;
  const restartNote = (name: ChromePrivacyPref) => (p && launchPrefs && p[name] !== launchPrefs[name] ? " Changes when Melon restarts." : "");
  return (
    <>
      {t?.available && (
        <Section
          title="Help improve Melon"
          footer="Statistics say which features are used, never the pages you visit, what you search, your tabs, files or passwords. Crash reports say what crashed and your Melon and system versions."
        >
          <Card>
            <Row
              icon="chart.bar.xaxis"
              title="Share anonymous usage statistics"
              detail="Counts like how many Spaces you use and which settings you change, with a random id that isn't your account."
            >
              <Toggle label="Share anonymous usage statistics" on={t.enabled} set={(on) => telemetry.set({ enabled: on })} />
            </Row>
            <Row icon="ladybug" title="Send crash and error reports automatically">
              <Toggle label="Send crash and error reports automatically" on={t.autoSend} set={(on) => telemetry.set({ autoSend: on })} />
            </Row>
            <Row icon="exclamationmark.bubble" title="Report a problem" detail="Tell us what went wrong, with a screenshot if you like.">
              <SoftButton disabled={!reportProblem} onClick={reportProblem}>
                Report…
              </SoftButton>
            </Row>
          </Card>
        </Section>
      )}
      <Section
        title="Ads and trackers"
        footer="Requests to known ad and tracker domains are blocked when a page loads them from another site. If a site breaks, turn blocking off for it in the page's controls menu."
      >
        <Card>
          <Row icon="shield.lefthalf.filled" title="Block ads and trackers" reset={() => change({ blockAds: DEFAULTS.blockAds })}>
            <Toggle label="Block ads and trackers" on={settings.blockAds} set={(blockAds) => change({ blockAds })} />
          </Row>
        </Card>
      </Section>
      <Section
        title="Safe Browsing"
        footer={
          !p?.safeBrowsingKey
            ? "Melon's list of known malware and phishing sites is kept on this computer and updated daily. The sites you visit are never sent anywhere to be checked."
            : "Melon's list of known malware and phishing sites is kept on this computer and updated daily. Google Safe Browsing keeps Google's lists on this computer too: when a site matches one, only a short piece of the site's hash goes to Google to confirm it, never its address."
        }
      >
        <Card>
          <Row icon="exclamationmark.shield" title="Block dangerous sites with Melon's list" reset={() => change({ localSafeBrowsing: DEFAULTS.localSafeBrowsing })}>
            <Toggle label="Block dangerous sites with Melon's list" on={settings.localSafeBrowsing} set={(localSafeBrowsing) => change({ localSafeBrowsing })} />
          </Row>
          {p?.safeBrowsingKey && (
            <Row icon="checkmark.shield" title="Also check sites with Google Safe Browsing" reset={() => change({ googleSafeBrowsing: false })}>
              <Toggle label="Also check sites with Google Safe Browsing" on={settings.googleSafeBrowsing} set={(googleSafeBrowsing) => change({ googleSafeBrowsing })} />
            </Row>
          )}
        </Card>
      </Section>
      <Section
        title="Google services"
        footer="Each of these sends something to Google or runs Google's code. Melon works without them. Usage statistics, when you share them, stay with Melon Cloud as anonymous daily counts."
      >
        <Card>
          <Row
            icon="character.bubble"
            title="Translate pages with Google Translate"
            detail="A page's text goes to Google when you translate it."
            reset={() => change({ googleTranslate: false })}
          >
            <Toggle label="Translate pages with Google Translate" on={settings.googleTranslate} set={(googleTranslate) => change({ googleTranslate })} />
          </Row>
          <Row icon="text.bubble" title="Offer to translate pages in other languages" reset={() => change({ offerTranslation: true })}>
            <Toggle label="Offer to translate pages in other languages" on={settings.offerTranslation} set={(offerTranslation) => change({ offerTranslation })} disabled={!settings.googleTranslate} />
          </Row>
          <Row
            icon="app.dashed"
            title="Site icons from Google"
            detail="When a site has no icon of its own, ask Google's favicon service. Google sees the site's name."
            unavailable={NOT_YET}
          >
            <Off label="Site icons from Google" />
          </Row>
          <Row
            icon="puzzlepiece.extension"
            title="Extension updates from the Chrome Web Store"
            detail="Every few hours, asks Google for newer versions of your extensions. Off keeps the versions you have."
            reset={() => change({ extensionUpdates: true })}
          >
            <Toggle label="Extension updates from the Chrome Web Store" on={settings.extensionUpdates} set={(extensionUpdates) => change({ extensionUpdates })} />
          </Row>
          {p?.cast !== undefined ? (
            <Row
              icon="tv.and.mediabox"
              title="Cast to TVs and speakers"
              detail={`Chromecast and other Google Cast devices on your network.${restartNote("cast")}`}
              reset={() => chrome.set("cast", true)}
            >
              <Toggle label="Cast to TVs and speakers" on={p.cast} set={(on) => chrome.set("cast", on)} />
            </Row>
          ) : (
            <Row icon="tv.and.mediabox" title="Cast to TVs and speakers" detail="Chromecast and other Google Cast devices on your network." unavailable={NOT_YET}>
              <Off label="Cast to TVs and speakers" />
            </Row>
          )}
          {p?.widevine !== undefined ? (
            <Row
              icon="play.rectangle"
              title="Play protected video (Widevine)"
              detail={`Google's DRM module, taken from ${/Windows/.test(navigator.userAgent) ? "Google Chrome or Microsoft Edge" : "Google Chrome"} on this computer, plays Netflix, Disney+ and Spotify.${restartNote("widevine")}`}
              reset={() => chrome.set("widevine", true)}
            >
              <Toggle label="Play protected video (Widevine)" on={p.widevine} set={(on) => chrome.set("widevine", on)} />
            </Row>
          ) : (
            <Row icon="play.rectangle" title="Play protected video (Widevine)" detail="Google's DRM module plays Netflix, Disney+ and Spotify." unavailable={NOT_YET}>
              <Off label="Play protected video (Widevine)" />
            </Row>
          )}
        </Card>
      </Section>
      <Section title="Browsing data">
        <Card>
          <PageRow icon="trash" title="Clear browsing data" open={() => open("chrome://settings/clearBrowserData")} />
          <PageRow icon="key" title="Passwords" open={() => open("chrome://password-manager")} />
          <PageRow icon="lock.shield" title="Site settings and permissions" open={() => open("chrome://settings/content")} />
        </Card>
      </Section>
      <Section title="Legal">
        <Card>
          <PageRow icon="doc.text" title="Privacy Policy" open={() => open("https://melon.surf/privacy")} />
          <PageRow icon="doc.plaintext" title="Terms of Service" open={() => open("https://melon.surf/terms")} />
        </Card>
      </Section>
      <Section title="Logs">
        <Card>
          <Row icon="folder" title="Melon's logs" detail="Kept on this device.">
            <SoftButton onClick={() => host.send({ type: "app.revealLogs" })}>Show in {onLinux ? "File Manager" : "Explorer"}</SoftButton>
          </Row>
        </Card>
      </Section>
    </>
  );
}

// MARK: - Import

/** Bring things over from another browser (SettingsDialog.swift ImportPane): the intro, the panel, and Import under it. */
function ImportPane({ host, profile }: { host: Host; profile: string }) {
  const model = useImport(host, profile);
  useEffect(() => track("import_open", { from: "dialog" }), []);
  return (
    <div className="sd-import">
      <p className="sd-lead">Bring your bookmarks, history, passwords, search engines, autofill entries and Arc Spaces into Melon. Importing again only adds what's new.</p>
      <ImportPanel model={model} />
      {model.phase === "choosing" && model.browsers.length > 0 && (
        <div className="sd-actions">
          <span className="sd-grow" />
          <SoftButton prominent disabled={!model.canImport} onClick={model.run}>
            <span style={{ minWidth: 48 }}>Import</span>
          </SoftButton>
        </div>
      )}
    </div>
  );
}

// MARK: - Connections

function ConnectionsPane({ go, open }: { go(pane: SettingsPane): void; open(): void }) {
  return (
    <Section title="Remote work" footer="Run Spaces on your servers over SSH, pair devices with this computer and approve who can use it.">
      <Card>
        <Row icon="server.rack" title="Remote servers & authorized devices">
          <SoftButton onClick={open}>Open…</SoftButton>
        </Row>
        <Row icon="lock.shield" title="Prepare this computer for remote access" detail="What your other devices can open here while you're away.">
          <SoftButton onClick={() => go("remoteAccess")}>Review…</SoftButton>
        </Row>
      </Card>
    </Section>
  );
}

// MARK: - Remote Access

/**
 * The macOS pane lists each privacy permission macOS asks about the first time another device uses the Mac, with a
 * button to grant it now. Windows has no such prompts: Melon, running as you, can already open your folders and drives,
 * so the same list shows what each one is here.
 */
const ALLOWED = "#6FD3A8";
const PERMISSIONS: { section: string; footer: string; items: { icon: LineName; title: string; detail: string; status: string; color?: string }[] }[] = [
  {
    section: "Recommended",
    footer: `macOS needs Full Disk Access for Melon to reach every folder without a prompt. ${OS} has no such switch.`,
    items: [
      {
        icon: "internaldrive",
        title: "Full Disk Access",
        detail: `Every folder on this computer, with no prompt: Desktop, Documents, Downloads, ${onLinux ? "" : "OneDrive "}and drives.`,
        status: "Not needed",
      },
    ],
  },
  {
    section: "Files and folders",
    footer: onLinux
      ? "A sandboxed install (Flatpak or Snap) can still limit which folders Melon reaches: allow them in its permissions."
      : "If Windows Security's Controlled folder access is on, it can still stop Melon from changing files in protected folders: allow Melon there (Virus & threat protection ▸ Ransomware protection).",
    items: [
      { icon: "menubar.dock.rectangle", title: "Desktop", detail: "Files on the Desktop.", status: "Allowed", color: ALLOWED },
      { icon: "doc", title: "Documents", detail: "The Documents folder.", status: "Allowed", color: ALLOWED },
      { icon: "arrow.down.circle", title: "Downloads", detail: "The Downloads folder.", status: "Allowed", color: ALLOWED },
      ...(onLinux ? [] : [{ icon: "icloud" as LineName, title: "OneDrive", detail: "Files in OneDrive.", status: "Allowed", color: ALLOWED }]),
      { icon: "externaldrive", title: "External drives", detail: "USB drives, SD cards and disk images.", status: "Allowed", color: ALLOWED },
      { icon: "externaldrive.connected.to.line.below", title: "Network drives", detail: "Shared folders mapped from other computers.", status: "Allowed", color: ALLOWED },
    ],
  },
  {
    section: "Other permissions",
    footer: onLinux
      ? "Linux asks nothing here; a firewall (ufw, firewalld) can still stop other devices from connecting to a command that listens."
      : "Windows asks once, through Windows Defender Firewall, when a command first listens for connections from other devices.",
    items: [
      { icon: "applescript", title: "Control other apps", detail: `Scripts and agents that drive other apps ${onLinux ? "(shell scripts, D-Bus)" : "(PowerShell, COM automation)"}.`, status: "Allowed", color: ALLOWED },
      { icon: "network", title: "Local network", detail: "Commands that reach other devices on your network, such as a dev server or a printer.", status: "Allowed", color: ALLOWED },
      { icon: "rectangle.dashed.badge.record", title: "Screen recording", detail: "Agents and commands that take screenshots.", status: "Allowed", color: ALLOWED },
      { icon: "accessibility", title: "Accessibility", detail: `Tools that click and type for you (UI automation), except in apps running as ${onLinux ? "root" : "administrator"}.`, status: "Allowed", color: ALLOWED },
    ],
  },
];

function RemoteAccessPane() {
  return (
    <>
      <div className="sd-lead-row">
        <p className="sd-lead">
          When your other devices use this computer — its terminals, agents and files — macOS would ask on the Mac the first time they open Downloads, Documents, a
          drive or another app. {OS} doesn't ask: Melon runs as you, so they can open what you can. There is nothing to grant here.
        </p>
        <SoftButton prominent disabled>
          Grant all
        </SoftButton>
      </div>
      {PERMISSIONS.map((group) => (
        <Section key={group.section} title={group.section} footer={group.footer}>
          <Card>
            {group.items.map((p) => (
              <Row key={p.title} icon={p.icon} iconColor={p.color} title={p.title} detail={p.detail}>
                <span className="sd-pill" style={p.color ? ({ "--c": p.color } as React.CSSProperties) : undefined}>
                  {p.status}
                </span>
              </Row>
            ))}
          </Card>
        </Section>
      ))}
    </>
  );
}

// MARK: - About

/** "Melon 0.9.48 · Chromium 158.0.8127.36" from the build's "158.0.8127.36-0.9.48" (CloudConfig.versionLine). */
export function versionLine(current?: string): string {
  if (!current) return "Melon";
  const m = /^(\d+\.\d+\.\d+\.\d+)-(.+)$/.exec(current);
  return m ? `Melon ${m[2]} · Chromium ${m[1]}` : `Melon ${current}`;
}

function AboutPane({ update, quit, open }: Props) {
  const status = update.status;
  return (
    <>
      <div className="sd-about">
        <img src="appicon.png" alt="" width={64} height={64} draggable={false} />
        <span>
          <strong>Melon</strong>
          <span className="sd-detail">
            {versionLine(status?.current)}
            {status?.channel === "dev" ? " · dev channel" : ""}
          </span>
        </span>
      </div>
      {status && status.phase !== "unavailable" && (
        <Section title="Updates">
          <UpdatesCard update={update} quit={quit} />
        </Section>
      )}
      <Section title="Links">
        <Card>
          <PageRow icon="globe" title="melon.surf" open={() => open("https://melon.surf")} />
          <PageRow icon="chevron.left.forwardslash.chevron.right" title="Source code on GitHub" open={() => open("https://github.com/ybouane/melon")} />
          <PageRow icon="at" title="@ybouane on X" open={() => open("https://x.com/ybouane")} />
          <PageRow icon="doc.text" title="Privacy Policy" open={() => open("https://melon.surf/privacy")} />
          <PageRow icon="doc.plaintext" title="Terms of Service" open={() => open("https://melon.surf/terms")} />
        </Card>
      </Section>
    </>
  );
}

/** The running version, what the updater is doing, and Restart to Update once a release is staged (UpdatesCard). */
function UpdatesCard({ update, quit }: { update: Update; quit(): void }) {
  const status = update.status!;
  const v = status.release?.version ?? "";
  const ago = (at: number) => {
    const m = Math.round((Date.now() - at) / 60_000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };
  let line: ReactNode;
  switch (status.phase) {
    case "unavailable":
      line = status.reason ?? "Updates are off in this build.";
      break;
    case "checking":
      line = "Checking for updates…";
      break;
    case "downloading":
      line = `Downloading Melon ${v} · ${Math.round((status.progress ?? 0) * 100)}%…`;
      break;
    case "verifying":
      line = `Verifying Melon ${v}…`;
      break;
    case "ready":
      line = `Melon ${v} is ready. It installs the next time Melon restarts.`;
      break;
    case "error":
      line = <span className="sd-warn">{status.error ?? "The update failed."}</span>;
      break;
    default:
      line = status.release
        ? `Melon ${v} is available.${status.managed ? ` ${status.managed}` : ""}`
        : status.checkedAt
          ? `Melon is up to date. Checked ${ago(status.checkedAt)}.`
          : status.managed ?? "Melon checks for updates automatically.";
  }
  let action: ReactNode = null;
  if (status.phase === "ready")
    action = (
      <SoftButton prominent onClick={() => void update.apply(true).then(quit)}>
        Restart to Update
      </SoftButton>
    );
  else if (status.phase === "checking" || status.phase === "verifying") action = <span className="sd-spinner" aria-label="Working" />;
  else if (status.phase === "downloading")
    action = (
      <span className="sd-progress">
        <i style={{ width: `${Math.round((status.progress ?? 0) * 100)}%` }} />
      </span>
    );
  else if (status.phase === "idle" && status.release && !status.managed) action = <SoftButton onClick={() => void update.download()}>Download</SoftButton>;
  else if (status.phase !== "unavailable") action = <SoftButton onClick={() => void update.check()}>Check Now</SoftButton>;
  return (
    <Card>
      <div className="sd-update">
        <span className="sd-titles">
          <strong>Melon {status.current || ""}</strong>
          <span className="sd-detail">{line}</span>
        </span>
        {action}
      </div>
      {status.failure && status.phase !== "unavailable" && (
        <p className="sd-notes" role="alert">
          <span className="sd-warn">{status.failure}</span>
        </p>
      )}
      {status.release?.notes && status.phase !== "unavailable" && <p className="sd-notes">{status.release.notes}</p>}
      {status.phase !== "unavailable" && !status.managed && (
        <Row icon="arrow.down.circle" title="Download updates automatically">
          <Toggle label="Download updates automatically" on={status.autoDownload} set={(on) => void update.setAuto(on)} />
        </Row>
      )}
    </Card>
  );
}

// MARK: - Advanced

function AdvancedPane({ open }: Props) {
  return (
    <Section title="Chromium" footer="These open the full Chromium settings. The sections Melon owns are hidden there, so settings never disagree about who's in charge.">
      <Card>
        <PageRow icon="gearshape.2" title="Advanced settings" open={() => open("chrome://settings")} />
        <PageRow icon="puzzlepiece.extension" title="Extensions" open={() => open("chrome://extensions")} />
        <PageRow icon="flag" title="Experimental features" open={() => open("chrome://flags")} />
      </Card>
    </Section>
  );
}
