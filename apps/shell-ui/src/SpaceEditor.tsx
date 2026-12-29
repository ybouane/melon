/**
 * The Space editor, as macOS's (macos/Sources/Melon/UI/SpaceEditor.swift, BackgroundPicker.swift and
 * SpaceLocationDialogs.swift): a 500×640 dark card with the Space's look as a hero, then Style, Color, Second color and
 * Grain (Flat) or See-through (Glass), Icon, Location, Profile and Synchronization, and Cancel / Save at the bottom.
 * Sizes are the Mac's points, in DIPs. The location dialogs open over the editor, inside its card.
 */
import { FILE_MANAGER } from "./os.js";
import type { Host } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useCloudStatus } from "./Account.js";
import { locationOf as savedLocation } from "./spaceLocation.js";
import type { StopMode } from "./Sync.js";
import type { Environment } from "./Connections.js";
import { callCore } from "./core.js";
import { editSshConfig, FolderBrowser, RemoteHostSetup } from "./RemoteHostSetup.js";
import { showMenu, type MenuEntry } from "./menu.js";
import { Line, type LineName } from "./settingsKit.js";
import { backgroundString, DEFAULT_BACKGROUND, grainImage, parseBackground, surfaceFor, type BackgroundStyle, type BackgroundTone, type SpaceBackground } from "./spaceBackground.js";
import type { Space, SpaceInput, SpaceSync } from "./spaces.js";
import { imageIconURL, storeImageIcon } from "./spaceIcons.js";
import "./space-editor.css";
import { t as tr } from "@melon/i18n";

const EMOJIS = ["🍉", "🚀", "💼", "🎨", "🧪", "📚", "🛠️", "🌐", "🔬", "🎯", "⚡️", "🌙", "🔥", "🧠", "📦", "🎵", "🐙", "🌸", "💡", "🏗️"];
/** The macOS palette: soft, low-saturation (Arc-like) accents. */
export const COLORS = ["#F2A6A6", "#F5C39B", "#F3E1A0", "#BFE3A8", "#A8DCD1", "#A6CFE8", "#AEB8F0", "#C9AEE8", "#EEA9D2", "#C3CAD2", "#9DD9C4", "#E8B89B"];
const DEFAULT_ACCENT = "#A6CFE8";
const STYLES: readonly { id: BackgroundStyle; title: string }[] = [
  { id: "flat", title: tr("Flat") },
  { id: "glass", title: tr("Glass") },
];
const TONES: readonly { id: BackgroundTone; title: string }[] = [
  { id: "dark", title: tr("Dark") },
  { id: "light", title: tr("Light") },
];

/** What the window wears while the editor is open. */
export interface SpaceLook {
  accent: string;
  accent2: string | null;
  background: string;
  /** The chosen icon, worn at once by the sidebar's title and switcher (macOS AppModel.previewIcon). */
  icon?: string;
}

interface Props {
  host: Host;
  /** The Space being edited; absent when making a new one. */
  space?: Space;
  /** Shows the new look on the window while the choices are made: the accent, and the whole look as the second argument. */
  preview(accent: string, look?: SpaceLook): void;
  save(input: SpaceInput): void;
  remove?(): void;
  cancel(): void;
}

// MARK: - Colors

type HSB = { h: number; s: number; b: number };

const hex6 = (hex: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  return m ? `#${m[1]!.toUpperCase()}` : undefined;
};

function hexToHSB(hex: string): HSB {
  const n = parseInt((hex6(hex) ?? DEFAULT_ACCENT).slice(1), 16);
  const [r, g, b] = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (((h / 6) % 1) + 1) % 1, s: max ? d / max : 0, b: max };
}

function hsbToRGB({ h, s, b }: HSB): [number, number, number] {
  const f = (n: number) => {
    const k = (n + h * 6) % 6;
    return b - b * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)];
}

const hsbToHex = (c: HSB) =>
  "#" + hsbToRGB(c).map((v) => Math.round(v * 255).toString(16).padStart(2, "0").toUpperCase()).join("");
const hsbCSS = (c: HSB, alpha = 1) => {
  const [r, g, b] = hsbToRGB(c).map((v) => Math.round(v * 255));
  return `rgb(${r} ${g} ${b} / ${alpha})`;
};
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.replace("#", "").toUpperCase() === b.replace("#", "").toUpperCase();

// MARK: - Location

/** One of the account's computers running Melon, from the synced device directory (Core `cloud.sync.directory`). */
interface AccountDevice {
  deviceId: string;
  name: string;
  serverId: string;
  home?: string;
  platform?: string;
}

/** Where the Space runs, as edited: nowhere in particular, a folder on this computer, or a folder on a remote server. */
type Location =
  | { kind: "none" }
  | { kind: "local"; path: string }
  /** `environmentId` is empty for an older SSH-only Space (a host, no Melon Server). */
  | { kind: "server"; environmentId: string; path: string; ssh?: string; name?: string; deviceId?: string };

function locationOf(space?: Space): Location {
  const f = space?.folder;
  if (!f) return { kind: "none" };
  if (f.environmentId || f.ssh) return { kind: "server", environmentId: f.environmentId ?? "", path: f.path ?? "~", ssh: f.ssh };
  return f.path ? { kind: "local", path: f.path } : { kind: "none" };
}

const sameLocation = (a: Location, b: Location) =>
  a.kind === b.kind &&
  (a.kind === "none" ||
    (a.kind === "local" && b.kind === "local" && a.path === b.path) ||
    (a.kind === "server" && b.kind === "server" && a.environmentId === b.environmentId && a.path === b.path && (a.environmentId || a.ssh === b.ssh)));

const lastPart = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const folderName = (p: string) => (p === "~" || p === "" ? tr("Home") : lastPart(p));


// MARK: - Editor

