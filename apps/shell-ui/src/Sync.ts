import type { Host } from "@melon/bridge";
import type { Folder, Tab, TabsAction, TabsState } from "@melon/shell-model";
import { useEffect, useRef } from "react";
import { useCloudStatus } from "./Account.js";
import { callCore } from "./core.js";
import type { Space } from "./spaces.js";

interface Change {
  collection: string;
  id: string;
  data: Record<string, unknown> | null;
  hlc: string;
}

const syncable = (t: Tab) => !!t.url && !t.url.startsWith("melon:") && !t.url.startsWith("about:");

/** The browser's state as the records the Core syncs (docs/CLOUD-CORE.md). Tool tabs and splits are left out: not diffed. */
export function snapshotOf(tabs: TabsState, spaces: readonly Space[]) {
  const rec = <T,>(list: readonly T[], id: (x: T) => string, data: (x: T, i: number) => object) =>
    Object.fromEntries(list.map((x, i) => [id(x), data(x, i)]));
  return {
    ready: spaces.length > 0,
    spaces: rec(spaces, (s) => s.id, (s, order) => ({ name: s.name, icon: s.icon, accent: s.accent, accent2: s.accent2 ?? undefined, order })),
    folders: rec(tabs.folders, (f) => f.id, (f, order) => ({ spaceId: f.space, name: f.name, order, collapsed: !!f.collapsed })),
    tabs: rec(tabs.tabs.filter(syncable), (t) => t.id, (t, order) => ({
      spaceId: t.space,
      url: t.home ?? t.url,
      title: t.title,
      pinned: !!t.favorite,
      listPinned: !!t.pinned && !t.favorite,
      folderId: t.folder,
      pinnedURL: t.home,
      order,
    })),
  };
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** Keeps the Core's sync in step with the tabs: pushes snapshots, applies what other devices changed. */
export function useCloudSync(
  host: Host,
  tabs: TabsState,
  spaces: readonly Space[],
  dispatch: (action: TabsAction) => void,
  reloadSpaces: () => Promise<void>,
) {
  const { status } = useCloudStatus(host, 5000);
  const on = !!status?.signedIn;
  const latest = useRef({ tabs, spaces });
  latest.current = { tabs, spaces };
  const busy = useRef(false);

  const push = () => callCore(host, "cloud.snapshot", snapshotOf(latest.current.tabs, latest.current.spaces), 10_000).catch(() => undefined);

  // A change in what we have is sent about a second later.
  useEffect(() => {
    if (!on || busy.current) return;
    const timer = setTimeout(() => void push(), 1000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, tabs, spaces]);

  // What other devices changed is fetched, applied, acknowledged, and then a fresh snapshot is sent.
  useEffect(() => {
    if (!on) return;
    const take = async () => {
      if (busy.current) return;
      busy.current = true;
      try {
        const { changes } = await callCore<{ changes: Change[] }>(host, "cloud.sync.pending", {}, 6000);
        if (!changes?.length) return;
        const up = (c: string) => changes.filter((x) => x.collection === c && x.data);
        const gone = (c: string) => changes.filter((x) => x.collection === c && !x.data).map((x) => x.id);
        const known = new Set(latest.current.spaces.map((s) => s.id));
        for (const c of up("spaces")) {
          const d = c.data!;
          const fields = { name: str(d.name) ?? "Space", icon: str(d.icon), accent: str(d.accent), accent2: str(d.accent2) };
          await callCore(host, known.has(c.id as never) ? "spaces.update" : "spaces.create", known.has(c.id as never) ? { id: c.id, patch: fields } : { id: c.id, ...fields }, 8000).catch(() => undefined);
        }
        for (const id of gone("spaces")) if (known.has(id as never)) await callCore(host, "spaces.delete", { id }, 8000).catch(() => undefined);
        if (changes.some((c) => c.collection === "spaces")) await reloadSpaces();

        const folders: Folder[] = up("folders").map((c) => ({ id: c.id, space: str(c.data!.spaceId) ?? "", name: str(c.data!.name) ?? "Folder", collapsed: c.data!.collapsed ? true : undefined }));
        const remoteTabs: Tab[] = up("tabs").map((c) => {
          const d = c.data!;
          const folder = str(d.folderId);
          const pinned = !!d.listPinned || !!folder || !!d.pinned;
          return {
            id: c.id,
            space: str(d.spaceId) ?? "",
            url: str(d.url) ?? "",
            title: str(d.title) ?? "",
            favorite: d.pinned ? true : undefined,
            pinned: pinned && !d.pinned ? true : undefined,
            home: pinned ? (str(d.pinnedURL) ?? str(d.url)) : undefined,
            folder,
            asleep: pinned ? true : undefined,
          };
        });
        dispatch({ type: "remote", tabs: remoteTabs.filter((t) => t.space), folders: folders.filter((f) => f.space), goneTabs: gone("tabs"), goneFolders: gone("folders") });
        await callCore(host, "cloud.sync.ack", { changes: changes.map(({ collection, id, hlc }) => ({ collection, id, hlc })) }, 8000);
        // The new state is read after React has applied the change.
        setTimeout(() => void push(), 300);
      } catch {
        // Tried again on the next round.
      } finally {
        busy.current = false;
      }
    };
    void take();
    const timer = setInterval(() => void take(), 2500);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, host]);
}
