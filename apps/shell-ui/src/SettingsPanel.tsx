import type { ChromePref, Host, ImportItem, ImportSource, Material } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Account } from "./Account.js";
import { AgentsPane } from "./AgentsSettings.js";
import { Connections } from "./Connections.js";
import { callCore } from "./core.js";
import type { Update } from "./Updates.js";
import { APPEARANCE_KEYS, ASK_PROVIDERS, DEFAULTS, ENGINES, type AskProvider, type Settings } from "./settings.js";
import { accentOf, type Space } from "./spaces.js";
import { SplitStylePicker } from "./SplitGroup.js";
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
}

/** Melon's own settings, laid out as the macOS dialog: the panes in a sidebar, each a column of sections. */
export const SettingsPanel = forwardRef<HTMLDivElement, Props>(function SettingsPanel(props, ref) {
  const [pane, setPane] = useState<SettingsPane>(props.initialPane ?? "general");
  const current = PANES.find((p) => p.id === pane)!;
  const version = props.update.status?.current;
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
        <div className="sd-scroll">
          <div className="sd-pane" key={pane}>
            {pane === "general" && <GeneralPane {...props} />}
            {pane === "appearance" && <AppearancePane {...props} />}
            {pane === "spaces" && <SpacesPane {...props} />}
            {pane === "shortcuts" && <ShortcutsPane />}
            {pane === "account" && <Account host={props.host} />}
            {pane === "privacy" && <PrivacyPane {...props} />}
            {pane === "importing" && <ImportPane host={props.host} profile={props.profile} />}
            {pane === "connections" && <ConnectionsPane host={props.host} go={setPane} />}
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
const NOT_YET = "Not available on Windows yet.";

/** Chromium's own preferences (Memory Saver, search suggestions), as the engine has them; null until it answers. */
function useChromePrefs(host: Host) {
  const [prefs, setPrefs] = useState<Record<ChromePref, boolean> | null>(null);
  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type === "prefs.state") setPrefs({ memorySaver: e.memorySaver, searchSuggestions: e.searchSuggestions });
    });
    host.send({ type: "prefs.get" });
    return stop;
  }, [host]);
  const set = (name: ChromePref, value: boolean) => {
    setPrefs((now) => (now ? { ...now, [name]: value } : now));
    host.send({ type: "prefs.set", name, value });
  };
  return { prefs, set };
}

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
      <Section title="Search" footer="Type five or more words, or end with a question mark, and the command bar offers to ask it in a small Quick Ask window. Shorter queries search the web.">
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
            <Field value={homepage} set={setHomepage} commit={commitHomepage} width={220} />
          </Row>
        </Card>
      </Section>
      <Section
        title="Tabs"
        footer="Pinned tabs, Favorites and tabs in folders are never archived. Find archived tabs with the archive button at the bottom of the sidebar, or by right-clicking the sidebar. Memory Saver unloads a tab you haven't looked at for a few hours (it stays in the sidebar and reloads when you open it); tabs playing sound or sharing your camera, microphone or screen are kept."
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
          <Row icon="macwindow.on.rectangle" title="Open links from other apps in Little Melon" detail="Off opens them as tabs." unavailable={NOT_YET}>
            <Toggle label="Open links from other apps in Little Melon" disabled on={false} set={() => {}} />
          </Row>
          <Row icon="pip" title="Picture in Picture when you switch tabs" detail="A playing video keeps playing in a small window." unavailable={NOT_YET}>
            <Toggle label="Picture in Picture when you switch tabs" disabled on={false} set={() => {}} />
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
  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type === "browser.default") {
        setIsDefault(e.isDefault);
        if (e.isDefault) setAsking(false);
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
          detail={isDefault ? "Links from Mail, Teams and other apps open in Melon." : "Links from other apps open in another browser now. Windows asks you to confirm."}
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
                host.send({ type: "browser.makeDefault" });
              }}
            >
              {asking ? "Waiting…" : "Make Default"}
            </SoftButton>
          )}
        </Row>
      </Card>
    </Section>
  );
}

