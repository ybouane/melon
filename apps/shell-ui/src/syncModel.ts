/**
 * The shared (Windows/Linux) shell's side of sync, without React or the bridge: its tabs and Spaces as the records the Core
 * syncs (docs/CLOUD-CORE.md), and what another device's records change here. macOS: Cloud/CloudSync.swift.
 */
import { containerItems, isToolName, leaves, recordSpace, sortedInGroups, toSaved, type Folder, type PaneNode, type SavedPane, type Tab, type TabsAction, type TabsState } from "@melon/shell-model";
import { syncIconData } from "./spaceIcons.js";
import { applyIncoming, hostedBy, isLocalFolder, legacyFields, locationOf, ownerOf, readLocation, recordBinding, recordHasNoFolder } from "./spaceLocation.js";
import type { Space, SpacePatch } from "./spaces.js";
import { toolFor, type ToolKind } from "./tools.js";
import { t as tr } from "@melon/i18n";

export interface Change {
  collection: string;
  id: string;
  data: Record<string, unknown> | null;
  previous?: Record<string, unknown>;
  hlc: string;
  /** The device that wrote it. */
  deviceId?: string;
}
export interface Pending {
  changes: Change[];
  /** The agreed positions of Spaces, folders and tabs, by id. */
  orders?: Record<string, number>;
  splitGroups?: { members: string[]; tree?: SavedPane }[];
}

/** What this computer is to the account: its device, the server its own Spaces run on, and the servers it knows. */
export interface Here {
  me?: string;
  serverId?: string;
  hostname?: string;
  /** The Space this computer made on its first run. */
  firstSpace?: string;
  environments?: readonly { environmentId: string; serverId?: string; sshHost?: string; name?: string }[];
}

const isTool = (t: Tab) => !!toolFor(t.url);
/** A split's record id: its smallest pane id, which stays while the split does (the Core keeps another device's id). */
const splitIdOf = (node: PaneNode) => [...leaves(node)].sort()[0]!;
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const owned = (s: Space) => s.sync?.origin !== "remote";

/** A Space with no folder runs on each device itself: no owner, no server, and its tool tabs stay on their device. */
export function hasNoFolder(s: Space): boolean {
  const location = locationOf(s);
  if (location) return location.kind === "none";
  return owned(s) && !s.folder?.path && !s.folder?.ssh && !s.folder?.environmentId;
}

/** A first-run Space as it was made: nothing set on it and nothing in it but the New Tab page. */
export function isUntouched(tabs: TabsState, s: Space): boolean {
  return (
    s.name === "Melon" &&
    (s.icon ?? "") === "🍉" &&
    !s.folder?.path &&
    !s.folder?.environmentId &&
    !s.folder?.ssh &&
    !s.accent &&
    !s.background &&
    !tabs.folders.some((f) => f.space === s.id) &&
    tabs.tabs.every((t) => t.space !== s.id || (/^melon:\/\/start\/?$/.test(t.url) && !t.name && !t.pinned && !t.favorite))
  );
}