/** A click outside the editor: a short horizontal nudge that says "Save or Cancel" (SpaceEditor.swift:234-244). */
export function nudgeEditor(card: HTMLElement | null) {
  if (!card || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  // The Mac's steps, 45 ms apart: −8, 7, −5, 4, −2, 0. `transform`, not `translate`: the card is centered with `translate`,
  // and a keyframe that sets it too would replace the centering for the length of the shake.
  card.animate(
    [0, -8, 7, -5, 4, -2, 0].map((dx) => ({ transform: `translateX(${dx}px)` })),
    { duration: 270, easing: "steps(6, jump-none)" },
  );
}

export const SpaceEditor = forwardRef<HTMLFormElement, Props>(function SpaceEditor(props, ref) {
  const { space, host } = props;
  const [name, setName] = useState(space?.name ?? "");
  const [icon, setIcon] = useState(space?.icon || "🍉");
  const [color, setColor] = useState<HSB>(() => hexToHSB(space?.accent ?? DEFAULT_ACCENT));
  const [hex2, setHex2] = useState<string | null>(space?.accent2 ? (hex6(space.accent2) ?? null) : null);
  // A new Space starts as Glass; an existing one shows its own (or the default) background.
  const [bg, setBg] = useState<SpaceBackground>(
    () => parseBackground(space?.background) ?? (space ? { ...DEFAULT_BACKGROUND } : { ...DEFAULT_BACKGROUND, style: "glass" }),
  );
  const [showPicker, setShowPicker] = useState(false);
  const [emojiField, setEmojiField] = useState(false);
  const initialLocation = useMemo(() => locationOf(space), [space?.id]);
  const [location, setLocation] = useState<Location>(initialLocation);
  /** "" = the shared Default profile; "__own__" = an isolated own profile; else another profile's id. */
  const [profileId, setProfileId] = useState(space ? (space.profileId === space.id ? "__own__" : space.profileId) : "");
  const [spaces, setSpaces] = useState<readonly Space[]>([]);
  /** The named profiles of the Core (profiles.list), as macOS's model.profiles. */
  const [profiles, setProfiles] = useState<readonly { id: string; name: string }[]>([]);
  const [importExt, setImportExt] = useState(false);
  const [newProfile, setNewProfile] = useState(false);
  const iconFile = useRef<HTMLInputElement>(null);
  const [servers, setServers] = useState<readonly Environment[]>([]);
  const [sub, setSub] = useState<"local" | "remote" | null>(null);
  // The account's other devices running Melon (the synced device directory), for "Folder on <device>…".
  const [devices, setDevices] = useState<AccountDevice[]>([]);
  // The test harness's way into the location dialogs (tooling/win/scenarios/remote.ps1).
  useEffect(() => {
    (globalThis as { __melonSpaceLocation?: unknown }).__melonSpaceLocation = setSub;
  }, []);

  // Sync
  const wasSynced = space ? space.sync?.enabled !== false : true;
  const isCopy = space?.sync?.origin === "remote";
  const [syncOn, setSyncOn] = useState(wasSynced);
  const [stopMode, setStopMode] = useState<StopMode | null>(null);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [accountOverride, setAccountOverride] = useState<boolean | undefined>(space?.sync?.accountAccess);
  const { status } = useCloudStatus(host, 5000);
  const signedIn = !!status?.signedIn;
  useEffect(() => {
    if (!signedIn) return;
    void callCore<{ devices: AccountDevice[] }>(host, "cloud.sync.directory", {}, 5000)
      .then((r) => setDevices((r.devices ?? []).filter((d) => d.deviceId !== status?.deviceId)))
      .catch(() => undefined);
  }, [host, signedIn, status?.deviceId]);
  // Which of the account's Melon Servers are online (the Core reads their leases): the hosting computer's state.
  const [online, setOnline] = useState<{ serverId: string; online: boolean }[]>([]);
  useEffect(() => {
    if (!signedIn) return;
    void callCore<{ serverId: string; online: boolean }[]>(host, "remote.accountServers", {}, 20_000)
      .then((list) => setOnline(Array.isArray(list) ? list : []))
      .catch(() => undefined);
  }, [host, signedIn]);

  const accentHex = hsbToHex(color);
  const nameField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    callCore<Space[]>(host, "spaces.list", {}, 4000).then(setSpaces, () => {});
    callCore<{ id: string; name: string }[]>(host, "profiles.list", {}, 4000).then(setProfiles, () => {});
    const load = () => callCore<Environment[]>(host, "remote.environments", {}, 6000).then(setServers, () => {});
    void load();
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [host]);

  // Ready to type: a new Space's name, or an existing name selected so typing replaces it.
  useEffect(() => {
    const t = setTimeout(() => {
      nameField.current?.focus();
      if (space) nameField.current?.select();
    }, 150);
    return () => clearTimeout(t);
  }, []);

  // The window behind wears the choices as they're made (a new Space from the start).
  const look = `${accentHex}|${hex2}|${backgroundString(bg)}|${icon}`;
  const first = useRef(true);
  useEffect(() => {
    if (first.current && space) {
      first.current = false;
      return;
    }
    first.current = false;
    props.preview(accentHex, { accent: accentHex, accent2: hex2, background: backgroundString(bg), icon });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [look]);

  // MARK: Profile

  /** The shared "Default" profile id (named "Default", else the first profile), as macOS's defaultProfileId. */
  const defaultProfileId = useMemo(() => {
    if (profiles.length) return (profiles.find((p) => p.name === "Default") ?? profiles[0])!.id;
    const counts = new Map<string, number>();
    for (const s of spaces) if (s.profileId && s.profileId !== s.id) counts.set(s.profileId, (counts.get(s.profileId) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  }, [spaces, profiles]);
  const isDefault = profileId === "" || profileId === defaultProfileId;
  /** Named profiles other than the Default (which is its own menu item). */
  const otherProfiles = useMemo(() => profiles.filter((p) => p.id !== defaultProfileId).map((p) => ({ id: p.id, title: p.name })), [profiles, defaultProfileId]);
  /** Only a scoped (non-Default) profile has its own extensions to fill from the Default's. */
  const profileIsScoped = profileId === "__own__" || (profileId !== "" && profileId !== defaultProfileId);
  const profileName = profileId === "__own__" ? tr("Own profile") : isDefault ? tr("Default") : (otherProfiles.find((p) => p.id === profileId)?.title ?? tr("Shared profile"));

  // MARK: Sync


  function syncToSave(): SpaceSync | undefined {
    const access = accountOverride !== undefined ? { accountAccess: accountOverride } : {};
    if (!space) return !syncOn ? { enabled: false } : accountOverride !== undefined ? { enabled: true, ...access } : undefined;
    const prev = space.sync;
    if (syncOn && !wasSynced) return { ...prev, enabled: true, enabledAt: Date.now(), ...access };
    if (!syncOn && wasSynced) return { ...(prev ?? {}), enabled: false, ...(stopMode === "detachHere" || isCopy ? { detachedAt: Date.now() } : {}) };
    if (syncOn && accountOverride !== undefined && accountOverride !== prev?.accountAccess) return { ...(prev ?? { enabled: true }), ...access };
    return undefined;
  }

  function syncFootnote() {
    if (!syncOn && !(wasSynced && space)) return tr("This Space stays on this computer: its name, tabs, folder and tools are never sent to Melon Cloud or your other devices.");
    if (!signedIn) return tr("Spaces sync to your other devices once you sign in to Melon in Settings ▸ Account & Sync. Turn this on to keep this Space on this computer only.");
    if (wasSynced && !syncOn) {
      if (stopMode === "removeEverywhere") return tr("When you save, this Space stops syncing and is removed from your other devices. Their access to its environment is revoked.");
      if (stopMode === "detachHere") return tr("When you save, this copy stops syncing and stays on this computer as it is.");
      return tr("When you save, this Space stops syncing. Copies on other devices are kept, and access they were given isn't revoked.");
    }
    return tr("This Space, its tabs and its connected environment are available on your other Melon devices, like every Space. Turn this on to keep it on this computer only.");
  }

  function setOptOut(optOut: boolean) {
    const on = !optOut;
    // An existing synced Space that this computer owns: ask what happens to the copies elsewhere.
    if (!on && wasSynced && !isCopy && space && signedIn) return setConfirmingStop(true);
    if (!on && wasSynced && isCopy) setStopMode("detachHere");
    if (on) setStopMode(null);
    setSyncOn(on);
  }

  // MARK: Save

  function submit() {
    if (sub || confirmingStop) return;
    const n = name.trim();
    const changed = !sameLocation(location, initialLocation);
    props.save({
      name: n || tr("Untitled"),
      icon,
      accent: accentHex,
      accent2: hex2,
      background: backgroundString(bg),
      folder: location.kind === "none" ? "" : location.path,
      server: location.kind === "server" ? { environmentId: location.environmentId, ssh: location.ssh, ...(location.deviceId ? { deviceId: location.deviceId, deviceName: location.name } : {}) } : undefined,
      ownProfile: profileId === "__own__",
      profileId: profileId === "__own__" ? undefined : profileId === "" ? (space ? defaultProfileId : undefined) : profileId,
      importExtensions: importExt && profileIsScoped,
      sync: syncToSave(),
      stopSync: !space ? undefined : wasSynced && !syncOn ? (stopMode ?? (isCopy ? "detachHere" : "keepCopies")) : !wasSynced && syncOn ? "on" : undefined,
      locationChanged: space ? changed : true,
    });
  }

  const menuAt = (el: HTMLElement, entries: MenuEntry[]) => {
    const r = el.getBoundingClientRect();
    showMenu((c) => host.send(c), { clientX: r.left, clientY: r.bottom + 4 }, entries);
  };

  // MARK: Location card

  const server = location.kind === "server" ? servers.find((e) => e.environmentId === location.environmentId) : undefined;
  const syncsToOtherDevices = syncOn && signedIn;
  const locationGlyph: LineName = location.kind === "none" ? "square.dashed" : location.kind === "local" ? "laptopcomputer" : "server.rack";
  const locationTitle =
    location.kind === "none"
      ? tr("No project folder")
      : location.kind === "local"
        ? tr("This PC — {value}", { value: folderName(location.path) })
        : tr("Remote server — {value}", { value: server?.name ?? location.name ?? location.ssh?.replace(/^ssh:\/\//, "") ?? "Melon Server" });
  // Hosted by another of the account's computers: its name, and whether it is reachable now (SpaceEditor.swift `deviceOnline`).
  const onDevice = ((): { name: string; online?: boolean } | undefined => {
    if (location.kind !== "server") return undefined;
    const saved = savedLocation(space);
    const id = location.deviceId ?? (saved?.kind === "device" && saved.serverId === location.environmentId ? saved.deviceId : undefined);
    if (!id || id === status?.deviceId) return undefined;
    const device = devices.find((d) => d.deviceId === id);
    const serverId = device?.serverId ?? location.environmentId;
    const name = device?.name ?? location.name ?? saved?.serverName;
    return name ? { name, online: online.find((x) => x.serverId === serverId)?.online } : undefined;
  })();
  // "Available on all my devices": on by default for a remote server, off for a folder (this computer's or another's).
  const accountOn = accountOverride ?? (location.kind === "server" && !onDevice);
  // Only the computer whose folder it is can share it: from here the switch can be turned off, not on.
  const sharedByHostOnly = !!onDevice && space?.sync?.accountAccess !== true;
  const locationDetail =
    location.kind === "none"
      ? syncsToOtherDevices
        ? tr("Tools open in your home folder on each device")
        : tr("Tools open in your home folder. Optional: a folder on this PC or a server")
      : location.kind === "local"
        ? location.path
        : onDevice
          ? `${location.path || "~"} · runs on ${onDevice.name}${onDevice.online === undefined ? "" : onDevice.online ? " · online" : " · offline"}`
          : `${location.environmentId ? "Melon Server" : "SSH"} · ${location.path || "~"}`;

  const localRecents = useMemo(() => {
    const current = location.kind === "local" ? location.path : undefined;
    const seen = new Set<string>();
    return spaces
      .flatMap((s) => (s.folder?.path && !s.folder.ssh && !s.folder.environmentId && s.folder.path !== current && !seen.has(s.folder.path) && seen.add(s.folder.path) ? [s.folder.path] : []))
      .slice(0, 6);
  }, [spaces, location]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (sub) setSub(null);
    else if (confirmingStop) setConfirmingStop(false);
    else props.cancel();
  };

  const accentCSS = hsbCSS(color);

  return (
    <form
      ref={ref}
      className="se"
      style={{ "--se-accent": accentCSS } as CSSProperties}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onKeyDown={onKeyDown}
    >
      <div className="se-hero">
        <span className="se-hero-tile">
          <Surface bg={bg} hex={accentHex} hex2={bg.style === "flat" ? hex2 : null} />
          <SpaceIcon icon={icon} size={34} />
        </span>
        <input
          ref={nameField}
          className="se-name"
          value={name}
          placeholder={space ? tr("Space name") : tr("Name your space")}
          spellCheck={false}
          onChange={(e) => setName(e.target.value)}
        />
      </div>

      <div className="se-scroll">
        <Section title={tr("Style")}>
          <div className="se-styles">
            {STYLES.map((s) => (
              <StyleCard
                key={s.id}
                title={s.title}
                bg={{ ...bg, style: s.id }}
                hex={accentHex}
                hex2={s.id === "flat" ? hex2 : null}
                selected={bg.style === s.id}
                pick={() => setBg({ ...bg, style: s.id })}
              />
            ))}
          </div>
          <div className="se-tones">
            {TONES.map((t) => (
              <button key={t.id} type="button" className={bg.tone === t.id ? "se-tone on" : "se-tone"} aria-pressed={bg.tone === t.id} onClick={() => setBg({ ...bg, tone: t.id })}>
                {t.id === "dark" ? <MoonGlyph /> : <SunGlyph />}
                {t.title}
              </button>
            ))}
          </div>
        </Section>

        <Section title={tr("Color")}>
          {!showPicker ? (
            <div className="se-swatches">
              {COLORS.map((c) => (
                <button key={c} type="button" aria-label={c} className={same(c, accentHex) ? "se-swatch on" : "se-swatch"} style={{ background: c }} onClick={() => setColor(hexToHSB(c))} />
              ))}
              <span className="se-grow" />
              <button type="button" className="se-textbtn" title={tr("Pick any colour")} onClick={() => setShowPicker(true)}>{tr("Custom")}{" "}<Chevron dir="right" />
              </button>
            </div>
          ) : (
            <div className="se-picker">
              <div className="se-picker-head">
                <button type="button" className="se-textbtn" onClick={() => setShowPicker(false)}>
                  <Chevron dir="left" />{" "}{tr("Presets")}</button>
                <span className="se-grow" />
                <span className="se-well" style={{ background: accentCSS }} />
                <span className="se-hex">{accentHex}</span>
              </div>
              <ColorWheel color={color} set={setColor} />
              <BrightnessSlider color={color} set={(b) => setColor({ ...color, b })} />
            </div>
          )}
        </Section>

        {bg.style === "flat" ? (
          <>
            <Section title={tr("Second color")}>
              <div className="se-swatches">
                <button type="button" className={hex2 === null ? "se-swatch none on" : "se-swatch none"} title={tr("One color")} aria-label={tr("No second color")} onClick={() => setHex2(null)}>
                  <NoSignGlyph />
                </button>
                {COLORS.map((c) => (
                  <button key={c} type="button" aria-label={c} className={same(c, hex2) ? "se-swatch on" : "se-swatch"} style={{ background: c }} onClick={() => setHex2(c)} />
                ))}
                <span className="se-grow" />
                <label className="se-colorwell" title={tr("Pick any color")} style={{ background: hex2 ?? accentHex }}>
                  <input type="color" aria-label={tr("Pick any color")} value={(hex2 ?? accentHex).toLowerCase()} onChange={(e) => setHex2(hex6(e.target.value) ?? null)} />
                </label>
              </div>
            </Section>
            <Section title={tr("Grain")} reset={() => setBg({ ...bg, noise: DEFAULT_BACKGROUND.noise })}>
              <Amount value={bg.noise} set={(noise) => setBg({ ...bg, noise })} label={tr("Grain")} />
            </Section>
          </>
        ) : (
          <Section title="See-through" reset={() => setBg({ ...bg, seeThrough: DEFAULT_BACKGROUND.seeThrough })}>
            <Amount value={bg.seeThrough} set={(seeThrough) => setBg({ ...bg, seeThrough })} label="See-through" />
          </Section>
        )}

        <Section title={tr("Icon")}>
          <div className="se-emojis">
            {EMOJIS.map((e) => (
              <button key={e} type="button" className={e === icon ? "se-emoji on" : "se-emoji"} onClick={() => setIcon(e)}>
                {e}
              </button>
            ))}
          </div>
          <div className="se-pills">
            <button type="button" className="se-pill" onClick={() => setEmojiField(!emojiField)}>
              <SmileGlyph />{" "}{tr("More Emoji")}</button>
            {emojiField && (
              <input
                autoFocus
                className="se-emoji-capture"
                placeholder={tr("Press Win + . or paste an emoji")}
                onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
                onChange={(e) => {
                  const picked = lastGrapheme(e.target.value.trim());
                  if (picked) setIcon(picked);
                  e.target.value = "";
                }}
              />
            )}
            <button type="button" className="se-pill" onClick={() => iconFile.current?.click()}>
              <Line name="photo" size={13} />{" "}{tr("Upload Image")}</button>
            <input
              ref={iconFile}
              type="file"
              accept="image/*"
              hidden
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                const token = f && (await storeImageIcon(f));
                if (token) setIcon(token);
              }}
            />
            {imageIconURL(icon) && <span className="se-note">{tr("custom image")}</span>}
          </div>
        </Section>

        <Section title={tr("Location")}>
          <div className="se-location">
            <span className="se-location-icon">
              <Line name={locationGlyph} size={15} />
            </span>
            <span className="se-location-text">
              <strong>{locationTitle}</strong>
              <small title={locationDetail}>{locationDetail}</small>
            </span>
            <button
              type="button"
              className="se-change"
              aria-label={tr("Change location")}
              onClick={(e) =>
                menuAt(e.currentTarget, [
                  { label: tr("Folder on This PC…"), run: () => setSub("local") },
                  { label: tr("Remote Server (SSH)…"), run: () => setSub("remote") },
                  ...(location.kind !== "none" ? [null, { label: tr("Remove Location"), run: () => setLocation({ kind: "none" }) }] : []),
                ])
              }
            >
              {location.kind !== "none" ? tr("Change…") : tr("Choose…")}
            </button>
          </div>
        </Section>

        <Section title={tr("Profile")}>
          <button
            type="button"
            className="se-profile"
            onClick={(e) =>
              menuAt(e.currentTarget, [
                { label: `${isDefault && profileId !== "__own__" ? "✓  " : ""}${tr("Default")}`, run: () => setProfileId("") },
                ...(otherProfiles.length ? [null] : []),
                ...otherProfiles.map((p) => ({ label: `${profileId === p.id ? "✓  " : ""}${p.title}`, run: () => setProfileId(p.id) })),
                null,
                { label: `${profileId === "__own__" ? "✓  " : ""}${tr("Own profile (isolated)")}`, run: () => setProfileId("__own__") },
                { label: tr("New Profile…"), run: () => setNewProfile(true) },
              ])
            }
          >
            <Line name="person.crop.circle" size={14} />
            <span>{profileName}</span>
            <span className="se-grow" />
            <UpDownGlyph />
          </button>
          <p className="se-hint">{tr("Spaces on the same profile share cookies, logins, history & extensions.")}</p>
          {profileIsScoped && (
            <label className="se-check">
              <input type="checkbox" checked={importExt} onChange={(e) => setImportExt(e.target.checked)} />
              <span>{tr("Import extensions from the Default profile")}</span>
            </label>
          )}
        </Section>

        {status?.configured !== false && (
          <Section title={tr("Synchronization")}>
            <div className="se-card">
              <div className="se-sync-row">
                <span className="se-sync-icon">
                  <Line name="arrow.triangle.2.circlepath" size={14} />
                </span>
                <span className="se-sync-title">{tr("Don't sync this Space")}</span>
                <Switch on={!syncOn} set={setOptOut} label={tr("Don't sync this Space")} />
              </div>
            </div>
            <p className="se-footnote">{syncFootnote()}</p>
            {/* No folder: nothing runs anywhere for other devices to open (each runs its own tools), so no account access. */}
            {syncOn && location.kind !== "none" && (
              <div className="se-card">
                <div className="se-sync-row top">
                  <span className="se-sync-icon">
                    <DevicesGlyph />
                  </span>
                  <span className="se-sync-titles">
                    <span className="se-sync-title">{tr("Available on all my devices")}</span>
                    <small>
                      {sharedByHostOnly ? tr("Only {name} can share its folder: turn this on there, in this Space's settings.", { name: onDevice!.name }) : tr("Any device signed in to your Melon account can open its terminals, agents and files.")}
                    </small>
                  </span>
                  <Switch on={accountOn} set={setAccountOverride} disabled={sharedByHostOnly} label={tr("Available on all my devices")} />
                </div>
              </div>
            )}
          </Section>
        )}
      </div>

      <div className="se-footer">
        {/* No Delete here, as on macOS: Delete Space is in the Space's menu and Settings ▸ Spaces, and asks first. */}
        <span className="se-grow" />
        <button type="button" className="se-button" style={{ minWidth: 96 }} onClick={props.cancel}>{tr("Cancel")}</button>
        <button type="submit" className="se-button prominent" style={{ minWidth: 128 }}>
          {space ? tr("Save") : tr("Create Space")}
        </button>
      </div>

      {confirmingStop && (
        <div className="se-confirm">
          <div className="se-confirm-card" role="alertdialog" aria-label={tr("Stop syncing {value}?", { value: space?.name ?? tr("this Space") })}>
            <h3>{tr("Stop syncing {value}?", { value: space?.name ?? tr("this Space") })}</h3>
            <p>{tr("This Space will stop syncing from this computer.")}<br />{tr("What should happen to copies already on other devices?")}</p>
            <StopChoice
              title={tr("Keep existing copies")}
              detail={tr("They become independent. Access already given to them isn't revoked.")}
              pick={() => {
                setStopMode("keepCopies");
                setSyncOn(false);
                setConfirmingStop(false);
              }}
            />
            <StopChoice
              title={tr("Remove from all devices")}
              detail={tr("Revokes their access to its environment now, and deletes the copies as each device connects. The Space stays here.")}
              destructive
              pick={() => {
                setStopMode("removeEverywhere");
                setSyncOn(false);
                setConfirmingStop(false);
              }}
            />
            <button type="button" className="se-plain" onClick={() => setConfirmingStop(false)}>{tr("Cancel")}</button>
          </div>
        </div>
      )}

      {(sub || newProfile) && <div className="se-dim" />}
      {newProfile && (
        <NewProfileDialog
          cancel={() => setNewProfile(false)}
          create={async (nm) => {
            const p = await callCore<{ id: string; name: string }>(host, "profiles.create", { name: nm }, 6000).catch(() => undefined);
            if (p) {
              setProfiles((l) => [...l, p]);
              setProfileId(p.id);
            }
            setNewProfile(false);
          }}
        />
      )}
      {sub === "local" && (
        <LocalFolderDialog
          host={host}
          initial={location.kind === "local" ? location.path : ""}
          recents={localRecents}
          done={(path) => {
            setLocation({ kind: "local", path });
            setSub(null);
          }}
          cancel={() => setSub(null)}
        />
      )}
      {sub === "remote" && (
        <RemoteServerDialog
          host={host}
          spaces={spaces}
          initial={location.kind === "server" ? location : undefined}
          done={(ssh, path) => {
            // Over SSH, as macOS's `.ssh(host, path)`: the Core finds (or sets up) the host's Melon Server.
            const same = location.kind === "server" && location.ssh === ssh;
            setLocation({ kind: "server", environmentId: same ? location.environmentId : "", path: path || "~", ssh, name: same ? location.name : undefined });
            setSub(null);
          }}
          cancel={() => setSub(null)}
        />
      )}
    </form>
  );
});

function lastGrapheme(text: string): string | undefined {
  if (!text) return undefined;
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
  if (!Seg) return [...text].pop();
  return [...new Seg(undefined, { granularity: "grapheme" }).segment(text)].pop()?.segment;
}

// MARK: - Pieces

function Section({ title, reset, children }: { title: string; reset?: () => void; children: ReactNode }) {
  const [flash, setFlash] = useState(false);
  return (
    <section className="se-section">
      <h5
        className={`${reset ? "resets" : ""}${flash ? " flash" : ""}`}
        title={reset ? tr("Double-click to reset to the default") : undefined}
        onDoubleClick={
          reset
            ? () => {
                reset();
                setFlash(true);
                setTimeout(() => setFlash(false), 120);
              }
            : undefined
        }
      >
        {title}
      </h5>
      {children}
    </section>
  );
}

function Switch({ on, set, label, disabled }: { on: boolean; set(on: boolean): void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={on ? "se-switch on" : "se-switch"} onClick={() => set(!on)}>
      <i />
    </button>
  );
}

function Amount({ value, set, label }: { value: number; set(v: number): void; label: string }) {
  const pct = Math.round(value * 100);
  return (
    <div className="se-amount">
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={pct}
        aria-label={label}
        aria-valuetext={`${pct} percent`}
        style={{ "--fill": `${pct}%` } as CSSProperties}
        onChange={(e) => set(Number(e.target.value) / 100)}
      />
      <span>{pct}%</span>
    </div>
  );
}

function StopChoice({ title, detail, destructive, pick }: { title: string; detail: string; destructive?: boolean; pick(): void }) {
  return (
    <button type="button" className={destructive ? "se-choice destructive" : "se-choice"} onClick={pick}>
      <strong>{title}</strong>
      <small>{detail}</small>
    </button>
  );
}

/** A Space icon: an emoji (an uploaded image, which this computer can't show, falls back to 🍉 as macOS does without the file). */
function SpaceIcon({ icon, size }: { icon: string; size: number }) {
  const img = imageIconURL(icon);
  return (
    <span className="se-icon" style={{ fontSize: size }}>
      {img ? <img src={img} alt="" draggable={false} style={{ width: "1em", height: "1em", borderRadius: "22%", objectFit: "cover" }} /> : icon && !icon.startsWith("img:") ? icon : "🍉"}
    </span>
  );
}

// MARK: - Background previews (BackgroundPicker.swift)

/** A background's surface on its own: Flat's tone or gradient under grain, or Glass over the desktop. */
function Surface({ bg, hex, hex2 }: { bg: SpaceBackground; hex: string; hex2: string | null }) {
  const s = surfaceFor(hex, hex2, bg);
  // The mesh is sized to the window (vw, vh); in a preview it's sized to the preview.
  const fill = s.fill.replace(/(\d+(?:\.\d+)?)v([wh])/g, "$1cq$2");
  return (
    <span className={`se-surface ${bg.style}`}>
      <span className="se-surface-fill" style={{ background: fill }} />
      {s.grain > 0 && <span className="se-surface-grain" style={{ backgroundImage: `url(${grainImage().url})`, backgroundSize: grainImage().size, opacity: s.grain }} />}
    </span>
  );
}

const FAV = ["#E5484D", "#2F7DE1", "#2FA36B", "#F5A524"];

/** The top-left corner of a Melon window in a given background: caption buttons, the address field, favorites, a few tabs and
 *  the page card, at a third of the window's real size. */
function BackgroundPreview({ bg, hex, hex2 }: { bg: SpaceBackground; hex: string; hex2: string | null }) {
  const dark = surfaceFor(hex, hex2, bg).dark;
  const ink = (a: number) => (dark ? `rgb(0 0 0 / ${a})` : `rgb(255 255 255 / ${a})`);
  return (
    <span className="se-preview">
      <Surface bg={bg} hex={hex} hex2={hex2} />
      <span className="se-pv-caption" style={{ color: ink(0.55) }}>
        <i className="min" />
        <i className="max" />
        <i className="close" />
      </span>
      <span className="se-pv-address" style={{ background: ink(dark ? 0.07 : 0.11) }}>
        <i style={{ background: ink(0.45) }} />
      </span>
      <span className="se-pv-favs">
        {FAV.slice(0, 3).map((c) => (
          <i key={c} style={{ background: ink(0.08) }}>
            <b style={{ background: c }} />
          </i>
        ))}
      </span>
      <span className="se-pv-tabs">
        {[34, 40, 28, 36].map((w, i) => (
          <i key={i} style={{ background: i === 1 ? ink(dark ? 0.13 : 0.16) : "transparent" }}>
            <b style={{ background: FAV[(i + 1) % 4] }} />
            <u style={{ width: w, background: ink(i === 1 ? 0.8 : 0.45) }} />
          </i>
        ))}
      </span>
      <span className="se-pv-page">
        <span className="se-pv-head">
          <b style={{ background: hex }} />
          <u />
        </span>
        <u />
        <u style={{ marginRight: 24 }} />
        <u style={{ marginRight: 12 }} />
        <span className="se-pv-block" style={{ background: `color-mix(in srgb, ${hex} 25%, transparent)` }} />
      </span>
    </span>
  );
}

function StyleCard(p: { title: string; bg: SpaceBackground; hex: string; hex2: string | null; selected: boolean; pick(): void }) {
  return (
    <button type="button" className={p.selected ? "se-style on" : "se-style"} aria-label={tr("{title} style", { title: p.title })} aria-pressed={p.selected} onClick={p.pick}>
      <span className="se-style-ring">
        <span className="se-style-frame">
          <BackgroundPreview bg={p.bg} hex={p.hex} hex2={p.hex2} />
        </span>
      </span>
      <span className="se-style-title">{p.title}</span>
    </button>
  );
}

// MARK: - Blossom color picker

/** The "Blossom" HSB picker: a core circle showing the chosen colour, ringed by layers of petals nested in each other's
 *  valleys; angle = hue, ring = saturation, every petal at the current brightness. Drag to pick. */
function ColorWheel({ color, set }: { color: HSB; set(c: HSB): void }) {
  const SIZE = 210;
  const RINGS = 6;
  const canvas = useRef<HTMLCanvasElement>(null);
  const R = SIZE / 2;
  const d = R / (RINGS + 1);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const scale = window.devicePixelRatio || 1;
    el.width = SIZE * scale;
    el.height = SIZE * scale;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, SIZE, SIZE);
    const pr = (d / 2) * 0.9;
    for (let i = 1; i <= RINGS; i++) {
      const rho = i * d;
      const n = Math.max(6, Math.round((2 * Math.PI * rho) / d));
      const off = i % 2 === 0 ? Math.PI / n : 0;
      for (let k = 0; k < n; k++) {
        const a = off + (k / n) * 2 * Math.PI;
        let hk = a / (2 * Math.PI);
        hk -= Math.floor(hk);
        ctx.beginPath();
        ctx.arc(R + Math.cos(a) * rho, R + Math.sin(a) * rho, pr, 0, 2 * Math.PI);
        ctx.fillStyle = hsbCSS({ h: hk, s: i / RINGS, b: color.b });
        ctx.fill();
      }
    }
    const coreR = d * 0.62;
    ctx.beginPath();
    ctx.arc(R, R, coreR, 0, 2 * Math.PI);
    ctx.fillStyle = hsbCSS(color);
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgb(255 255 255 / 0.85)";
    ctx.stroke();
  }, [color.h, color.s, color.b, d, R]);

  const pick = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const dx = e.clientX - r.left - R;
    const dy = e.clientY - r.top - R;
    const dist = Math.min(Math.hypot(dx, dy), R);
    let ang = Math.atan2(dy, dx) / (2 * Math.PI);
    if (ang < 0) ang += 1;
    set({ ...color, h: ang, s: R > 0 ? dist / R : 0 });
  };
  const span = RINGS * d;
  const kx = R + Math.cos(color.h * 2 * Math.PI) * color.s * span;
  const ky = R + Math.sin(color.h * 2 * Math.PI) * color.s * span;
  return (
    <div
      className="se-wheel"
      style={{ width: SIZE, height: SIZE }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        pick(e);
      }}
      onPointerMove={(e) => e.buttons & 1 && pick(e)}
    >
      <canvas ref={canvas} style={{ width: SIZE, height: SIZE }} />
      <span className="se-knob" style={{ left: kx, top: ky, background: hsbCSS(color) }} />
    </div>
  );
}

