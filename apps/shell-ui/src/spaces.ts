import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";
import { track } from "./telemetry.js";

/** What the shell UI uses of the Core's Space (packages/types). */
export interface Space {
  id: string;
  name: string;
  icon?: string;
  accent?: string;
  accent2?: string | null;
  /** The window background, as macOS stores it ("glass dark noise=0.50 see=0.50"); see spaceBackground.ts. */
  background?: string | null;
  profileId: string;
  folder?: { path?: string; environmentId?: string; ssh?: string; remoteSpaceId?: string } | null;
  /** Where it runs, as the account's devices last chose it (spaceLocation.ts); absent: never chosen. */
  location?: unknown;
  /** How the Space syncs to the account's other devices (packages/types SpaceSync). Absent: it syncs. */
  sync?: SpaceSync;
}

/** Per-Space sync, as the Core stores it: `enabled:false` opts the Space out; `accountAccess` is "Available on all my devices". */
export interface SpaceSync {
  enabled: boolean;
  ownerDeviceId?: string;
  enabledAt?: number;
  origin?: "local" | "remote";
  detachedAt?: number;
  accountAccess?: boolean;
}

/** The folder binding of an editor's input. */
export const folderOf = (input: Pick<SpaceInput, "folder" | "server">) =>
  input.folder || input.server
    ? { path: input.folder || "~", ...(input.server ? { environmentId: input.server.environmentId, ...(input.server.ssh ? { ssh: input.server.ssh } : {}) } : {}) }
    : undefined;

/** A Space without a colour: macOS's neutral slate (Theme.swift:131-136). */
const COLOR = "#6b7280"; // tokens: --m-color-accent-default

export interface SpaceInput {
  name: string;
  icon: string;
  accent: string;
  folder: string;
  /** A server (a Melon environment) the folder is on; absent: this computer. */
  /** `deviceId`: the folder is on another of the account's devices, served by that device's own Melon Server. */
  server?: { environmentId: string; ssh?: string; deviceId?: string; deviceName?: string };
  /** Its own isolated profile (the editor's "Own profile"); `profileId` names another one. */
  ownProfile: boolean;
  /** A profile to use: the Default profile's id or a named one's. Absent with `ownProfile` false: the Default. */
  profileId?: string;
  /** The gradient's second color; null: one color. */
  accent2?: string | null;
  /** The window background, as stored (spaceBackground.ts `backgroundString`). */
  background?: string;
  /** The sync to store with the Space; undefined leaves it as it is. */
  sync?: SpaceSync;
  /** On a non-Default profile: fill it with the Default profile's extensions (macOS importExtensionsFromDefault). */
  importExtensions?: boolean;
  /** The Space's sync was switched off (and what becomes of its copies) or back on. */
  stopSync?: "keepCopies" | "removeEverywhere" | "detachHere" | "on";
  /** False when the location wasn't touched: an edit then leaves the folder binding as it is. */
  locationChanged?: boolean;
}

/** What `spaces.update` takes: a Space's fields, with null clearing the folder. */
export type SpacePatch = Partial<Omit<Space, "folder">> & { folder?: Space["folder"] };

/** The patch an edit makes: every field the editor shows, the folder only when its location changed. */
export function patchOf(input: SpaceInput): SpacePatch {
  return {
    name: input.name,
    icon: input.icon,
    accent: input.accent,
    accent2: input.accent2 ?? null,
    ...(input.background ? { background: input.background } : {}),
    ...(input.ownProfile ? { profileId: "__own__" } : input.profileId ? { profileId: input.profileId } : {}),
    ...(input.sync ? { sync: input.sync } : {}),
    // null clears the binding (no project folder); undefined would be dropped on the way and change nothing.
    ...(input.locationChanged === false ? {} : { folder: folderOf(input) ?? null }),
  };
}

/** The gradient's far end: the Space's own, else a deeper teal-leaning mix of its accent. */
export const accent2Of = (space: Space | undefined) =>
  space?.accent2 ?? `color-mix(in srgb, ${accentOf(space)} 45%, #0f6f6a)`;