/** A Space's record, as CloudSync.swift `snapshot` writes it. What is left out is carried by the Core. */
export function spaceRecord(s: Space, order: number, here: Here): Record<string, unknown> {
  const d: Record<string, unknown> = {
    name: s.name,
    icon: s.icon || undefined,
    accent: s.accent || undefined,
    accent2: s.accent2 || undefined,
    background: s.background || undefined,
    iconImage: syncIconData(s.icon),
    // "Own profile" (own cookies, logins and extensions). The Core writes it only when it was chosen (records.ts).
    ownProfile: s.profileId === s.id,
    order,
  };
  const location = locationOf(s);
  const folder = s.folder;
  const mine = owned(s);
  if (location) {
    const filled =
      location.kind === "device" && !!here.me && ownerOf(location) === here.me
        ? { ...location, serverId: here.serverId ?? location.serverId, serverName: location.serverName ?? here.hostname, serverSpaceId: location.serverSpaceId ?? s.id }
        : location;
    Object.assign(d, legacyFields(filled), { location: filled });
  } else if (hasNoFolder(s)) {
    d.environment = { kind: "none" };
  } else if (mine) {
    d.environment = { kind: folder?.ssh ? "ssh" : folder?.path ? "local" : "none" };
    d.ownerDeviceId = s.sync?.ownerDeviceId ?? here.me;
    d.folderPath = folder?.path || undefined;
    d.ssh = folder?.ssh || undefined;
    if (folder?.environmentId || folder?.ssh) {
      const env = here.environments?.find((e) => (folder.environmentId ? e.environmentId === folder.environmentId : e.sshHost === folder.ssh));
      const id = env?.serverId ?? env?.environmentId ?? folder.environmentId;
      if (id?.startsWith("ms2_")) Object.assign(d, { environmentId: id, serverSpaceId: folder.remoteSpaceId, serverName: env?.name });
    } else if (here.serverId?.startsWith("ms2_")) {
      Object.assign(d, { environmentId: here.serverId, serverSpaceId: s.id, serverName: here.hostname });
    }
  }
  // "Available on all my devices": a copy follows what the record says unless it was set here.
  const account = s.sync?.accountAccess ?? (mine ? !!(folder?.environmentId || folder?.ssh) : undefined);
  if (account !== undefined) d.access = { account };
  return d;
}

/** A tool tab's own place in its address (the note, the folder, the line…), synced as `params`. */
// `command` never travels: a terminal runs it as it opens, so a record would run commands on the devices that take it in.
const SHELL_PARAMS = ["sid", "run", "path", "spaceId", "tool", "theme", "peek", "command"];
/** A record's address without a command for a terminal to run (a tool's address can arrive as an ordinary tab's). */
export function withoutCommand(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.protocol !== "melon:" || !u.searchParams.has("command")) return url;
  u.searchParams.delete("command");
  return u.toString();
}
function toolFields(url: string): Record<string, unknown> {
  const q = new URL(url.replace(/^melon:/, "http:")).searchParams;
  const params: Record<string, string> = {};
  for (const [k, v] of q) if (!SHELL_PARAMS.includes(k) && k.length <= 32 && v && v.length <= 1000) params[k] = v;
  return {
    sid: q.get("sid") || undefined,
    runId: q.get("run") || undefined,
    path: q.get("path") || undefined,
    params: Object.keys(params).length ? params : undefined,
  };
}
/** Which session and place a tool tab (or its record) shows, to compare the two. */
const toolPlace = (d: Record<string, unknown>) =>
  JSON.stringify([str(d.sid), str(d.runId), str(d.path), Object.entries((d.params ?? {}) as Record<string, unknown>).filter(([k, v]) => typeof v === "string" && v && !SHELL_PARAMS.includes(k)).sort(([a], [b]) => (a < b ? -1 : 1))]);
/** The address of a tool tab another device made, on the same session. */
function toolAddress(kind: ToolKind, d: Record<string, unknown>): string {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries((d.params ?? {}) as Record<string, unknown>)) if (typeof v === "string" && v && !SHELL_PARAMS.includes(k)) params[k] = v;
  for (const [field, name] of [["sid", "sid"], ["runId", "run"], ["path", "path"]] as const) {
    const v = str(d[field]);
    if (v) params[name] = v;
  }
  const q = new URLSearchParams(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1))).toString();
  return `melon://${kind}/${q ? `?${q}` : ""}`;
}

/** Every row's place in the sidebar, top to bottom, Space by Space (the Core turns places into synced positions). */
function places(tabs: TabsState): Map<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  const put = (id: string) => void (out.has(id) || out.set(id, ++n));
  for (const space of new Set([...tabs.tabs.map(recordSpace), ...tabs.folders.map((f) => f.space)])) {
    tabs.tabs.filter((t) => recordSpace(t) === space && t.favorite && !t.mirrorOf).forEach((t) => put(t.id));
    const walk = (parent: string | undefined, depth: number) => {
      for (const id of containerItems(tabs, space, parent)) {
        if (out.has(id)) continue;
        put(id);
        if (depth < 24 && tabs.folders.some((f) => f.id === id)) walk(id, depth + 1);
      }
    };
    walk(undefined, 0);
    tabs.folders.filter((f) => f.space === space).forEach((f) => put(f.id));
    tabs.tabs.filter((t) => t.space === space && !t.mirrorOf && !t.everywhere).forEach((t) => put(t.id));
  }
  return out;
}