/** A slim brightness slider: black → the pure hue/sat colour at full brightness. */
function BrightnessSlider({ color, set }: { color: HSB; set(b: number): void }) {
  const pick = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    set(Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1));
  };
  return (
    <div
      className="se-bright"
      role="slider"
      aria-label={tr("Brightness")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(color.b * 100)}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          set(Math.min(1, Math.max(0, color.b + (e.key === "ArrowRight" ? 0.02 : -0.02))));
        }
      }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        pick(e);
      }}
      onPointerMove={(e) => e.buttons & 1 && pick(e)}
    >
      <span className="se-bright-track" style={{ background: `linear-gradient(to right, black, ${hsbCSS({ ...color, b: 1 })})` }} />
      <span className="se-bright-knob" style={{ left: `${color.b * 100}%`, background: hsbCSS(color) }} />
    </div>
  );
}

// MARK: - Location dialogs (SpaceLocationDialogs.swift)

function DialogFrame(p: { title: string; subtitle: string; glyph: LineName; height: number; cancel(): void; children: ReactNode; footer: ReactNode; submit(): void }) {
  return (
    <div
      className="se-sub"
      role="dialog"
      aria-label={p.title}
      style={{ height: p.height }}
      onKeyDown={(e) => {
        // Return is the dialog's own default action, not the editor's Save.
        if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
          e.preventDefault();
          e.stopPropagation();
          p.submit();
        }
      }}
    >
      <div className="se-sub-head">
        <span className="se-sub-glyph">
          <Line name={p.glyph} size={16} />
        </span>
        <span className="se-sub-titles">
          <strong>{p.title}</strong>
          <small>{p.subtitle}</small>
        </span>
        <button type="button" className="se-close" title={tr("Cancel")} aria-label={tr("Cancel")} onClick={p.cancel}>
          <Line name="xmark" size={10} />
        </button>
      </div>
      <div className="se-sub-body">{p.children}</div>
      <div className="se-sub-foot">{p.footer}</div>
    </div>
  );
}

