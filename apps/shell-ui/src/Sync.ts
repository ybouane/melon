import type { Host } from "@melon/bridge";
import type { TabsAction, TabsState } from "@melon/shell-model";
import { useEffect, useMemo, useRef } from "react";
import { useCloudStatus } from "./Account.js";
import { callCore } from "./core.js";
import { firstSpace, type Space, type SpacePatch } from "./spaces.js";
import { saved } from "./store.js";
import { adoptImageIcon, onImageIcons } from "./spaceIcons.js";
import { healServer, locationOf, recordBinding, recordHasNoFolder } from "./spaceLocation.js";
import { SyncExtras } from "./syncExtras.js";
import { SyncLoop } from "./syncLoop.js";
import { IS_PRIVATE, WINDOW_ROLE } from "./windowRole.js";
import { snapshotOf, type Here } from "./syncModel.js";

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
  /** A change came while a hand-off was on its way: do it again after, or it waits for the minute's poll. */
  const again = useRef(false);
  const rerun = useRef<() => Promise<void>>(async () => {});
  const latest = useRef(spaces);
  latest.current = spaces;

  const update = async () => {
    if (busy.current) {
      again.current = true;
      return;
    }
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
      if (again.current) {
        again.current = false;
        void rerun.current();
      }
    }
  };

  rerun.current = update;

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

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const owned = (s: Space) => s.sync?.origin !== "remote";

/**
 * A Space's sync switched off or back on (CloudSync.swift `stopSync` / `enableSync`), before the Space itself is saved.
 * "removeEverywhere" deletes its copies and takes back the access they were given; its files and processes stay.
 */
export async function setSpaceSync(host: Host, spaceId: string, mode: StopMode | "on"): Promise<void> {
  if (mode === "on") return void (await callCore(host, "cloud.sync.resumeSpace", { spaceId }, 8000).catch(() => undefined));
  await callCore(host, "cloud.sync.stopSpace", { spaceId, mode }, 30_000).catch(() => undefined);
  if (mode === "removeEverywhere") await callCore(host, "remote.revokeGrant", { spaceId }, 60_000).catch(() => undefined);
}
export type StopMode = "keepCopies" | "removeEverywhere" | "detachHere";