/** The browser's state as the records the Core syncs (docs/CLOUD-CORE.md). */
export function snapshotOf(tabs: TabsState, spaces: readonly Space[], here: Here = {}) {
  const rec = <T,>(list: readonly T[], id: (x: T) => string, data: (x: T, i: number) => object) =>
    Object.fromEntries(list.map((x, i) => [id(x), data(x, i)]));
  const splitOf = new Map<string, string>();
  for (const sp of tabs.splits) for (const id of leaves(sp)) splitOf.set(id, splitIdOf(sp));
  const spaceOfTab = new Map(tabs.tabs.map((t) => [t.id, t.space]));
  const known = new Map(spaces.map((s) => [s.id, s]));
  const at = places(tabs);
  const tools = tabs.tabs.filter((t) => {
    const kind = toolFor(t.url)?.kind;
    const space = known.get(t.space);
    // A Space that hasn't arrived yet doesn't count as folderless: leaving its tool tabs out would delete them everywhere.
    return kind && kind !== "screenshot" && kind !== "videostudio" && !(space && hasNoFolder(space));
  });
  const placed = (t: Tab) => ({
    spaceId: recordSpace(t),
    order: at.get(t.id),
    folderId: t.folder,
    listPinned: !!t.pinned && !t.favorite && !t.folder ? true : undefined,
    customTitle: t.name || undefined,
    splitId: splitOf.get(t.id),
  });
  return {
    ready: spaces.length > 0,
    // Spaces switched off for sync (their `sync.enabled` false, as the Mac stores it): the Core never pushes or takes in
    // their records.
    excludedSpaces: spaces.filter((s) => s.sync?.enabled === false).map((s) => s.id),
    untouchedSpaces: spaces.filter((s) => s.id === here.firstSpace && isUntouched(tabs, s)).map((s) => s.id),
    // `pinned` is the Favorites flag, as on web tabs.
    tooltabs: rec(tools, (t) => t.id, (t) => ({ ...placed(t), pinned: !!t.favorite, kind: toolFor(t.url)!.kind, title: t.title, ...toolFields(t.url) })),
    splits: rec(tabs.splits, splitIdOf, (sp) => {
      const saved = toSaved(sp);
      return { spaceId: spaceOfTab.get(leaves(sp)[0]!) ?? "", tree: saved, axisVertical: !!saved.vertical, fractions: saved.fractions };
    }),
    spaces: rec(spaces, (s) => s.id, (s, order) => spaceRecord(s, order + 1, here)),
    folders: rec(tabs.folders, (f) => f.id, (f) => ({ spaceId: f.space, name: f.name, order: at.get(f.id), collapsed: !!f.collapsed, parentId: f.parent })),
    // A favorite of every Space syncs once; its pages for other profiles don't.
    tabs: rec(tabs.tabs.filter((t) => !isTool(t) && !t.mirrorOf), (t) => t.id, (t) => ({
      ...placed(t),
      url: t.url,
      title: t.title,
      pinned: !!t.favorite,
      pinnedURL: t.pinned || t.favorite ? t.home : undefined,
      everywhere: t.everywhere || undefined,
    })),
  };
}

/**
 * What a record says about "Own profile", for this computer: `profileId` to set, or nothing. A named profile chosen here
 * is never replaced by the record turning "Own profile" off.
 */
export function ownProfilePatch(here: Space | undefined, id: string, d: Record<string, unknown>, previous: Record<string, unknown> | undefined, defaultProfile: string | undefined): SpacePatch {
  const own = d.ownProfile;
  // Unchanged there: whatever this computer did since is the newer choice.
  if (typeof own !== "boolean" || (here && previous && previous.ownProfile === own)) return {};
  if (own) return !here || here.profileId !== id ? { profileId: "__own__" } : {};
  return here && here.profileId === id && defaultProfile ? { profileId: defaultProfile } : {};
}

