import type { Host, ImportItem, ImportSource, Material } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useState, type ReactNode } from "react";
import { Account } from "./Account.js";
import { Connections } from "./Connections.js";
import type { Update } from "./Updates.js";
import { APPEARANCE_KEYS, DEFAULTS, ENGINES, type Settings } from "./settings.js";
import { accentOf, type Space } from "./spaces.js";
import { Card, Field, Filled, Line, PageRow, PointsSlider, Popup, Row, Section, Segmented, SoftButton, Toggle, type NavGlyph } from "./settingsKit.js";
import "./settings.css";

/** The panes, in the macOS order, with its icon tiles and their colours (SettingsDialog.Pane). */
const PANES = [
  { id: "general", title: "General", glyph: "gear", tint: "#9AA4B2" },
  { id: "appearance", title: "Appearance", glyph: "palette", tint: "#F0A0C8" },
  { id: "spaces", title: "Spaces", glyph: "grid", tint: "#8FD1C7" },
  { id: "shortcuts", title: "Shortcuts", glyph: "keyboard", tint: "#F5A97D", gap: true },
  { id: "account", title: "Account & Sync", glyph: "person", tint: "#7DB7F5" },
  { id: "privacy", title: "Privacy", glyph: "hand", tint: "#6FD3A8" },
  { id: "importing", title: "Import", glyph: "import", tint: "#F5C47D" },
  { id: "connections", title: "Connections", glyph: "network", tint: "#A8A0F5", gap: true },
  { id: "about", title: "About Melon", glyph: "info", tint: "#8FD19E" },
  { id: "advanced", title: "Advanced", glyph: "sliders", tint: "#B9B9C2" },
] as const satisfies readonly { id: string; title: string; glyph: NavGlyph; tint: string; gap?: boolean }[];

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
  /** The profile imports land in: the current Space's. */
  profile: string;
  newSpace(): void;
  editSpace(id: string): void;
  open(url: string): void;
  close(): void;
}

/** Melon's own settings, laid out as the macOS dialog: the panes in a sidebar, each a column of sections. */
export const SettingsPanel = forwardRef<HTMLDivElement, Props>(function SettingsPanel(props, ref) {
  const [pane, setPane] = useState<SettingsPane>("general");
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
              <span className="sd-navtile" style={{ background: p.tint }}>
                <Filled name={p.glyph} fg="rgb(0 0 0 / 75%)" bg={p.tint} size={13} />
              </span>
              <span>{p.title}</span>
            </button>
          </div>
        ))}
        <span className="sd-grow" />
        <span className="sd-version">{version ? `Melon ${version}` : "Melon"}</span>
      </nav>
      <div className="sd-main">
        <header className="sd-head">
          <h2 key={pane}>{current.title}</h2>
          <button className="sd-close" aria-label="Close Settings" title="Close Settings" onClick={props.close}>
            <Line name="xmark" size={12} />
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
            {pane === "connections" && <ConnectionsPane host={props.host} />}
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

