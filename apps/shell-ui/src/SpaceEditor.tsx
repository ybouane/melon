/**
 * The Space editor, as macOS's (macos/Sources/Melon/UI/SpaceEditor.swift, BackgroundPicker.swift and
 * SpaceLocationDialogs.swift): a 500×640 dark card with the Space's look as a hero, then Style, Color, Second color and
 * Grain (Flat) or See-through (Glass), Icon, Location, Profile and Synchronization, and Cancel / Save at the bottom.
 * Sizes are the Mac's points, in DIPs. The location dialogs open over the editor, inside its card.
 */
import type { Host } from "@melon/bridge";
import { forwardRef, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useCloudStatus } from "./Account.js";
import type { Environment } from "./Connections.js";
import { callCore } from "./core.js";
import { showMenu, type MenuEntry } from "./menu.js";
import { Line, type LineName } from "./settingsKit.js";
import { backgroundString, DEFAULT_BACKGROUND, parseBackground, surfaceFor, type BackgroundStyle, type BackgroundTone, type SpaceBackground } from "./spaceBackground.js";
import type { Space, SpaceInput, SpaceSync } from "./spaces.js";
import "./space-editor.css";

const EMOJIS = ["🍉", "🚀", "💼", "🎨", "🧪", "📚", "🛠️", "🌐", "🔬", "🎯", "⚡️", "🌙", "🔥", "🧠", "📦", "🎵", "🐙", "🌸", "💡", "🏗️"];
/** The macOS palette: soft, low-saturation (Arc-like) accents. */
export const COLORS = ["#F2A6A6", "#F5C39B", "#F3E1A0", "#BFE3A8", "#A8DCD1", "#A6CFE8", "#AEB8F0", "#C9AEE8", "#EEA9D2", "#C3CAD2", "#9DD9C4", "#E8B89B"];
const DEFAULT_ACCENT = "#A6CFE8";
const STYLES: readonly { id: BackgroundStyle; title: string }[] = [
  { id: "flat", title: "Flat" },
  { id: "glass", title: "Glass" },
];
const TONES: readonly { id: BackgroundTone; title: string }[] = [
  { id: "dark", title: "Dark" },
  { id: "light", title: "Light" },
];