/** The patch another device's Space record makes here (a new Space, or one this computer has). */
export function spacePatch(here: Space | undefined, id: string, d: Record<string, unknown>, previous: Record<string, unknown> | undefined, me: string | undefined, defaultProfile?: string, writer?: string): SpacePatch {
  const patch: SpacePatch & { location?: unknown } = { name: str(d.name) ?? here?.name ?? tr("Space"), ...ownProfilePatch(here, id, d, previous, defaultProfile) };
  for (const k of ["icon", "accent", "accent2", "background"] as const) {
    const v = str(d[k]);
    if (v) patch[k] = v;
    // Removed on the other device (it had one before): gone here too.
    else if (previous?.[k] !== undefined && here?.[k]) patch[k] = null as never;
  }
  Object.assign(patch, applyIncoming(here, id, d, me));
  const access = (d.access as { account?: unknown } | undefined)?.account;
  const location = readLocation(patch.location ?? d.location) ?? locationOf(here);
  const noFolder = location ? location.kind === "none" : recordHasNoFolder(d, id);
  const owner = noFolder ? undefined : location ? ownerOf(location) : str(d.ownerDeviceId);
  const mine = noFolder || (!!owner && owner === me) || (!!here && owned(here) && !owner);
  // "Available on all my devices" is switched on only by the computer whose folder it shares; off is taken from anywhere.
  const folderAfter = patch.folder !== undefined ? patch.folder : here?.folder;
  const sharesFolderHere =
    isLocalFolder(folderAfter) || (location ? location.kind === "none" || hostedBy(location, me) : mine && !folderAfter?.ssh && !folderAfter?.environmentId);
  // An "off" under this computer's own id comes from a second copy of this install, not from the person: ignored.
  const ownOff = access === false && sharesFolderHere && here?.sync?.accountAccess === true && !!me && writer === me;
  const shared = typeof access === "boolean" && !ownOff && !(access && sharesFolderHere) ? { accountAccess: access } : {};
  if (!here) {
    patch.sync = { enabled: true, ownerDeviceId: owner, enabledAt: Date.now(), origin: mine ? "local" : "remote", ...shared };
  } else if (here.sync?.enabled !== false) {
    const sync = here.sync ?? { enabled: true };
    const next = {
      ...sync,
      ...shared,
      ...(location ? { ownerDeviceId: owner, origin: mine ? ("local" as const) : ("remote" as const) } : {}),
    };
    if (JSON.stringify(next) !== JSON.stringify(sync)) patch.sync = next;
  }
  // Without a chosen location, a copy of another device's Space is bound to its server from the record.
  if (!location && patch.folder === undefined && !noFolder) {
    const bound = here?.folder?.environmentId || here?.folder?.ssh;
    // A computer's own folder is never taken from a record: one of this computer's Spaces arrives without a folder.
    if (!here ? !mine : !owned(here) && !bound) {
      const folder = recordBinding(d, id);
      if (folder) patch.folder = folder;
    }
  }
  return patch;
}

/** `ids` with those that have a synced position re-sorted among their own slots (CloudSync.swift `ranked`). */
export function rankedByOrder(ids: readonly string[], orders: Record<string, number>): string[] {
  return sortedInGroups(ids, () => "", (id) => orders[id], (id) => String(ids.indexOf(id)).padStart(6, "0"));
}

/** A synced address a tab may open: the web, a blank or the start page. Anything else (file:, chrome:, javascript:, …) isn't. */
export const webAddress = (url: string | undefined): string | undefined =>
  url && /^(https?:\/\/|about:blank$|melon:\/\/start(\/|\?|$))/i.test(url) ? withoutCommand(url) : undefined;