function GeneralPane({ settings, change, host }: Props) {
  return (
    <>
      <Section title="Search">
        <Card>
          <Row icon="search" title="Search engine" reset={() => change({ engine: DEFAULTS.engine })}>
            <Popup label="Search engine" options={ENGINES.map((e) => ({ id: e.name as string, title: e.name }))} value={settings.engine} set={(engine) => change({ engine })} />
          </Row>
        </Card>
      </Section>
      <Section title="Tabs" footer="Pinned tabs, Favorites and tabs in folders are never archived. Find archived tabs with the archive button at the bottom of the sidebar.">
        <Card>
          <Row icon="archivebox" title="Archive tabs after" reset={() => change({ archiveHours: DEFAULTS.archiveHours })}>
            <Popup label="Archive tabs after" options={ARCHIVE} value={settings.archiveHours} set={(archiveHours) => change({ archiveHours })} />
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
              <Line name="check" size={14} />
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
  { id: "none", title: "Solid" },
];
const MATERIAL_NOTE: Partial<Record<Material, string>> = {
  acrylic: "Frosted glass that blurs the desktop.",
  mica: "Soft, tinted by your wallpaper.",
  "mica-alt": "A deeper Mica.",
  none: "No transparency.",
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
          <Row icon="addressbar" title="Address bar" reset={reset("addressBar")}>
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
            <Row icon="split" title="In the sidebar" detail="The address, back, forward and reload sit at the top of the sidebar, for the tab in front." />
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
          <Row icon="listbullet" title="Tab rows" reset={reset("tabDensity")}>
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
          <Row icon="margin" title="Page margin" reset={reset("pageMargin")}>
            <PointsSlider label="Page margin" min={3} max={18} value={settings.pageMargin} set={(pageMargin) => change({ pageMargin })} />
          </Row>
          <Row icon="corners" title="Page corners" reset={reset("pageCorners")}>
            <PointsSlider label="Page corners" min={0} max={22} value={settings.pageCorners} set={(pageCorners) => change({ pageCorners })} />
          </Row>
        </Card>
      </Section>
      <Section title="Split tabs">
        <Card>
          <Row icon="header" title="Show a header above each pane" detail="The tab's name, with buttons to take it out of the split or close it." reset={reset("paneHeaders")}>
            <Toggle label="Show a header above each pane" on={settings.paneHeaders} set={(paneHeaders) => change({ paneHeaders })} />
          </Row>
        </Card>
      </Section>
      <Section title="Window" footer="What shows through the sidebar and around the page, and how strongly the Space's color covers it.">
        <Card>
          <Row icon="window" title="Material" detail={MATERIAL_NOTE[settings.material]} reset={reset("material")}>
            <Segmented label="Material" options={MATERIALS} value={settings.material} set={(material) => change({ material })} />
          </Row>
          <Row icon="drop" title="Space color" reset={reset("tint")}>
            <PointsSlider label="Space color" min={0} max={100} unit="%" ticks={false} value={settings.tint} set={(tint) => change({ tint })} />
          </Row>
          <Row icon="grain" title="Grain" reset={reset("grain")}>
            <PointsSlider label="Grain" min={0} max={100} unit="%" ticks={false} value={settings.grain} set={(grain) => change({ grain })} />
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

function SpacesPane({ spaces, currentSpace, tabCounts, switchSpace, editSpace, newSpace }: Props) {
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
      <Section title="Your Spaces" footer="Click a Space to edit its name, icon, colours and location.">
        {spaces.length === 0 ? (
          <Card className="sd-empty">No Spaces yet.</Card>
        ) : (
          <Card>
            {spaces.map((s) => {
              const active = s.id === currentSpace;
              return (
                <div key={s.id} className="sd-spacerow" style={{ "--c": accentOf(s) } as React.CSSProperties} onClick={() => editSpace(s.id)}>
                  <span className="sd-spaceicon">{s.icon || s.name.slice(0, 1).toUpperCase()}</span>
                  <span className="sd-titles">
                    <span className="sd-spacename">
                      <strong>{s.name}</strong>
                      {active && <em>Current</em>}
                    </span>
                    <span className="sd-detail">{detail(s)}</span>
                  </span>
                  <span className="sd-rowtools" onClick={(e) => e.stopPropagation()}>
                    {!active && (
                      <button title="Switch to this Space" aria-label="Switch to this Space" onClick={() => switchSpace(s.id)}>
                        <Line name="arrowright" size={14} />
                      </button>
                    )}
                    <button title="Edit name, icon, colours and location" aria-label="Edit" onClick={() => editSpace(s.id)}>
                      <Line name="pencil" size={14} />
                    </button>
                  </span>
                </div>
              );
            })}
          </Card>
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

/** Melon's keys on Windows, grouped as on macOS. They aren't customizable here yet. */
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
  { group: "Melon", items: [["Settings…", "Ctrl+,"]] },
  {
    group: "Developer",
    items: [
      ["Toggle Developer Tools", "F12"],
      ["Toggle Developer Tools (Alternate)", "Ctrl+Shift+I"],
    ],
  },
];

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
      <div className="sd-search">
        <Field value={query} set={setQuery} placeholder="Search by name or keys (Ctrl+T, ctrl shift t)" icon="search" />
      </div>
      {sections.map((s) => (
        <Section key={s.group} title={s.group}>
          <Card>
            {s.items.map(([title, keys]) => (
              <div key={title} className="sd-row sd-shortcut">
                <span className="sd-title">{title}</span>
                <kbd className="sd-keys">{keys}</kbd>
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

function PrivacyPane({ open }: Props) {
  return (
    <>
      <Section title="Browsing data">
        <Card>
          <PageRow icon="trash" title="Clear browsing data" open={() => open("chrome://settings/clearBrowserData")} />
          <PageRow icon="key" title="Passwords" detail="Saved on this computer, encrypted." open={() => open("chrome://password-manager/passwords")} />
          <PageRow icon="lockshield" title="Site settings and permissions" open={() => open("chrome://settings/content")} />
          <PageRow icon="cookie" title="Cookies and site data" open={() => open("chrome://settings/cookies")} />
          <PageRow icon="shield" title="Security" open={() => open("chrome://settings/security")} />
        </Card>
      </Section>
      <Section title="Legal">
        <Card>
          <PageRow icon="doc" title="Privacy Policy" open={() => open("https://melon.surf/privacy")} />
          <PageRow icon="doc" title="Terms of Service" open={() => open("https://melon.surf/terms")} />
        </Card>
      </Section>
    </>
  );
}

// MARK: - Import

const ITEMS: Record<ImportItem, { icon: "doc" | "clock" | "key" | "search" | "listbullet"; title: string }> = {
  favorites: { icon: "doc", title: "Bookmarks" },
  history: { icon: "clock", title: "History" },
  passwords: { icon: "key", title: "Passwords" },
  search: { icon: "search", title: "Search engines" },
  autofill: { icon: "listbullet", title: "Autofill" },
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
          <Row icon="info" title="No other browser found" detail="Melon didn't find another browser on this computer." />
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
                      <Line name="check" size={14} />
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

function ConnectionsPane({ host }: { host: Host }) {
  return (
    <>
      <p className="sd-lead">Run Spaces on your servers over SSH, pair devices with this computer and approve who can use it.</p>
      <div className="sd-legacy">
        <Connections host={host} />
      </div>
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
          <PageRow icon="code" title="Source code on GitHub" open={() => open("https://github.com/ybouane/melon")} />
          <PageRow icon="at" title="@ybouane on X" open={() => open("https://x.com/ybouane")} />
          <PageRow icon="doc" title="Privacy Policy" open={() => open("https://melon.surf/privacy")} />
          <PageRow icon="doc" title="Terms of Service" open={() => open("https://melon.surf/terms")} />
          <PageRow icon="info" title="Version details" open={() => open("chrome://version")} />
          <PageRow icon="doc" title="Open source licenses" open={() => open("chrome://credits")} />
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
        <Row icon="download" title="Download updates automatically">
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
        <PageRow icon="gears" title="Advanced settings" open={() => open("chrome://settings")} />
        <PageRow icon="puzzle" title="Extensions" open={() => open("chrome://extensions")} />
        <PageRow icon="flag" title="Experimental features" open={() => open("chrome://flags")} />
        <PageRow icon="folder" title="Downloads location" open={() => open("chrome://settings/downloads")} />
        <PageRow icon="language" title="Languages and spelling" open={() => open("chrome://settings/languages")} />
        <PageRow icon="clock" title="History" open={() => open("chrome://history")} />
      </Card>
    </Section>
  );
}