const PLACE_GLYPHS: Record<string, LineName> = {
  Code: "chevron.left.forwardslash.chevron.right", GitHub: "arrow.triangle.branch",
  Desktop: "menubar.dock.rectangle", Documents: "doc", Downloads: "arrow.down.circle",
};
type LocalListing = { path: string; dirs: string[]; home: string; places: { title: string; path: string; kind: "home" | "folder" | "disk" | "drive" }[] };

/** A folder on this computer (SpaceLocationDialogs.swift LocalFolderDialog): browsed here, or picked in the system's chooser. */
function LocalFolderDialog({ host, initial, recents, done, cancel }: { host: Host; initial: string; recents: string[]; done(path: string): void; cancel(): void }) {
  const [path, setPath] = useState(initial);
  const p = path.trim();
  // The first reading tells where home is and which places there are; the browser starts once it is in.
  const [at, setAt] = useState<LocalListing | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void callCore<LocalListing>(host, "local.listDir", {}, 10_000).then(setAt, () => setFailed(true));
  }, [host]);
  // The system's own folder chooser (macOS "Choose in Finder…"): the folder picked there is used straight away.
  const asked = useRef("");
  const chosen = useRef(done);
  chosen.current = done;
  useEffect(
    () =>
      host.listen((event) => {
        if (event.type !== "dialog.folder" || event.token !== asked.current) return;
        asked.current = "";
        if (event.path) chosen.current(event.path);
      }),
    [host],
  );
  const choose = () => {
    asked.current = crypto.randomUUID();
    host.send({ type: "dialog.pickFolder", token: asked.current, initial: p });
  };
  const name = !p ? "" : p === at?.home ? tr("Home") : lastPart(p) || p;
  return (
    <DialogFrame
      title={tr("Project Folder")}
      subtitle={tr("Terminals, agents and files in this Space open in this folder on this PC.")}
      glyph="folder"
      height={470}
      cancel={cancel}
      submit={() => p && done(p)}
      footer={
        <>
          <button type="button" className="se-button" onClick={choose}>{tr("Choose in {FILE_MANAGER}…", { FILE_MANAGER })}</button>
          <span className="se-grow" />
          <button type="button" className="se-button" style={{ minWidth: 96 }} onClick={cancel}>{tr("Cancel")}</button>
          <button type="button" className="se-button prominent" style={{ minWidth: 128, maxWidth: 252 }} disabled={!p} onClick={() => done(p)}>
            <span className="se-ellipsis">{tr("Use “{name}”", { name })}</span>
          </button>
        </>
      }
    >
      {at ? (
        <FolderBrowser
          path={path}
          setPath={setPath}
          home={at.home}
          places={at.places.map((x) => ({ title: x.title, path: x.path, glyph: x.kind === "home" ? "house" : x.kind === "disk" ? "internaldrive" : x.kind === "drive" ? "externaldrive" : (PLACE_GLYPHS[x.title] ?? "folder") }))}
          recents={recents.map((r) => ({ title: lastPart(r), glyph: "clock", path: r }))}
          list={(dir) => callCore<LocalListing>(host, "local.listDir", { path: dir }, 10_000).catch(() => null)}
        />
      ) : (
        <p className="se-footnote">{failed ? tr("This PC's folders couldn't be read. Use “Choose in {FILE_MANAGER}”.", { FILE_MANAGER }) : tr("Reading…")}</p>
      )}
    </DialogFrame>
  );
}