/** What other devices changed in tabs, tool tabs, folders and splits, as the tab model takes it. */
export function remoteAction({ changes, orders = {}, splitGroups = [] }: Pending, tabs: TabsState, spaces: readonly Space[]): TabsAction {
  const up = (c: string) => changes.filter((x) => x.collection === c && x.data);
  const gone = (c: string) => changes.filter((x) => x.collection === c && !x.data).map((x) => x.id);
  const current = new Map(tabs.tabs.map((t) => [t.id, t]));
  const folders: Folder[] = up("folders").map((c) => ({ id: c.id, space: str(c.data!.spaceId) ?? "", name: str(c.data!.name) ?? tr("Folder"), collapsed: c.data!.collapsed ? true : undefined, parent: str(c.data!.parentId) }));
  const remoteTabs: Tab[] = up("tabs").map((c) => {
    const d = c.data!;
    const folder = str(d.folderId);
    const favorite = !!d.pinned;
    const pinned = !favorite && (!!d.listPinned || !!folder);
    const mine = current.get(c.id);
    // What the other device didn't change stays as it is here: a tab only moved or renamed there may have gone on since.
    const same = (k: string) => !!mine && !!c.previous && c.previous[k] === d[k];
    // Only a web address is taken from another device; a tab is kept either way (dropping it would read as closing it).
    const url = same("url") ? (mine!.syncedUrl ?? mine!.url) : (webAddress(str(d.url)) ?? mine?.url ?? "about:blank");
    return {
      id: c.id,
      space: str(d.spaceId) ?? "",
      url,
      title: same("url") && same("title") ? (mine!.syncedTitle ?? mine!.title) : (str(d.title) ?? ""),
      favorite: favorite || undefined,
      // Turned off only when the other device says it did (it was on before).
      everywhere: d.everywhere === true ? true : c.previous?.everywhere === true ? false : undefined,
      filed: d.everywhere === true ? str(d.spaceId) : undefined,
      pinned: pinned || undefined,
      // A record without a pinned address (an older build) keeps this computer's.
      home: favorite || pinned ? (webAddress(str(d.pinnedURL)) ?? mine?.home ?? url) : undefined,
      folder,
      name: str(d.customTitle),
      // A pinned tab or Favorite from elsewhere arrives asleep.
      asleep: favorite || pinned ? true : undefined,
    };
  });
  const spaceById = new Map(spaces.map((s) => [s.id as string, s]));
  const toolTabs: Tab[] = up("tooltabs").flatMap((c) => {
    const d = c.data!;
    const kind = str(d.kind) as ToolKind | undefined;
    const space = str(d.spaceId);
    if (!kind || !space || !toolFor(`melon://${kind}/`)) return [];
    const mine = current.get(c.id);
    const s = spaceById.get(space);
    // A Space with no folder keeps its tool tabs on each device.
    if (!mine && s && hasNoFolder(s)) return [];
    const folder = str(d.folderId);
    // A record from an older build says nothing about Favorites: this computer's stays.
    const favorite = typeof d.pinned === "boolean" ? d.pinned : !!mine?.favorite;
    const pinned = !favorite && (!!d.listPinned || !!folder);
    // One this computer has keeps its own address unless the other device took it elsewhere (another session or place).
    const was = c.previous ? toolPlace(c.previous) : undefined;
    const kept = mine && (was === toolPlace(d) || toolPlace(toolFields(mine.url)) === toolPlace(d));
    const url = kept ? (mine.syncedUrl ?? mine.url) : toolAddress(kind, d);
    // The record's name, unless it is only the tool's own and this computer knows a better one.
    const named = str(d.title);
    const title = named && !isToolName(url, named) ? named : (mine?.syncedTitle || mine?.title || named || "");
    return [{ id: c.id, space, url, title, name: str(d.customTitle), favorite: favorite || undefined, pinned: pinned || undefined, home: favorite || pinned ? (mine?.home ?? url) : undefined, folder, asleep: mine ? mine.asleep : favorite || pinned ? true : undefined }];
  });
  return {
    type: "remote",
    tabs: [...remoteTabs, ...toolTabs].filter((t) => t.space),
    folders: folders.filter((f) => f.space),
    goneTabs: [...gone("tabs"), ...gone("tooltabs")],
    goneFolders: gone("folders"),
    orders,
    splitGroups,
    unsplit: [...up("tabs"), ...up("tooltabs")].filter((c) => !str(c.data!.splitId)).map((c) => c.id),
  };
}