// MARK: - Appearance

const MATERIALS: { id: Material; title: string }[] = [
  { id: "acrylic", title: "Acrylic" },
  { id: "mica", title: "Mica" },
  { id: "mica-alt", title: "Mica Alt" },
  { id: "none", title: "Clear" },
];
const MATERIAL_NOTE: Partial<Record<Material, string>> = {
  acrylic: "Frosted glass that blurs the desktop.",
  mica: "Soft, tinted by your wallpaper.",
  "mica-alt": "A deeper Mica.",
  none: "See-through without blur, for PCs that can't blur.",
};

function AppearancePane({ settings, change }: Props) {
  const reset = <K extends keyof Settings>(key: K) => () => change({ [key]: DEFAULTS[key] } as Partial<Settings>);
  return (
    <>
      <Section
        title="Layout"
        footer="Each Space has its own color: right-click it in the sidebar to edit it. Double-click a setting to put it back to its default."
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
            <Row icon="sidebar.left" title="In the sidebar" detail="The address, back, forward and reload sit at the top of the sidebar, for the tab in front." />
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
          <Row icon="rectangle.inset.filled" title="Page margin" reset={reset("pageMargin")}>
            <PointsSlider label="Page margin" min={3} max={18} value={settings.pageMargin} set={(pageMargin) => change({ pageMargin })} />
          </Row>
          <Row icon="app" title="Page corners" reset={reset("pageCorners")}>
            <PointsSlider label="Page corners" min={0} max={22} value={settings.pageCorners} set={(pageCorners) => change({ pageCorners })} />
          </Row>
        </Card>
      </Section>
      <Section title="Split tabs">
        <Card>
          <SplitStylePicker label="In the sidebar" value={settings.splitTabs} set={(splitTabs) => change({ splitTabs })} />
          <Row icon="menubar.rectangle" title="Show a header above each pane" detail="The tab's name, with buttons to take it out of the split or close it." reset={reset("paneHeaders")}>
            <Toggle label="Show a header above each pane" on={settings.paneHeaders} set={(paneHeaders) => change({ paneHeaders })} />
          </Row>
        </Card>
      </Section>
      <Section title="Mini apps" footer="Match follows the Space's background. Tools you open from now on use it.">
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
      <Section title="Glass" footer="How Spaces with a Glass background show the desktop. Each Space sets its own color and see-through in Edit Space.">
        <Card>
          <Row icon="macwindow" title="Material" detail={MATERIAL_NOTE[settings.material]} reset={reset("material")}>
            <Segmented label="Material" options={MATERIALS} value={settings.material} set={(material) => change({ material })} />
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
  const [dragging, setDragging] = useState<string | null>(null);
  const [target, setTarget] = useState<{ id: string; after: boolean } | null>(null);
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
  const dropOn = (id: string, after: boolean) => {
    if (!dragging || dragging === id) return;
    const ids = list.map((s) => s.id).filter((x) => x !== dragging);
    const at = ids.indexOf(id) + (after ? 1 : 0);
    ids.splice(at, 0, dragging);
    reorder(ids);
  };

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
              const cls = [
                "sd-spacerow",
                dragging === s.id ? "dragging" : "",
                target?.id === s.id && dragging !== s.id ? (target.after ? "drop-after" : "drop-before") : "",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <div
                  key={s.id}
                  className={cls}
                  style={{ "--c": accentOf(s) } as React.CSSProperties}
                  draggable={deleting !== s.id}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/melon-space", s.id);
                    setDragging(s.id);
                  }}
                  onDragOver={(e) => {
                    if (!dragging) return;
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    setTarget({ id: s.id, after: e.clientY > r.top + r.height / 2 });
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (target) dropOn(target.id, target.after);
                    setTarget(null);
                    setDragging(null);
                  }}
                  onDragEnd={() => {
                    setTarget(null);
                    setDragging(null);
                  }}
                  onClick={() => deleting !== s.id && editSpace(s.id)}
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
                  {deleting === s.id ? (
                    <span className="sd-confirm" onClick={(e) => e.stopPropagation()}>
                      {n === 0 ? "Delete this Space?" : n === 1 ? "Delete it and its tab?" : `Delete it and its ${n} tabs?`}
                      <SoftButton onClick={() => setDeleting(null)}>Cancel</SoftButton>
                      <SoftButton
                        destructive
                        onClick={() => {
                          setDeleting(null);
                          deleteSpace?.(s.id).catch((e: Error) => setError(e.message));
                        }}
                      >
                        Delete
                      </SoftButton>
                    </span>
                  ) : (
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
                        onClick={() => setDeleting(s.id)}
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

/** Melon's keys on Windows, grouped as on macOS. */
const SHORTCUTS: { group: string; items: [string, string][] }[] = [
  {
    group: "Tabs",
    items: [
      ["New Tab", "Ctrl+T"],
      ["Command Bar", "Ctrl+K"],
      ["Open Location", "Ctrl+L"],
      ["Close Tab", "Ctrl+W"],
      ["Reopen Closed Tab", "Ctrl+Shift+T"],
      ["Switch to a Recent Tab", "Ctrl+Tab"],
      ["Switch Back", "Ctrl+Shift+Tab"],
      ["Go to Tab 1–8", "Ctrl+1…8"],
      ["Go to Last Tab", "Ctrl+9"],
      ["Open in a Split (command bar)", "Alt+Enter"],
      ["Open in the Background (command bar)", "Ctrl+Enter"],
    ],
  },
  {
    group: "Page",
    items: [
      ["Reload Page", "Ctrl+R"],
      ["Find…", "Ctrl+F"],
      ["Zoom In", "Ctrl++"],
      ["Zoom Out", "Ctrl+−"],
      ["Actual Size", "Ctrl+0"],
      ["Look at a Link in Little Melon", "Shift+Click"],
    ],
  },
  {
    group: "Melon",
    items: [
      ["Settings…", "Ctrl+,"],
      ["Task Manager", "Shift+Esc"],
    ],
  },
  {
    group: "Developer",
    items: [
      ["Toggle Developer Tools", "F12"],
      ["Toggle Developer Tools (Alternate)", "Ctrl+Shift+I"],
    ],
  },
];

const PRIORITY = [{ id: "melon", title: "Prefer Melon" }] as const;

const keysOf = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/control/g, "ctrl")
      .split(/[\s+]+/)
      .filter(Boolean),
  );

function ShortcutsPane() {
  const [query, setQuery] = useState("");
  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (title: string, keys: string, group: string) => {
      if (!q) return true;
      if (title.toLowerCase().includes(q) || group.toLowerCase().includes(q)) return true;
      const want = keysOf(q);
      const have = keysOf(keys);
      return [...want].every((k) => have.has(k));
    };
    return SHORTCUTS.map((s) => ({ ...s, items: s.items.filter(([t, k]) => matches(t, k, s.group)) })).filter((s) => s.items.length);
  }, [query]);
  return (
    <>
      <div className="sd-shortcutbar">
        <div className="sd-search">
          <Field value={query} set={setQuery} placeholder="Search by name or keys (Ctrl+T, ctrl shift t)" icon="magnifyingglass" />
        </div>
        <SoftButton disabled>Reset All</SoftButton>
      </div>
      {sections.map((s, i) => (
        <Section
          key={s.group}
          title={s.group}
          footer={
            i === sections.length - 1
              ? "On macOS you can record new keys for each command and choose who wins when a page uses the same keys; on Windows the keys are fixed for now and Melon's shortcuts win. Copy, paste, undo and select all always go to what you're typing in."
              : undefined
          }
        >
          <Card>
            {s.items.map(([title, keys]) => (
              <div key={title} className="sd-row sd-shortcut">
                <span className="sd-title">{title}</span>
                <kbd className="sd-keys" title="Changing shortcuts isn't available on Windows yet.">
                  {keys}
                </kbd>
                <Popup label="When a website uses these keys" disabled options={PRIORITY} value="melon" set={() => {}} />
              </div>
            ))}
          </Card>
        </Section>
      ))}
      {sections.length === 0 && <p className="sd-lead">No shortcut matches “{query}”.</p>}
    </>
  );
}

