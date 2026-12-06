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
  folder?: { path?: string };
}

const COLOR = "#2f5fd0";

/** The gradient's far end: the Space's own, else a deeper teal-leaning mix of its accent. */
export const accent2Of = (space: Space | undefined) =>
  space?.accent2 ?? `color-mix(in srgb, ${accentOf(space)} 45%, #0f6f6a)`;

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
          list = [await callCore<Space>(host, "spaces.create", { name: "Personal", icon: "🍉", accent: COLOR })];
        }
        if (!gone) setSpaces(list);
      } catch {
        if (!gone) setTimeout(load, 500);
      }
    };
    void load();
    return () => void (gone = true);
  }, [host]);

  const create = useCallback(
    async (name: string, folder: string, ownProfile: boolean) => {
      const space = await callCore<Space>(host, "spaces.create", {
        name,
        accent: COLOR,
        folder: folder ? { path: folder } : undefined,
        // Without one the Space shares the default profile's cookies, logins and extensions.
        profileId: ownProfile ? "__own__" : undefined,
      });
      setSpaces((all) => [...all, space]);
      return space;
    },
    [host],
  );

  return { spaces, create };
}
