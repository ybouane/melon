import type { Host } from "@melon/bridge";
import { useCallback, useEffect, useState } from "react";
import { callCore } from "./core.js";

/** What the shell UI uses of the Core's Space (packages/types). */
export interface Space {
  id: string;
  name: string;
  icon?: string;
  accent?: string;
  accent2?: string | null;
  profileId: string;
  folder?: { path?: string; environmentId?: string; ssh?: string };
}

/** The folder binding of an editor's input. */
export const folderOf = (input: Pick<SpaceInput, "folder" | "server">) =>
  input.folder ? { path: input.folder, ...(input.server ? { environmentId: input.server.environmentId, ssh: input.server.ssh } : {}) } : undefined;

/** A Space without a colour: the neutral grey of the macOS chrome over a plain desktop. */
const COLOR = "#b4b4b2";

export interface SpaceInput {
  name: string;
  icon: string;
  accent: string;
  folder: string;
  /** A server (a Melon environment) the folder is on; absent: this computer. */
  server?: { environmentId: string; ssh?: string };
  ownProfile: boolean;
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

export const accentOf = (space: Space | undefined) => space?.accent ?? COLOR;

/** The Spaces, which live in the Core. Empty until it has answered; a first run gets one. */
export function useSpaces(host: Host) {
  const [spaces, setSpaces] = useState<readonly Space[]>([]);

  useEffect(() => {
    let gone = false;
    // The Core starts beside the window, so the first calls can come before it listens.
    const load = async () => {
      try {
        let list = await callCore<Space[]>(host, "spaces.list", {}, 2000);
        if (!list.length) {
          list = [await callCore<Space>(host, "spaces.create", { name: "Melon", icon: "🍉" })];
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

  const create = useCallback(
    async (input: SpaceInput) => {
      const space = await callCore<Space>(host, "spaces.create", {
        name: input.name,
        icon: input.icon,
        accent: input.accent,
        folder: folderOf(input),
        // Without one the Space shares the default profile's cookies, logins and extensions.
        profileId: input.ownProfile ? "__own__" : undefined,
      });
      setSpaces((all) => [...all, space]);
      return space;
    },
    [host],
  );

  const update = useCallback(
    async (id: string, patch: Partial<Space>) => {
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

  return { spaces, create, update, remove, reload };
}