/** The server a Space runs on, over SSH (SpaceLocationDialogs.swift RemoteServerDialog, 600×600). */
function RemoteServerDialog(p: { host: Host; spaces: readonly Space[]; initial?: Extract<Location, { kind: "server" }>; done(ssh: string, path: string): void; cancel(): void }) {
  const [ssh, setSsh] = useState(p.initial?.ssh ?? "");
  const [path, setPath] = useState(p.initial?.path && p.initial.path !== "~" ? p.initial.path : "");
  return (
    <DialogFrame
      title={tr("Remote Server")}
      subtitle={tr("Terminals, agents and files in this Space run on the server, over SSH.")}
      glyph="server.rack"
      height={600}
      cancel={p.cancel}
      submit={() => ssh && p.done(ssh, path)}
      footer={
        <>
          <button type="button" className="se-button" title={tr("Open ~/.ssh/config in your text editor. Hosts you add there show up in the list.")} onClick={() => editSshConfig(p.host)}>{tr("Edit SSH Config…")}</button>
          <span className="se-grow" />
          <button type="button" className="se-button" style={{ minWidth: 88 }} onClick={p.cancel}>{tr("Cancel")}</button>
          <button type="button" className="se-button prominent" style={{ minWidth: 120 }} disabled={!ssh} onClick={() => p.done(ssh, path)}>{tr("Use This Server")}</button>
        </>
      }
    >
      <RemoteHostSetup host={p.host} ssh={ssh} setSsh={setSsh} path={path} setPath={setPath} spaces={p.spaces} />
    </DialogFrame>
  );
}