/** Keeps the Core's sync in step with the tabs: pushes snapshots, applies what other devices changed. */
export function useCloudSync(
  host: Host,
  tabs: TabsState,
  spaces: readonly Space[],
  dispatch: (action: TabsAction) => void,
  reloadSpaces: () => Promise<void>,
) {
  const { status } = useCloudStatus(host, 5000);
  // A private window is off the record: nothing in it is ever synced. Only the first window syncs: its tabs are the
  // session, while another window has only part of them, and sent as the whole it would close the rest everywhere.
  const on = !!status?.signedIn && !IS_PRIVATE && WINDOW_ROLE === "primary";
  const latest = useRef({ tabs, spaces });
  const here = useRef<Here>({});
  here.current.me = status?.deviceId ?? undefined;
  here.current.firstSpace = firstSpace();
  latest.current = { tabs, spaces };
  const loop = useRef<SyncLoop | undefined>(undefined);

  // History, extensions, passwords and this computer in the device directory (syncExtras.ts).
  const pushRef = useRef<() => unknown>(() => undefined);
  const extras = useMemo(() => new SyncExtras(host, () => void pushRef.current()), [host]);
  pushRef.current = () => loop.current?.push();
  const reload = useRef(reloadSpaces);
  reload.current = reloadSpaces;
  const act = useRef(dispatch);
  act.current = dispatch;

  // What other devices changed is applied as it is announced (and asked for now and then), and what changed here is sent.
  useEffect(() => {
    if (!on) return;
    const l = new SyncLoop({
      call: (method, params, timeout) => callCore(host, method as Parameters<typeof callCore>[1], params ?? {}, timeout),
      tabs: () => latest.current.tabs,
      spaces: () => latest.current.spaces,
      me: () => here.current.me,
      firstSpace: () => here.current.firstSpace,
      snapshot: () => ({ ...snapshotOf(latest.current.tabs, latest.current.spaces, here.current), ...extras.snapshot(latest.current.spaces), saved: { ...saved } }),
      dispatch: (action) => act.current(action),
      reloadSpaces: () => reload.current(),
      extras: (changes, list) => extras.apply(changes, list as Space[]),
    });
    loop.current = l;
    const unlisten = host.listen((e) => {
      if (e.type === "core.event" && e.event === "cloud.remote") void l.take();
      // A restarted Core hasn't seen this window's tabs yet.
      else if (e.type === "core.status" && e.state === "ready") void l.take().then(() => l.push());
    });
    void l.take();
    // Timers are slowed in a covered window; announcements are not. These are the fallback.
    const timer = setInterval(() => void l.take(), 2500);
    const sweep = setInterval(() => void l.push(), 30_000);
    return () => {
      unlisten();
      clearInterval(timer);
      clearInterval(sweep);
      l.stop();
      loop.current = undefined;
    };
  }, [on, host, extras]);

  // The server this computer's Spaces run on, and the ones it reaches: what a Space's record says about where it runs.
  const serversKey = spaces.map((s) => `${s.folder?.environmentId ?? ""}${s.folder?.ssh ?? ""}`).join();
  useEffect(() => {
    if (!on) return;
    const learn = async () => {
      const before = JSON.stringify(here.current);
      if (!here.current.serverId) {
        const info = await callCore<{ serverId?: string; environmentId?: string; hostname?: string }>(host, "remote.info", {}, 8000).catch(() => undefined);
        here.current.serverId = info?.serverId ?? info?.environmentId;
        here.current.hostname = info?.hostname;
      }
      if (latest.current.spaces.some((s) => s.folder?.environmentId || s.folder?.ssh))
        here.current.environments = await callCore<NonNullable<Here["environments"]>>(host, "remote.environments", {}, 8000).catch(() => here.current.environments ?? []);
      if (JSON.stringify(here.current) !== before) void pushRef.current();
      await heal();
    };
    const heal = async () => {
      if (WINDOW_ROLE !== "primary" || !latest.current.spaces.some((s) => locationOf(s)?.kind === "device")) return;
      const { devices = [] } = await callCore<{ devices?: { deviceId: string; serverId?: string }[] }>(host, "cloud.sync.directory", {}, 8000).catch(() => ({ devices: [] }));
      let changed = false;
      for (const s of latest.current.spaces) {
        const folder = healServer(s, devices, here.current.me);
        if (!folder) continue;
        changed = true;
        await callCore(host, "spaces.update", { id: s.id, patch: { folder } }, 8000).catch(() => undefined);
      }
      if (changed) await reloadSpaces();
    };
    void learn();
    const timer = setInterval(() => void learn(), 30_000);
    return () => clearInterval(timer);
  }, [host, on, serversKey]);

  useEffect(() => {
    if (!on) return;
    extras.start();
    extras.refresh(latest.current.spaces, true);
    const timer = setInterval(() => extras.refresh(latest.current.spaces), 5000);
    const icons = onImageIcons(() => void pushRef.current());
    return () => {
      clearInterval(timer);
      icons();
      extras.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, extras]);

  // A change in what we have is sent about a second later.
  useEffect(() => loop.current?.changed(), [on, tabs, spaces]);

  /**
   * Spaces from before this computer took in everything a record says: a copy without its server, a background or an
   * uploaded icon it never received.
   */
  const repaired = useRef(false);
  useEffect(() => {
    if (!on || repaired.current || !spaces.length || WINDOW_ROLE !== "primary") return;
    repaired.current = true;
    void (async () => {
      const { records } = await callCore<{ records: { id: string; data: Record<string, unknown> }[] }>(host, "cloud.sync.records", { collection: "spaces" }, 8000);
      let changed = false;
      for (const { id, data } of records) {
        const s = latest.current.spaces.find((x) => x.id === id);
        if (!s || s.sync?.enabled === false) continue;
        adoptImageIcon(data.icon, data.iconImage);
        const patch: SpacePatch = {};
        if (data.ownProfile === true && s.profileId !== s.id) patch.profileId = "__own__";
        if (!s.background && str(data.background)) patch.background = str(data.background);
        if (!owned(s) && !locationOf(s) && !s.folder?.path && !s.folder?.environmentId && !s.folder?.ssh && !recordHasNoFolder(data, id)) {
          const folder = recordBinding(data, id);
          if (folder) patch.folder = folder;
        }
        if (Object.keys(patch).length) {
          changed = true;
          await callCore(host, "spaces.update", { id, patch }, 8000).catch(() => undefined);
        }
      }
      if (changed) await reloadSpaces();
    })().catch(() => (repaired.current = false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, spaces]);

  // What happened to Spaces shared across the account (the Core registers the ones owned here): a copy its owner stopped
  // or removed, access to take back for a Space deleted here (CloudSync.swift `syncShares`).
  useEffect(() => {
    if (!on || WINDOW_ROLE !== "primary") return;
    let running = false;
    const follow = async () => {
      if (running) return;
      running = true;
      try {
        const todo = await callCore<{ detach?: string[]; remove?: string[]; revoke?: string[] }>(host, "cloud.shares.status", {}, 6000);
        let changed = false;
        const done = (spaceId: string) => callCore(host, "cloud.shares.done", { spaceId }, 30_000);
        for (const spaceId of todo.revoke ?? []) {
          await callCore(host, "remote.revokeGrant", { spaceId }, 60_000).catch(() => undefined);
          await done(spaceId);
        }
        for (const spaceId of [...(todo.detach ?? []), ...(todo.remove ?? [])]) {
          const space = latest.current.spaces.find((s) => s.id === spaceId);
          const gone = (todo.remove ?? []).includes(spaceId);
          // The Core stops sending it first: removing a copy must not delete anything elsewhere.
          await done(spaceId);
          if (!space) continue;
          changed = true;
          // The last Space is never taken away: it stays, its sync off.
          if (gone && latest.current.spaces.length > 1) await callCore(host, "spaces.delete", { id: spaceId }, 8000).catch(() => undefined);
          else if (space.sync?.enabled !== false)
            await callCore(host, "spaces.update", { id: spaceId, patch: { sync: { ...space.sync, enabled: false, detachedAt: Date.now() } } }, 8000).catch(() => undefined);
        }
        if (changed) await reloadSpaces();
      } catch {
        /* the Core is not up, or signed out: asked again */
      } finally {
        running = false;
      }
    };
    const timer = setInterval(() => void follow(), 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, on]);
}