// MARK: - Privacy

/** A switch for a row Windows doesn't have yet: off and greyed out. */
const Off = ({ label }: { label: string }) => <Toggle label={label} disabled on={false} set={() => {}} />;

function PrivacyPane({ open }: Props) {
  return (
    <>
      <Section
        title="Ads and trackers"
        footer="Requests to known ad and tracker domains are blocked when a page loads them from another site. If a site breaks, turn blocking off for it in the page's controls menu."
      >
        <Card>
          <Row icon="shield.lefthalf.filled" title="Block ads and trackers" unavailable={NOT_YET}>
            <Off label="Block ads and trackers" />
          </Row>
        </Card>
      </Section>
      <Section
        title="Safe Browsing"
        footer="Melon's list of known malware and phishing sites is kept on this computer and updated daily. The sites you visit are never sent anywhere to be checked."
      >
        <Card>
          <Row icon="exclamationmark.shield" title="Block dangerous sites with Melon's list" unavailable={NOT_YET}>
            <Off label="Block dangerous sites with Melon's list" />
          </Row>
        </Card>
      </Section>
      <Section
        title="Google services"
        footer="Each of these sends something to Google or runs Google's code. Melon works without them."
      >
        <Card>
          <Row icon="character.bubble" title="Translate pages with Google Translate" detail="A page's text goes to Google when you translate it." unavailable={NOT_YET}>
            <Off label="Translate pages with Google Translate" />
          </Row>
          <Row icon="text.bubble" title="Offer to translate pages in other languages" unavailable={NOT_YET}>
            <Off label="Offer to translate pages in other languages" />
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
            unavailable={NOT_YET}
          >
            <Off label="Extension updates from the Chrome Web Store" />
          </Row>
          <Row icon="tv.and.mediabox" title="Cast to TVs and speakers" detail="Chromecast and other Google Cast devices on your network." unavailable={NOT_YET}>
            <Off label="Cast to TVs and speakers" />
          </Row>
          <Row icon="play.rectangle" title="Play protected video (Widevine)" detail="Google's DRM module plays Netflix, Disney+ and Spotify." unavailable={NOT_YET}>
            <Off label="Play protected video (Widevine)" />
          </Row>
        </Card>
      </Section>
      <Section title="Browsing data">
        <Card>
          <PageRow icon="trash" title="Clear browsing data" open={() => open("chrome://settings/clearBrowserData")} />
          <PageRow icon="key" title="Passwords" detail="Saved on this computer, encrypted." open={() => open("chrome://password-manager/passwords")} />
          <PageRow icon="lock.shield" title="Site settings and permissions" open={() => open("chrome://settings/content")} />
          <PageRow icon="cookie" title="Cookies and site data" open={() => open("chrome://settings/cookies")} />
          <PageRow icon="checkmark.shield" title="Security" open={() => open("chrome://settings/security")} />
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
          <Row icon="folder" title="Melon's logs" detail="Kept on this device." unavailable={NOT_YET}>
            <SoftButton disabled>Show in Explorer</SoftButton>
          </Row>
        </Card>
      </Section>
    </>
  );
}