/** A light accent needs dark text over it: its approximate luminance, 0 to 1. */
export function isLight(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return false;
  const n = parseInt(m[1]!, 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.66;
}

/** A color as CSS wants it: macOS stores Space colors without the "#". */
export const hexColor = (hex: string) => (/^[0-9a-f]{3,8}$/i.test(hex) ? `#${hex}` : hex);

export const accentOf = (space: Pick<Space, "accent"> | undefined) => (space?.accent ? hexColor(space.accent) : COLOR);

const FIRST_KEY = "melon.shell.firstSpace";
/** The Space this computer made on its first run (not sent to an account that has its own while it is still empty). */
export const firstSpace = () => localStorage.getItem(FIRST_KEY) ?? undefined;

/** A Space's theme, as last seen: what the window is drawn with until the Core has answered. */
export type SpaceLook = Pick<Space, "id" | "accent" | "accent2" | "background">;
const LOOKS_KEY = "melon.shell.spaceLooks";

export function savedLooks(): SpaceLook[] {
  try {
    const looks = JSON.parse(localStorage.getItem(LOOKS_KEY) ?? "[]") as unknown;
    return Array.isArray(looks) ? looks.filter((l): l is SpaceLook => typeof (l as SpaceLook | null)?.id === "string") : [];
  } catch {
    return [];
  }
}

const saveLooks = (spaces: readonly Space[]) =>
  localStorage.setItem(LOOKS_KEY, JSON.stringify(spaces.map(({ id, accent, accent2, background }): SpaceLook => ({ id, accent, accent2, background }))));

/** The Spaces, which live in the Core. Empty until it has answered; a first run gets one. */
export function useSpaces(host: Host) {
  const [spaces, setSpaces] = useState<readonly Space[]>([]);
  const [looks] = useState(savedLooks);
  useEffect(() => {
    if (spaces.length) saveLooks(spaces);
  }, [spaces]);

  useEffect(() => {
    let gone = false;
    // The Core starts beside the window, so the first calls can come before it listens.
    const load = async () => {
      try {
        let list = await callCore<Space[]>(host, "spaces.list", {}, 2000);
        if (!list.length) {
          list = [await callCore<Space>(host, "spaces.create", { name: "Melon", icon: "🍉" })];
          localStorage.setItem(FIRST_KEY, list[0]!.id);
        }
        if (!gone) setSpaces(list);
      } catch {
        if (!gone) setTimeout(load, 500);
      }
    };
    void load();
    return () => void (gone = true);
  }, [host]);

  /** Reads the Spaces again (after another device changed them). */
  const reload = useCallback(async () => {
    setSpaces(await callCore<Space[]>(host, "spaces.list", {}, 4000));
  }, [host]);

  // A Space changed outside this window (another window of the app): read the list again.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unlisten = host.listen((e) => {
      if (e.type !== "core.event" || (e.event !== "space.updated" && e.event !== "space.removed") || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void reload().catch(() => undefined);
      }, 200);
    });
    return () => {
      unlisten();
      clearTimeout(timer);
    };
  }, [host, reload]);

  const create = useCallback(
    async (input: SpaceInput) => {
      const space = await callCore<Space>(host, "spaces.create", {
        name: input.name,
        icon: input.icon,
        accent: input.accent,
        accent2: input.accent2 ?? undefined,
        background: input.background,
        folder: folderOf(input),
        // Without one the Space shares the default profile's cookies, logins and extensions.
        profileId: input.ownProfile ? "__own__" : input.profileId || undefined,
        sync: input.sync,
      });
      setSpaces((all) => [...all, space]);
      track("space_create", { folder: !!input.folder, remote: !!input.server, count: spaces.length + 1 });
      return space;
    },
    [host],
  );

  const update = useCallback(
    async (id: string, patch: SpacePatch) => {
      const space = await callCore<Space>(host, "spaces.update", { id, patch });
      setSpaces((all) => all.map((s) => (s.id === id ? space : s)));
      return space;
    },
    [host],
  );

  const remove = useCallback(
    async (id: string) => {
      await callCore<void>(host, "spaces.delete", { id });
      setSpaces((all) => all.filter((s) => s.id !== id));
    },
    [host],
  );

  return { spaces, looks, create, update, remove, reload };
}
