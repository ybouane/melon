import type { Host } from "@melon/bridge";
import { fromSaved, leaves, toSaved, type Folder, type PaneNode, type SavedPane, type Tab, type TabsAction, type TabsState } from "@melon/shell-model";
import { useEffect, useMemo, useRef } from "react";
import { useCloudStatus } from "./Account.js";
import { callCore } from "./core.js";
import type { Space } from "./spaces.js";
import { applyIncoming, legacyFields, locationOf } from "./spaceLocation.js";
import { SyncExtras } from "./syncExtras.js";
import { IS_PRIVATE, WINDOW_ROLE } from "./windowRole.js";
import { toolFor, toolURL, type ToolKind } from "./tools.js";

interface Change {
  collection: string;
  id: string;
  data: Record<string, unknown> | null;
  previous?: Record<string, unknown>;
  hlc: string;
}

const syncable = (t: Tab) => !!t.url && !t.url.startsWith("melon:") && !t.url.startsWith("about:");
const isTool = (t: Tab) => !!toolFor(t.url);
/** A split's record id: its smallest pane id, which stays while the split does. */
const splitIdOf = (node: PaneNode) => [...leaves(node)].sort()[0]!;

/** The browser's state as the records the Core syncs (docs/CLOUD-CORE.md). Tool tabs and splits are left out: not diffed. */
export function snapshotOf(tabs: TabsState, spaces: readonly Space[]) {
  const rec = <T,>(list: readonly T[], id: (x: T) => string, data: (x: T, i: number) => object) =>
    Object.fromEntries(list.map((x, i) => [id(x), data(x, i)]));
  const splitOf = new Map<string, string>();
  for (const sp of tabs.splits) for (const id of leaves(sp)) splitOf.set(id, splitIdOf(sp));
  const spaceOfTab = new Map(tabs.tabs.map((t) => [t.id, t.space]));
  return {
    ready: spaces.length > 0,
    // Spaces switched off for sync (their `sync.enabled` false, as the Mac stores it): the Core never pushes or takes in
    // their records, and their copies elsewhere are kept.
    excludedSpaces: spaces.filter((s) => s.sync?.enabled === false).map((s) => s.id),
    tooltabs: rec(tabs.tabs.filter(isTool), (t) => t.id, (t, order) => {
      const url = new URL(t.url.replace("melon://", "http://"));
      return {
        spaceId: t.space,
        kind: toolFor(t.url)!.kind,
        title: t.title,
        order,
        folderId: t.folder,
        listPinned: !!t.pinned,
        customTitle: t.name || undefined,
        splitId: splitOf.get(t.id),
        sid: url.searchParams.get("sid") ?? undefined,
      };
    }),
    splits: rec(tabs.splits, splitIdOf, (sp) => {
      const saved = toSaved(sp);
      return { spaceId: spaceOfTab.get(leaves(sp)[0]!) ?? "", tree: saved, axisVertical: !!saved.vertical, fractions: saved.fractions };
    }),
    // A Space's location (the newest it has seen or set here) and the older fields derived from it; without one the Core
    // keeps the record's as another device wrote them.
    spaces: rec(spaces, (s) => s.id, (s, order) => {
      const location = locationOf(s);
      return { name: s.name, icon: s.icon, accent: s.accent, accent2: s.accent2 ?? undefined, order, ...(location ? { location, ...legacyFields(location) } : {}) };
    }),
    folders: rec(tabs.folders, (f) => f.id, (f, order) => ({ spaceId: f.space, name: f.name, order, collapsed: !!f.collapsed, parentId: f.parent })),
    tabs: rec(tabs.tabs.filter(syncable), (t) => t.id, (t, order) => ({
      spaceId: t.space,
      url: t.home ?? t.url,
      title: t.title,
      pinned: !!t.favorite,
      listPinned: !!t.pinned && !t.favorite,
      folderId: t.folder,
      pinnedURL: t.home,
      customTitle: t.name || undefined,
      splitId: splitOf.get(t.id),
      order,
    })),
  };
}

interface SessionMaterial {
  signedIn: boolean;
  url?: string;
  accessToken?: string;
  version?: string;
  buildKey?: string;
  deviceId?: string;
  discoveryKey?: string;
  notesKeys?: Record<string, string>;
  accountAccess?: { epoch: number; keys: Record<string, string> };
}