// MARK: - Import

const ITEMS: Record<ImportItem, { icon: LineName; title: string }> = {
  favorites: { icon: "bookmark.fill", title: "Bookmarks" },
  history: { icon: "clock.fill", title: "History" },
  passwords: { icon: "key.fill", title: "Passwords" },
  search: { icon: "magnifyingglass", title: "Search engines" },
  autofill: { icon: "list.bullet.rectangle.fill", title: "Autofill" },
};

function ImportPane({ host, profile }: { host: Host; profile: string }) {
  const [sources, setSources] = useState<ImportSource[] | null>(null);
  const [source, setSource] = useState(-1);
  const [items, setItems] = useState<Set<ImportItem>>(new Set());
  const [phase, setPhase] = useState<"choosing" | "running" | "done" | "failed">("choosing");
  useEffect(() => {
    const stop = host.listen((e) => {
      if (e.type === "import.sources") {
        setSources(e.sources);
        const first = e.sources[0];
        setSource(first?.index ?? -1);
        setItems(new Set(first?.items ?? []));
      } else if (e.type === "import.progress") setPhase("running");
      else if (e.type === "import.done") setPhase(e.ok ? "done" : "failed");
    });
    host.send({ type: "import.list" });
    return stop;
  }, [host]);
  const chosen = sources?.find((s) => s.index === source);
  const pick = (s: ImportSource) => {
    setSource(s.index);
    setItems(new Set(s.items));
    setPhase("choosing");
  };
  return (
    <>
      <p className="sd-lead">Bring your bookmarks, history, passwords, search engines and autofill entries from another browser into Melon. They land in the current Space's profile.</p>
      {sources === null && <p className="sd-lead">Looking for other browsers…</p>}
      {sources?.length === 0 && (
        <Card>
          <Row icon="info.circle" title="No other browser found" detail="Melon didn't find another browser on this computer." />
        </Card>
      )}
      {sources && sources.length > 0 && (
        <>
          <Section title="From">
            <Card>
              {sources.map((s) => (
                <Row key={s.index} icon="globe" title={s.name} detail={s.profile || `${s.items.length} kinds of data`} onClick={() => phase !== "running" && pick(s)}>
                  {s.index === source && (
                    <span className="sd-ok">
                      <Line name="checkmark.circle.fill" size={14} />
                    </span>
                  )}
                </Row>
              ))}
            </Card>
          </Section>
          {chosen && (
            <Section title="What to bring">
              <Card>
                {chosen.items.map((item) => (
                  <Row key={item} icon={ITEMS[item].icon} title={ITEMS[item].title}>
                    <Toggle
                      label={ITEMS[item].title}
                      disabled={phase === "running"}
                      on={items.has(item)}
                      set={(on) =>
                        setItems((now) => {
                          const next = new Set(now);
                          if (on) next.add(item);
                          else next.delete(item);
                          return next;
                        })
                      }
                    />
                  </Row>
                ))}
              </Card>
            </Section>
          )}
          <div className="sd-actions">
            <span className="sd-lead">
              {phase === "running" ? "Importing…" : phase === "done" ? "Imported. Your things are in Melon now." : phase === "failed" ? "The import didn't finish." : ""}
            </span>
            <span className="sd-grow" />
            <SoftButton
              prominent
              disabled={!chosen || items.size === 0 || phase === "running"}
              onClick={() => {
                setPhase("running");
                host.send({ type: "import.run", index: source, items: [...items], profile });
              }}
            >
              Import
            </SoftButton>
          </div>
        </>
      )}
    </>
  );
}