/** What the window wears while the editor is open. */
export interface SpaceLook {
  accent: string;
  accent2: string | null;
  background: string;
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

/** Where the Space runs, as edited: nowhere in particular, a folder on this computer, or a folder on a remote server. */
type Location =
  | { kind: "none" }
  | { kind: "local"; path: string }
  /** `environmentId` is empty for an older SSH-only Space (a host, no Melon Server). */
  | { kind: "server"; environmentId: string; path: string; ssh?: string; name?: string };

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
const folderName = (p: string) => (p === "~" || p === "" ? "Home" : lastPart(p));

type StopMode = "keepCopies" | "removeEverywhere" | "detachHere";

// MARK: - Editor

/** A click outside the editor: a short horizontal nudge that says "Save or Cancel" (SpaceEditor.swift:234-244). */
export function nudgeEditor(card: HTMLElement | null) {
  if (!card || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  // The Mac's steps, 45 ms apart: −8, 7, −5, 4, −2, 0.
  card.animate(
    [0, -8, 7, -5, 4, -2, 0].map((dx) => ({ translate: `${dx}px 0` })),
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
  const [servers, setServers] = useState<readonly Environment[]>([]);
  const [sub, setSub] = useState<"local" | "remote" | null>(null);

  // Sync
  const wasSynced = space ? space.sync?.enabled !== false : true;
  const isCopy = space?.sync?.origin === "remote";
  const [syncOn, setSyncOn] = useState(wasSynced);
  const [stopMode, setStopMode] = useState<StopMode | null>(null);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [accountOverride, setAccountOverride] = useState<boolean | undefined>(space?.sync?.accountAccess);
  const { status } = useCloudStatus(host, 5000);
  const signedIn = !!status?.signedIn;

  const accentHex = hsbToHex(color);
  const nameField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    callCore<Space[]>(host, "spaces.list", {}, 4000).then(setSpaces, () => {});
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
  const look = `${accentHex}|${hex2}|${backgroundString(bg)}`;
  const first = useRef(true);
  useEffect(() => {
    if (first.current && space) {
      first.current = false;
      return;
    }
    first.current = false;
    props.preview(accentHex, { accent: accentHex, accent2: hex2, background: backgroundString(bg) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [look]);

  // MARK: Profile

  /** The shared Default profile: the one most Spaces that aren't on their own share. */
  const defaultProfileId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of spaces) if (s.profileId && s.profileId !== s.id) counts.set(s.profileId, (counts.get(s.profileId) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  }, [spaces]);
  const isDefault = profileId === "" || profileId === defaultProfileId;
  /** Other shared profiles, named by the Spaces on them (the shell can't read profile names). */
  const otherProfiles = useMemo(() => {
    const by = new Map<string, string[]>();
    for (const s of spaces) {
      if (!s.profileId || s.profileId === s.id || s.profileId === defaultProfileId) continue;
      by.set(s.profileId, [...(by.get(s.profileId) ?? []), s.name]);
    }
    if (profileId && profileId !== "__own__" && !isDefault && !by.has(profileId)) by.set(profileId, []);
    return [...by].map(([id, names]) => ({ id, title: names.length ? `Shared with ${names.join(", ")}` : "Shared profile" }));
  }, [spaces, defaultProfileId, profileId, isDefault]);
  const profileName = profileId === "__own__" ? "Own profile" : isDefault ? "Default" : (otherProfiles.find((p) => p.id === profileId)?.title ?? "Shared profile");

  // MARK: Sync

  const runsOnRemoteServer = location.kind === "server";
  const accountOn = accountOverride ?? runsOnRemoteServer;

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
    if (!syncOn && !(wasSynced && space)) return "This Space stays on this computer: its name, tabs, folder and tools are never sent to Melon Cloud or your other devices.";
    if (!signedIn) return "Spaces sync to your other devices once you sign in to Melon in Settings ▸ Account & Sync. Turn this on to keep this Space on this computer only.";
    if (wasSynced && !syncOn) {
      if (stopMode === "removeEverywhere") return "When you save, this Space stops syncing and is removed from your other devices. Their access to its environment is revoked.";
      if (stopMode === "detachHere") return "When you save, this copy stops syncing and stays on this computer as it is.";
      return "When you save, this Space stops syncing. Copies on other devices are kept, and access they were given isn't revoked.";
    }
    return "This Space, its tabs and its connected environment are available on your other Melon devices, like every Space. Turn this on to keep it on this computer only.";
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
      name: n || "Untitled",
      icon,
      accent: accentHex,
      accent2: hex2,
      background: backgroundString(bg),
      folder: location.kind === "none" ? "" : location.path,
      server: location.kind === "server" ? { environmentId: location.environmentId, ssh: location.ssh } : undefined,
      ownProfile: profileId === "__own__",
      profileId: profileId === "__own__" ? undefined : profileId === "" ? (space ? defaultProfileId : undefined) : profileId,
      sync: syncToSave(),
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
      ? "No project folder"
      : location.kind === "local"
        ? `This PC — ${folderName(location.path)}`
        : `Remote server — ${server?.name ?? location.name ?? location.ssh?.replace(/^ssh:\/\//, "") ?? "Melon Server"}`;
  const locationDetail =
    location.kind === "none"
      ? syncsToOtherDevices
        ? "Tools open in your home folder on each device"
        : "Tools open in your home folder. Optional: a folder on this PC or a server"
      : location.kind === "local"
        ? location.path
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
          placeholder={space ? "Space name" : "Name your space"}
          spellCheck={false}
          onChange={(e) => setName(e.target.value)}
        />
      </div>

      <div className="se-scroll">
        <Section title="Style">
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

        <Section title="Color">
          {!showPicker ? (
            <div className="se-swatches">
              {COLORS.map((c) => (
                <button key={c} type="button" aria-label={c} className={same(c, accentHex) ? "se-swatch on" : "se-swatch"} style={{ background: c }} onClick={() => setColor(hexToHSB(c))} />
              ))}
              <span className="se-grow" />
              <button type="button" className="se-textbtn" title="Pick any colour" onClick={() => setShowPicker(true)}>
                Custom <Chevron dir="right" />
              </button>
            </div>
          ) : (
            <div className="se-picker">
              <div className="se-picker-head">
                <button type="button" className="se-textbtn" onClick={() => setShowPicker(false)}>
                  <Chevron dir="left" /> Presets
                </button>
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
            <Section title="Second color">
              <div className="se-swatches">
                <button type="button" className={hex2 === null ? "se-swatch none on" : "se-swatch none"} title="One color" aria-label="No second color" onClick={() => setHex2(null)}>
                  <NoSignGlyph />
                </button>
                {COLORS.map((c) => (
                  <button key={c} type="button" aria-label={c} className={same(c, hex2) ? "se-swatch on" : "se-swatch"} style={{ background: c }} onClick={() => setHex2(c)} />
                ))}
                <span className="se-grow" />
                <label className="se-colorwell" title="Pick any color" style={{ background: hex2 ?? accentHex }}>
                  <input type="color" aria-label="Pick any color" value={(hex2 ?? accentHex).toLowerCase()} onChange={(e) => setHex2(hex6(e.target.value) ?? null)} />
                </label>
              </div>
            </Section>
            <Section title="Grain" reset={() => setBg({ ...bg, noise: DEFAULT_BACKGROUND.noise })}>
              <Amount value={bg.noise} set={(noise) => setBg({ ...bg, noise })} label="Grain" />
            </Section>
          </>
        ) : (
          <Section title="See-through" reset={() => setBg({ ...bg, seeThrough: DEFAULT_BACKGROUND.seeThrough })}>
            <Amount value={bg.seeThrough} set={(seeThrough) => setBg({ ...bg, seeThrough })} label="See-through" />
          </Section>
        )}

        <Section title="Icon">
          <div className="se-emojis">
            {EMOJIS.map((e) => (
              <button key={e} type="button" className={e === icon ? "se-emoji on" : "se-emoji"} onClick={() => setIcon(e)}>
                {e}
              </button>
            ))}
          </div>
          <div className="se-pills">
            <button type="button" className="se-pill" onClick={() => setEmojiField(!emojiField)}>
              <SmileGlyph /> More Emoji
            </button>
            {emojiField && (
              <input
                autoFocus
                className="se-emoji-capture"
                placeholder="Press Win + . or paste an emoji"
                onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
                onChange={(e) => {
                  const picked = lastGrapheme(e.target.value.trim());
                  if (picked) setIcon(picked);
                  e.target.value = "";
                }}
              />
            )}
            {icon.startsWith("img:") && <span className="se-note">custom image</span>}
          </div>
        </Section>

        <Section title="Location">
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
              aria-label="Change location"
              onClick={(e) =>
                menuAt(e.currentTarget, [
                  { label: "Folder on This PC…", run: () => setSub("local") },
                  { label: "Remote Server…", run: () => setSub("remote") },
                  ...(location.kind !== "none" ? [null, { label: "Remove Location", run: () => setLocation({ kind: "none" }) }] : []),
                ])
              }
            >
              {location.kind !== "none" ? "Change…" : "Choose…"}
            </button>
          </div>
        </Section>

        <Section title="Profile">
          <button
            type="button"
            className="se-profile"
            onClick={(e) =>
              menuAt(e.currentTarget, [
                { label: `${isDefault && profileId !== "__own__" ? "✓  " : ""}Default`, run: () => setProfileId("") },
                ...(otherProfiles.length ? [null] : []),
                ...otherProfiles.map((p) => ({ label: `${profileId === p.id ? "✓  " : ""}${p.title}`, run: () => setProfileId(p.id) })),
                null,
                { label: `${profileId === "__own__" ? "✓  " : ""}Own profile (isolated)`, run: () => setProfileId("__own__") },
              ])
            }
          >
            <Line name="person.crop.circle" size={14} />
            <span>{profileName}</span>
            <span className="se-grow" />
            <UpDownGlyph />
          </button>
          <p className="se-hint">Spaces on the same profile share cookies, logins, history &amp; extensions.</p>
        </Section>

        {status?.configured !== false && (
          <Section title="Synchronization">
            <div className="se-card">
              <div className="se-sync-row">
                <span className="se-sync-icon">
                  <Line name="arrow.triangle.2.circlepath" size={14} />
                </span>
                <span className="se-sync-title">Don't sync this Space</span>
                <Switch on={!syncOn} set={setOptOut} label="Don't sync this Space" />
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
                    <span className="se-sync-title">Available on all my devices</span>
                    <small>Any device signed in to your Melon account can open its terminals, agents and files.</small>
                  </span>
                  <Switch on={accountOn} set={setAccountOverride} label="Available on all my devices" />
                </div>
              </div>
            )}
          </Section>
        )}
      </div>

      <div className="se-footer">
        {/* No Delete here, as on macOS: Delete Space is in the Space's menu and Settings ▸ Spaces, and asks first. */}
        <span className="se-grow" />
        <button type="button" className="se-button" style={{ minWidth: 96 }} onClick={props.cancel}>
          Cancel
        </button>
        <button type="submit" className="se-button prominent" style={{ minWidth: 128 }}>
          {space ? "Save" : "Create Space"}
        </button>
      </div>

      {confirmingStop && (
        <div className="se-confirm">
          <div className="se-confirm-card" role="alertdialog" aria-label={`Stop syncing ${space?.name ?? "this Space"}?`}>
            <h3>Stop syncing {space?.name ?? "this Space"}?</h3>
            <p>
              This Space will stop syncing from this computer.
              <br />
              What should happen to copies already on other devices?
            </p>
            <StopChoice
              title="Keep existing copies"
              detail="They become independent. Access already given to them isn't revoked."
              pick={() => {
                setStopMode("keepCopies");
                setSyncOn(false);
                setConfirmingStop(false);
              }}
            />
            <StopChoice
              title="Remove from all devices"
              detail="Revokes their access to its environment now, and deletes the copies as each device connects. The Space stays here."
              destructive
              pick={() => {
                setStopMode("removeEverywhere");
                setSyncOn(false);
                setConfirmingStop(false);
              }}
            />
            <button type="button" className="se-plain" onClick={() => setConfirmingStop(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {sub && <div className="se-dim" />}
      {sub === "local" && (
        <LocalFolderDialog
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
          servers={servers}
          spaces={spaces}
          initial={location.kind === "server" ? location : undefined}
          done={(env, path) => {
            setLocation({ kind: "server", environmentId: env.environmentId, path, ssh: env.sshHost, name: env.name });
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
        title={reset ? "Double-click to reset to the default" : undefined}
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

function Switch({ on, set, label }: { on: boolean; set(on: boolean): void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className={on ? "se-switch on" : "se-switch"} onClick={() => set(!on)}>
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
  return (
    <span className="se-icon" style={{ fontSize: size }}>
      {icon && !icon.startsWith("img:") ? icon : "🍉"}
    </span>
  );
}

// MARK: - Background previews (BackgroundPicker.swift)

let grainURL: string | undefined;
const GRAIN_PX = 256;
/** Film grain as macOS makes it (Theme.makeGrain): soft Gaussian grey noise, one speck per device pixel. Made once. */
function grain(): string {
  if (grainURL) return grainURL;
  const c = document.createElement("canvas");
  c.width = c.height = GRAIN_PX;
  const ctx = c.getContext("2d");
  if (!ctx) return "";
  const img = ctx.createImageData(GRAIN_PX, GRAIN_PX);
  for (let i = 0; i < img.data.length; i += 4) {
    // Irwin–Hall (four uniforms) is close to Gaussian: soft film grain rather than harsh salt-and-pepper.
    const g = (Math.random() + Math.random() + Math.random() + Math.random() - 2) / 0.577;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = Math.max(0, Math.min(255, 128 + g * 38));
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  grainURL = c.toDataURL();
  return grainURL;
}

/** A background's surface on its own: Flat's tone or gradient under grain, or Glass over the desktop. */
function Surface({ bg, hex, hex2 }: { bg: SpaceBackground; hex: string; hex2: string | null }) {
  const s = surfaceFor(hex, hex2, bg);
  // The mesh is sized to the window (vw); in a preview it's sized to the preview.
  const fill = s.fill.replace(/(\d+(?:\.\d+)?)vw/g, "$1cqw");
  return (
    <span className={`se-surface ${bg.style}`}>
      <span className="se-surface-fill" style={{ background: fill }} />
      {s.grain > 0 && <span className="se-surface-grain" style={{ backgroundImage: `url(${grain()})`, backgroundSize: GRAIN_PX / (window.devicePixelRatio || 1), opacity: s.grain }} />}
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
    <button type="button" className={p.selected ? "se-style on" : "se-style"} aria-label={`${p.title} style`} aria-pressed={p.selected} onClick={p.pick}>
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
      aria-label="Brightness"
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
        <button type="button" className="se-close" title="Cancel" aria-label="Cancel" onClick={p.cancel}>
          <Line name="xmark" size={10} />
        </button>
      </div>
      <div className="se-sub-body">{p.children}</div>
      <div className="se-sub-foot">{p.footer}</div>
    </div>
  );
}

function LocalFolderDialog({ initial, recents, done, cancel }: { initial: string; recents: string[]; done(path: string): void; cancel(): void }) {
  const [path, setPath] = useState(initial);
  const p = path.trim();
  return (
    <DialogFrame
      title="Project Folder"
      subtitle="Terminals, agents and files in this Space open in this folder on this PC."
      glyph="folder"
      height={470}
      cancel={cancel}
      submit={() => p && done(p)}
      footer={
        <>
          <span className="se-grow" />
          <button type="button" className="se-button" style={{ minWidth: 96 }} onClick={cancel}>
            Cancel
          </button>
          <button type="button" className="se-button prominent" style={{ minWidth: 128, maxWidth: 252 }} disabled={!p} onClick={() => done(p)}>
            <span className="se-ellipsis">Use “{folderName(p)}”</span>
          </button>
        </>
      }
    >
      <div className="se-step">
        <h6>Folder</h6>
        <label className="se-input mono">
          <Line name="folder" size={13} />
          <input autoFocus value={path} placeholder="C:\Users\you\Projects\app" spellCheck={false} onChange={(e) => setPath(e.target.value)} />
        </label>
      </div>
      {recents.length > 0 && (
        <div className="se-step">
          <h6>Recent</h6>
          <div className="se-list">
            {recents.map((r) => (
              <button key={r} type="button" className={r === p ? "se-list-row on" : "se-list-row"} title={r} onClick={() => setPath(r)} onDoubleClick={() => done(r)}>
                <Line name="clock" size={13} />
                <span className="se-list-text">
                  <strong>{lastPart(r)}</strong>
                  <small>{r}</small>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      <p className="se-footnote">Type or paste the folder's full path. Terminals, agents and files open there.</p>
    </DialogFrame>
  );
}

const live = (state: string) => state === "connected" || state === "ready";

function RemoteServerDialog(p: {
  host: Host;
  servers: readonly Environment[];
  spaces: readonly Space[];
  initial?: Extract<Location, { kind: "server" }>;
  done(env: Environment, path: string): void;
  cancel(): void;
}) {
  const [envId, setEnvId] = useState(p.initial?.environmentId ?? "");
  const [path, setPath] = useState(p.initial?.path && p.initial.path !== "~" ? p.initial.path : "");
  const [picking, setPicking] = useState(!p.initial?.environmentId);
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const env = p.servers.find((e) => e.environmentId === envId);
  const q = query.trim().toLowerCase();
  const matches = p.servers.filter((e) => !q || [e.name, e.sshHost ?? "", e.platform ?? ""].some((s) => s.toLowerCase().includes(q)));
  const recents = useMemo(() => {
    const seen = new Set<string>();
    return p.spaces.flatMap((s) => (s.folder?.environmentId === envId && s.folder.path && !seen.has(s.folder.path) && seen.add(s.folder.path) ? [{ name: s.name, path: s.folder.path }] : []));
  }, [p.spaces, envId]);

  const run = async (method: string, params: object, timeout: number) => {
    setBusy(true);
    setError(null);
    try {
      await callCore(p.host, method as never, params, timeout);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const pick = (e: Environment) => {
    if (e.environmentId !== envId) setPath("");
    setEnvId(e.environmentId);
    setPicking(false);
    setError(null);
    if (!live(e.state)) void run("remote.connect", { environmentId: e.environmentId }, 90_000);
  };
  const detail = (e: Environment) =>
    [e.active ? `${e.active.kind}${e.active.latencyMs ? ` · ${e.active.latencyMs} ms` : ""}` : e.sshHost ? `SSH · ${e.sshHost}` : undefined, e.platform]
      .filter(Boolean)
      .join(" · ") || e.state;

  return (
    <DialogFrame
      title="Remote Server"
      subtitle="Terminals, agents and files in this Space run on the server."
      glyph="server.rack"
      height={600}
      cancel={p.cancel}
      submit={() => {
        if (picking && matches[highlighted]) pick(matches[highlighted]!);
        else if (env) p.done(env, path.trim() || "~");
      }}
      footer={
        <>
          <span className="se-grow" />
          <button type="button" className="se-button" style={{ minWidth: 96 }} onClick={p.cancel}>
            Cancel
          </button>
          <button type="button" className="se-button prominent" style={{ minWidth: 128 }} disabled={!env} onClick={() => env && p.done(env, path.trim() || "~")}>
            Use This Server
          </button>
        </>
      }
    >
      <div className="se-step">
        <h6>Server</h6>
        <button
          type="button"
          className={`se-server${picking ? " open" : ""}${env ? " chosen" : ""}`}
          onClick={() => {
            setQuery("");
            setHighlighted(0);
            setPicking(!picking);
          }}
        >
          <Line name="server.rack" size={13} />
          {env ? (
            <span className="se-server-text">
              <strong>{env.name}</strong>
              <small>{detail(env)}</small>
            </span>
          ) : (
            <span className="se-server-placeholder">{p.initial?.ssh && !p.initial.environmentId ? p.initial.ssh : "Choose a server…"}</span>
          )}
          <span className="se-grow" />
          <UpDownGlyph />
        </button>
        {picking && (
          <div className="se-popover">
            <label className="se-search">
              <Line name="magnifyingglass" size={12} />
              <input
                autoFocus
                value={query}
                placeholder="Search servers"
                spellCheck={false}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setHighlighted(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") setHighlighted(Math.min(matches.length - 1, highlighted + 1));
                  else if (e.key === "ArrowUp") setHighlighted(Math.max(0, highlighted - 1));
                  else return;
                  e.preventDefault();
                }}
              />
            </label>
            {matches.length === 0 ? (
              <p className="se-empty">
                {p.servers.length ? "No server matches." : "No Melon Servers yet. Add one in Settings ▸ Connections: over SSH, or pair with a link from another Melon."}
              </p>
            ) : (
              <div className="se-popover-list">
                <h6>Your servers</h6>
                {matches.map((e, i) => (
                  <button key={e.environmentId} type="button" className={i === highlighted ? "se-host-row hi" : "se-host-row"} onMouseEnter={() => setHighlighted(i)} onClick={() => pick(e)}>
                    <span className={`se-dot ${live(e.state) ? "on" : e.state === "error" || e.state === "failed" ? "bad" : ""}`} />
                    <span className="se-list-text">
                      <strong>{e.name}</strong>
                      <small>{detail(e)}</small>
                    </span>
                    {e.environmentId === envId && <Line name="checkmark" size={11} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {env ? (
        <>
          <div className="se-step">
            <h6>Connection</h6>
            <div className="se-status">
              {serverStatus(env, busy, error, () => void run("remote.connect", { environmentId: env.environmentId }, 90_000), () =>
                void run("remote.acceptIdentity", { environmentId: env.environmentId, edPub: env.keyChanged?.presented }, 30_000),
              )}
            </div>
          </div>
          <div className="se-step">
            <h6>Project folder</h6>
            <label className="se-input mono">
              <Line name="folder" size={13} />
              <input value={path} placeholder="~ (your home folder on the server)" spellCheck={false} onChange={(e) => setPath(e.target.value)} />
            </label>
            {recents.length > 0 && (
              <div className="se-list">
                {recents.map((r) => (
                  <button key={r.path} type="button" className={r.path === path.trim() ? "se-list-row on" : "se-list-row"} title={r.path} onClick={() => setPath(r.path)}>
                    <Line name="clock" size={13} />
                    <span className="se-list-text">
                      <strong>{r.name}</strong>
                      <small>{r.path}</small>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      ) : (
        !picking && <p className="se-footnote">Melon Servers you've added in Settings ▸ Connections show up here. Terminals, agents and files run on the one you choose.</p>
      )}
    </DialogFrame>
  );
}

/** The chosen server's state, with what can be done about it. */
function serverStatus(env: Environment, busy: boolean, error: string | null, connect: () => void, trust: () => void) {
  if (env.keyChanged)
    return (
      <>
        <StatusLine tint="#ff6b6b" glyph="exclamationmark.triangle.fill" text="The server's identity has changed" />
        <p className="se-message">Melon won't connect until you trust its new key ({env.keyChanged.presentedFingerprint ?? "new key"}). Only do so if you know the server was reinstalled.</p>
        <button type="button" className="se-button small" disabled={busy} onClick={trust}>
          Trust the New Key
        </button>
      </>
    );
  if (busy || env.state === "connecting") return <StatusLine text={`Connecting to ${env.name}…`} />;
  if (live(env.state))
    return (
      <StatusLine tint="#30c85a" glyph="checkmark.circle.fill" text={`Connected${env.platform ? ` · ${env.platform}` : ""}`}>
        <button type="button" className="se-plain small" onClick={connect}>
          Check Again
        </button>
      </StatusLine>
    );
  return (
    <>
      <StatusLine tint="#f5a524" glyph="exclamationmark.triangle.fill" text={env.state === "disconnected" || env.state === "idle" ? "Not connected" : "Couldn't connect"} />
      {(error ?? env.lastError) && <p className="se-message">{error ?? env.lastError}</p>}
      <button type="button" className="se-button small" onClick={connect}>
        {env.state === "disconnected" || env.state === "idle" ? "Connect" : "Try Again"}
      </button>
    </>
  );
}

function StatusLine({ text, glyph, tint, children }: { text: string; glyph?: LineName; tint?: string; children?: ReactNode }) {
  return (
    <div className="se-status-line">
      {glyph ? (
        <span style={{ color: tint }}>
          <Line name={glyph} size={14} />
        </span>
      ) : (
        <span className="se-spinner" />
      )}
      <span>{text}</span>
      <span className="se-grow" />
      {children}
    </div>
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