/**
 * Hands the Core the account's Melon Cloud session (`remote.cloudSession`), as CloudSync.swift `updateCloudSession` does on
 * the Mac: discovery of the account's servers, this computer's published address while a synced Space runs here, account
 * access keys, notes sync. The Core holds the session and keyring, so `cloud.sessionMaterial` supplies them. Re-sent when the
 * token refreshes, which Spaces sync, or the servers change; signing out (or the Core restarting: `core.ready`) resets it.
 */
export function useCloudSession(host: Host, spaces: readonly Space[]) {
  const { status } = useCloudStatus(host, 5000);
  const signedIn = !!status?.signedIn && status.configured !== false;
  const me = status?.deviceId ?? undefined;
  const handed = useRef<string | null>(null);
  const busy = useRef(false);
  const latest = useRef(spaces);
  latest.current = spaces;

  const update = async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      if (!signedIn) {
        if (handed.current !== null && handed.current !== "signedOut") {
          await callCore(host, "remote.cloudSession", { signedOut: true }, 30_000);
          handed.current = "signedOut";
        } else if (handed.current === null) handed.current = "signedOut";
        return;
      }
      const list = latest.current;
      const synced = list.filter((s) => s.sync?.enabled !== false);
      const owned = (s: Space) => !s.sync?.ownerDeviceId || s.sync.ownerDeviceId === me;
      const publishLocal = synced.some((s) => owned(s) && !s.folder?.environmentId && !s.folder?.ssh && !!s.folder?.path);
      // The servers a synced Space here runs on, plus this computer's own: where account access keys are derived.
      const ids = new Set<string>();
      const info = await callCore<{ serverId?: string; environmentId?: string }>(host, "remote.info", {}, 8000).catch(() => undefined);
      const own = info?.serverId ?? info?.environmentId;
      if (own) ids.add(own);
      const envs = synced.some((s) => s.folder?.environmentId || s.folder?.ssh)
        ? await callCore<{ environmentId: string; serverId?: string; sshHost?: string }[]>(host, "remote.environments", {}, 8000).catch(() => [])
        : [];
      for (const s of synced) {
        const f = s.folder;
        if (f?.environmentId?.startsWith("ms2_")) ids.add(f.environmentId);
        const env = f && (f.environmentId || f.ssh) ? envs.find((e) => (f.environmentId ? e.environmentId === f.environmentId : e.sshHost === f.ssh)) : undefined;
        const sid = env?.serverId ?? env?.environmentId;
        if (sid) ids.add(sid);
        const loc = locationOf(s)?.serverId;
        if (loc) ids.add(loc);
      }
      const m = await callCore<SessionMaterial>(host, "cloud.sessionMaterial", { serverIds: [...ids].filter((i) => i.startsWith("ms2_")).sort() }, 30_000);
      if (!m.signedIn || !m.url || !m.accessToken) return;
      const notesSpaces = synced.map((s) => s.id).sort();
      const stamp = JSON.stringify([publishLocal, m.accessToken, m.discoveryKey ?? null, m.accountAccess ?? null, m.notesKeys ?? null, notesSpaces, m.deviceId ?? null]);
      if (stamp === handed.current) return;
      const params = {
        url: m.url,
        accessToken: m.accessToken,
        version: m.version ?? "",
        publishLocal,
        notesSpaces,
        ...(m.buildKey ? { buildKey: m.buildKey } : {}),
        ...(m.discoveryKey ? { discoveryKey: m.discoveryKey } : {}),
        ...(m.accountAccess ? { accountAccess: m.accountAccess } : {}),
        ...(m.notesKeys && Object.keys(m.notesKeys).length ? { notesKeys: m.notesKeys } : {}),
        ...(m.deviceId ? { deviceId: m.deviceId } : {}),
      };
      await callCore(host, "remote.cloudSession", params, 60_000);
      handed.current = stamp;
    } catch {
      // retried on the next change or poll
    } finally {
      busy.current = false;
    }
  };

  // The token is renewed by the Core; polling the material also picks up a refresh, a new keyring and Space changes.
  const key = JSON.stringify([signedIn, me, status?.vault?.holdsKey ?? null, spaces.map((s) => [s.id, s.sync?.enabled, s.sync?.ownerDeviceId, s.folder?.environmentId, s.folder?.ssh, !!s.folder?.path])]);
  useEffect(() => {
    void update();
    const t = signedIn ? setInterval(() => void update(), 60_000) : undefined;
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // A restarted Core has lost the session (it is kept in memory only).
  useEffect(
    () =>
      host.listen((e) => {
        if (e.type === "core.status" && e.state === "ready") {
          handed.current = null;
          void update();
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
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
  // A private window is off the record: nothing in it is ever synced. Only the first window reads and writes the extras.
  const on = !!status?.signedIn && !IS_PRIVATE;
  const latest = useRef({ tabs, spaces });
  const me = useRef<string | undefined>(undefined);
  me.current = status?.deviceId ?? undefined;
  latest.current = { tabs, spaces };
  const busy = useRef(false);

  // History, extensions, passwords and this computer in the device directory (syncExtras.ts).
  const pushRef = useRef<() => unknown>(() => undefined);
  const extras = useMemo(() => new SyncExtras(host, () => void pushRef.current()), [host]);
  const push = () =>
    callCore(host, "cloud.snapshot", { ...snapshotOf(latest.current.tabs, latest.current.spaces), ...(WINDOW_ROLE === "primary" ? extras.snapshot(latest.current.spaces) : {}) }, 10_000).catch(() => undefined);
  pushRef.current = push;
  useEffect(() => {
    if (!on || WINDOW_ROLE !== "primary") return;
    extras.start();
    extras.refresh(latest.current.spaces, true);
    const timer = setInterval(() => extras.refresh(latest.current.spaces), 5000);
    return () => {
      clearInterval(timer);
      extras.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, extras]);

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
          // Where it runs: a newer location someone chose rebinds the Space here (its folder, a server, or none).
          const here = latest.current.spaces.find((s) => s.id === c.id);
          const fields = { name: str(d.name) ?? "Space", icon: str(d.icon), accent: str(d.accent), accent2: str(d.accent2), ...applyIncoming(here, c.id, d, me.current) };
          await callCore(host, known.has(c.id as never) ? "spaces.update" : "spaces.create", known.has(c.id as never) ? { id: c.id, patch: fields } : { id: c.id, ...fields, folder: fields.folder ?? undefined }, 8000).catch(() => undefined);
        }
        for (const id of gone("spaces")) if (known.has(id as never)) await callCore(host, "spaces.delete", { id }, 8000).catch(() => undefined);
        if (changes.some((c) => c.collection === "spaces")) await reloadSpaces();

        const folders: Folder[] = up("folders").map((c) => ({ id: c.id, space: str(c.data!.spaceId) ?? "", name: str(c.data!.name) ?? "Folder", collapsed: c.data!.collapsed ? true : undefined, parent: str(c.data!.parentId) }));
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
            name: str(d.customTitle) || undefined,
            asleep: pinned ? true : undefined,
          };
        });
        const toolTabs: Tab[] = up("tooltabs").flatMap((c) => {
          const d = c.data!;
          const kind = str(d.kind) as ToolKind | undefined;
          const space = str(d.spaceId);
          if (!kind || !space || !toolFor(`melon://${kind}/`)) return [];
          const sid = str(d.sid);
          const url = sid && kind === "terminal" ? `melon://terminal/?sid=${sid}` : toolURL(kind);
          const folder = str(d.folderId);
          const pinned = !!d.listPinned || !!folder;
          return [{ id: c.id, space, url, title: str(d.title) ?? "", name: str(d.customTitle) || undefined, pinned: pinned || undefined, home: pinned ? url : undefined, folder, asleep: pinned ? true : undefined }];
        });
        const nodes: PaneNode[] = up("splits").flatMap((c) => {
          const live = new Set([...latest.current.tabs.tabs.map((t) => t.id), ...remoteTabs.map((t) => t.id), ...toolTabs.map((t) => t.id)]);
          const node = c.data!.tree ? fromSaved(c.data!.tree as SavedPane, live) : undefined;
          return node && "children" in node ? [node] : [];
        });
        // The extras go to the profiles of the Spaces this computer has (those just made from this batch included).
        const profiles: Pick<Space, "id" | "profileId" | "sync">[] = [...latest.current.spaces, ...up("spaces").filter((c) => !known.has(c.id as never)).map((c) => ({ id: c.id, profileId: c.id }))];
        extras.apply(
          changes.filter((c) => c.collection === "history" || c.collection === "extensions" || c.collection === "passwords"),
          profiles as Space[],
        );
        dispatch({
          type: "remote",
          tabs: [...remoteTabs, ...toolTabs].filter((t) => t.space),
          folders: folders.filter((f) => f.space),
          goneTabs: [...gone("tabs"), ...gone("tooltabs")],
          goneFolders: gone("folders"),
          splits: nodes,
        });
        // A split another device took apart: its panes are separated here.
        for (const id of gone("splits")) {
          const mine = latest.current.tabs.splits.find((sp) => splitIdOf(sp) === id);
          if (mine) for (const tab of leaves(mine)) dispatch({ type: "unsplit", id: tab });
        }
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