// MARK: - Connections

function ConnectionsPane({ host, go }: { host: Host; go(pane: SettingsPane): void }) {
  return (
    <>
      <Section title="Remote work" footer="Run Spaces on your servers over SSH, pair devices with this computer and approve who can use it.">
        <Card>
          <Row icon="lock.shield" title="Prepare this computer for remote access" detail="What your other devices can open here while you're away.">
            <SoftButton onClick={() => go("remoteAccess")}>Review…</SoftButton>
          </Row>
        </Card>
      </Section>
      <Section title="Remote servers & authorized devices">
        <div className="sd-legacy">
          <Connections host={host} />
        </div>
      </Section>
    </>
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
    footer: "macOS needs Full Disk Access for Melon to reach every folder without a prompt. Windows has no such switch.",
    items: [
      {
        icon: "internaldrive",
        title: "Full Disk Access",
        detail: "Every folder on this computer, with no prompt: Desktop, Documents, Downloads, OneDrive and drives.",
        status: "Not needed",
      },
    ],
  },
  {
    section: "Files and folders",
    footer:
      "If Windows Security's Controlled folder access is on, it can still stop Melon from changing files in protected folders: allow Melon there (Virus & threat protection ▸ Ransomware protection).",
    items: [
      { icon: "menubar.dock.rectangle", title: "Desktop", detail: "Files on the Desktop.", status: "Allowed", color: ALLOWED },
      { icon: "doc", title: "Documents", detail: "The Documents folder.", status: "Allowed", color: ALLOWED },
      { icon: "arrow.down.circle", title: "Downloads", detail: "The Downloads folder.", status: "Allowed", color: ALLOWED },
      { icon: "icloud", title: "OneDrive", detail: "Files in OneDrive.", status: "Allowed", color: ALLOWED },
      { icon: "externaldrive", title: "External drives", detail: "USB drives, SD cards and disk images.", status: "Allowed", color: ALLOWED },
      { icon: "externaldrive.connected.to.line.below", title: "Network drives", detail: "Shared folders mapped from other computers.", status: "Allowed", color: ALLOWED },
    ],
  },
  {
    section: "Other permissions",
    footer: "Windows asks once, through Windows Defender Firewall, when a command first listens for connections from other devices.",
    items: [
      { icon: "applescript", title: "Control other apps", detail: "Scripts and agents that drive other apps (PowerShell, COM automation).", status: "Allowed", color: ALLOWED },
      { icon: "network", title: "Local network", detail: "Commands that reach other devices on your network, such as a dev server or a printer.", status: "Allowed", color: ALLOWED },
      { icon: "rectangle.dashed.badge.record", title: "Screen recording", detail: "Agents and commands that take screenshots.", status: "Allowed", color: ALLOWED },
      { icon: "accessibility", title: "Accessibility", detail: "Tools that click and type for you (UI automation), except in apps running as administrator.", status: "Allowed", color: ALLOWED },
    ],
  },
];