// MARK: - Glyphs

const Glyph = ({ children, size = 13 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);
const MoonGlyph = () => (
  <svg width={12} height={12} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M13.6 10.2A6 6 0 0 1 5.8 2.4a6 6 0 1 0 7.8 7.8z" fill="currentColor" />
  </svg>
);
const SunGlyph = () => (
  <svg width={13} height={13} viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="3.1" fill="currentColor" />
    <path d="M8 1.2v1.8M8 13v1.8M1.2 8H3M13 8h1.8M3.2 3.2l1.3 1.3M11.5 11.5l1.3 1.3M12.8 3.2l-1.3 1.3M4.5 11.5l-1.3 1.3" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" />
  </svg>
);
const SmileGlyph = () => (
  <Glyph>
    <circle cx="8" cy="8" r="6" />
    <path d="M5.5 9.5c.6.9 1.5 1.4 2.5 1.4s1.9-.5 2.5-1.4M6 6.3h.1M10 6.3h.1" />
  </Glyph>
);
const NoSignGlyph = () => (
  <Glyph size={11}>
    <circle cx="8" cy="8" r="6" />
    <path d="M3.8 3.8l8.4 8.4" />
  </Glyph>
);
const DevicesGlyph = () => (
  <Glyph size={14}>
    <path d="M2.5 4h8v5.5h-8zM1 11.5h9.5M12 6h3v7.5h-3zM13.3 12h.4" />
  </Glyph>
);
const UpDownGlyph = () => (
  <span className="se-updown">
    <Glyph size={10}>
      <path d="M5 6 8 3l3 3M5 10l3 3 3-3" />
    </Glyph>
  </span>
);
const Chevron = ({ dir }: { dir: "left" | "right" }) => (
  <Glyph size={9}>
    <path d={dir === "right" ? "M6 3l5 5-5 5" : "M10 3 5 8l5 5"} />
  </Glyph>
);

/** The "New Profile" alert (SpaceEditor.swift promptNewProfile): a name, Create / Cancel. */
function NewProfileDialog({ create, cancel }: { create(name: string): void; cancel(): void }) {
  const [nm, setNm] = useState("");
  const ok = nm.trim().length > 0;
  return (
    <div className="se-alert-wrap" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), cancel())}>
      <div className="se-alert" role="alertdialog" aria-label={tr("New Profile")}>
        <strong>{tr("New Profile")}</strong>
        <p>{tr("Spaces assigned to this profile share cookies, logins, and extensions.")}</p>
        <input
          autoFocus
          value={nm}
          placeholder={tr("Profile name (e.g. Work)")}
          onChange={(e) => setNm(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              if (ok) create(nm.trim());
            }
          }}
        />
        <div className="se-alert-buttons">
          <button type="button" className="se-plain" onClick={cancel}>{tr("Cancel")}</button>
          <button type="button" className="se-plain primary" disabled={!ok} onClick={() => ok && create(nm.trim())}>{tr("Create")}</button>
        </div>
      </div>
    </div>
  );
}