function RemoteAccessPane() {
  return (
    <>
      <div className="sd-lead-row">
        <p className="sd-lead">
          When your other devices use this computer — its terminals, agents and files — macOS would ask on the Mac the first time they open Downloads, Documents, a
          drive or another app. Windows doesn't ask: Melon runs as you, so they can open what you can. There is nothing to grant here.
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

function AboutPane({ update, quit, open }: Props) {
  const status = update.status;
  const chromium = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1];
  return (
    <>
      <div className="sd-about">
        <img src="appicon.png" alt="" width={64} height={64} draggable={false} />
        <span>
          <strong>Melon</strong>
          <span className="sd-detail">
            {status?.current ? `Version ${status.current}` : "Melon"}
            {status?.channel === "dev" ? " · dev channel" : ""}
            {chromium ? ` · Chromium ${chromium}` : ""}
          </span>
        </span>
      </div>
      {status && (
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
          <PageRow icon="info.circle" title="Version details" open={() => open("chrome://version")} />
          <PageRow icon="doc.text" title="Open source licenses" open={() => open("chrome://credits")} />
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
        ? `Melon ${v} is available.`
        : status.checkedAt
          ? `Melon is up to date. Checked ${ago(status.checkedAt)}.`
          : "Melon checks for updates automatically.";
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
  else if (status.phase === "idle" && status.release) action = <SoftButton onClick={() => void update.download()}>Download</SoftButton>;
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
      {status.release?.notes && status.phase !== "unavailable" && <p className="sd-notes">{status.release.notes}</p>}
      {status.phase !== "unavailable" && (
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
    <Section title="Chromium" footer="These open Chromium's own settings pages in a new tab.">
      <Card>
        <PageRow icon="gearshape.2" title="Advanced settings" open={() => open("chrome://settings")} />
        <PageRow icon="puzzlepiece.extension" title="Extensions" open={() => open("chrome://extensions")} />
        <PageRow icon="flag" title="Experimental features" open={() => open("chrome://flags")} />
        <PageRow icon="folder" title="Downloads location" open={() => open("chrome://settings/downloads")} />
        <PageRow icon="character.bubble" title="Languages and spelling" open={() => open("chrome://settings/languages")} />
        <PageRow icon="clock.arrow.circlepath" title="History" open={() => open("chrome://history")} />
      </Card>
    </Section>
  );
}
