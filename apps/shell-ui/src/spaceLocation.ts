/**
 * Where a synced Space runs, as its record's `location` says (Cloud/SpaceLocation.swift; docs/REMOTE-PROTOCOL.md §7.1): a
 * folder on one of the account's devices, a server over SSH, or no folder. Changing it is an explicit act on any device,
 * and the newest explicit change wins (`v`, then `setAt`, then `setBy`). A device that didn't change it never rewrites it:
 * the Core carries the record's location through this shell's snapshots, and a Space keeps the newest one it has seen.
 *
 * One thing no record does: name a folder on this computer. Only this computer chooses which of its folders a Space runs in
 * and shares, so a record that says otherwise (another device, an older or forged client) is answered with what is true here.
 */
import type { Host } from "@melon/bridge";
import { callCore } from "./core.js";
import { onLinux } from "./os.js";
import type { Space, SpacePatch } from "./spaces.js";
import { t } from "@melon/i18n";

type FolderBinding = NonNullable<Space["folder"]>;

export interface SpaceLocation {
  kind: "device" | "ssh" | "none";
  serverId?: string;
  serverSpaceId?: string;
  serverName?: string;
  deviceId?: string;
  folderPath?: string;
  ssh?: string;
  v: number;
  setBy: string;
  setAt: number;
}

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** A record's (or a Space's) `location`; undefined when it has none, or one this build can't read. */
export function readLocation(l: unknown): SpaceLocation | undefined {
  if (!l || typeof l !== "object") return undefined;
  const o = l as Record<string, unknown>;
  const kind = o.kind;
  const v = typeof o.v === "number" ? Math.trunc(o.v) : 0;
  const setBy = text(o.setBy);
  if ((kind !== "device" && kind !== "ssh" && kind !== "none") || v < 1 || !setBy) return undefined;
  const setAt = typeof o.setAt === "number" ? o.setAt : 0;
  if (kind === "none") return { kind, v, setBy, setAt };
  const serverId = text(o.serverId);
  return {
    kind,
    serverId: serverId?.startsWith("ms2_") ? serverId : undefined,
    serverSpaceId: text(o.serverSpaceId),
    serverName: text(o.serverName),
    deviceId: text(o.deviceId),
    folderPath: text(o.folderPath),
    ssh: text(o.ssh),
    v,
    setBy,
    setAt,
  };
}

/** The device that owns the Space: the one whose server hosts it, or (SSH) the one that set it. None without a folder. */
export const ownerOf = (l: SpaceLocation) => (l.kind === "device" ? (l.deviceId ?? l.setBy) : l.kind === "ssh" ? l.setBy : undefined);

const sameChange = (a: SpaceLocation, b: SpaceLocation) => a.v === b.v && a.setAt === b.setAt && a.setBy === b.setBy;
const wins = (a: SpaceLocation, b: SpaceLocation) => (a.v !== b.v ? a.v > b.v : a.setAt !== b.setAt ? a.setAt > b.setAt : a.setBy > b.setBy);

/** The newer of two; the same change seen twice keeps the server id and name either has learned since. */
export function newest(a: SpaceLocation | undefined, b: SpaceLocation | undefined): SpaceLocation | undefined {
  if (!a) return b;
  if (!b) return a;
  if (sameChange(a, b)) {
    if (a.kind === "none") return a;
    return { ...a, serverId: a.serverId ?? b.serverId, serverSpaceId: a.serverSpaceId ?? b.serverSpaceId, serverName: a.serverName ?? b.serverName };
  }
  return wins(a, b) ? a : b;
}

/** The older fields of the record, from the location, so older builds and the phone read the same place. */
export function legacyFields(l: SpaceLocation): Record<string, unknown> {
  const d: Record<string, unknown> = { environment: { kind: l.kind === "device" ? "local" : l.kind } };
  const owner = ownerOf(l);
  if (l.kind === "none" || !owner) return d;
  d.ownerDeviceId = owner;
  if (l.folderPath) d.folderPath = l.folderPath;
  if (l.ssh && l.kind === "ssh") d.ssh = l.ssh;
  if (l.serverId) d.environmentId = l.serverId;
  if (l.serverSpaceId) d.serverSpaceId = l.serverSpaceId;
  if (l.serverName) d.serverName = l.serverName;
  return d;
}

/** A folder on this computer's own disk: not a server's and not over SSH. */
export const isLocalFolder = (f: Space["folder"] | null | undefined): boolean => !!f?.path && !f.ssh && !f.environmentId;

/** Whether `l` says this computer hosts the Space from a folder of its own. */
export const hostedBy = (l: SpaceLocation, me: string | undefined): boolean => l.kind === "device" && !!me && ownerOf(l) === me;

/**
 * The folder the Space gets on device `me` (SpaceLocation.folder): null = no folder; undefined = nothing to bind it to yet.
 * A folder on `me` itself is never one of the answers.
 */
export function folderFor(l: SpaceLocation, me: string | undefined, spaceId: string, accountAccess: boolean): FolderBinding | null | undefined {
  const path = l.folderPath ?? "~";
  const mine = !!me && ownerOf(l) === me;
  switch (l.kind) {
    case "none":
      return null;
    case "device":
      if (mine) return undefined;
      return l.serverId ? { path, environmentId: l.serverId, remoteSpaceId: l.serverSpaceId ?? spaceId } : undefined;
    case "ssh":
      if (!mine && accountAccess && l.serverId) return { path, environmentId: l.serverId, remoteSpaceId: l.serverSpaceId ?? spaceId };
      if (!l.ssh) return undefined;
      return { path, ssh: l.ssh, ...(l.serverSpaceId && !mine ? { remoteSpaceId: l.serverSpaceId } : {}) };
  }
}

/** Whether a Space's folder already is what `want` asks for (the Core may add an environment id to an SSH folder). */
export function folderMatches(f: FolderBinding | null | undefined, want: FolderBinding | null): boolean {
  const path = f?.path || undefined;
  if (!want) return !path && !f?.ssh && !f?.environmentId;
  if (want.environmentId) return f?.environmentId === want.environmentId && !f?.ssh && (f?.remoteSpaceId ?? "") === (want.remoteSpaceId ?? "");
  if (want.ssh) return f?.ssh === want.ssh && path === want.path;
  return path === want.path && !f?.ssh && !f?.environmentId;
}

/** The location a Space keeps here (the newest it has seen or set). */
export const locationOf = (s: Space | undefined) => readLocation(s?.location);

/** Whether account access is on for a Space: its own choice, else on for a Space on a remote server. */
const accountAccessOn = (s: Space | undefined) => s?.sync?.accountAccess ?? !!(s?.folder?.environmentId || s?.folder?.ssh);

/**
 * What a remote record's location changes on this device (SpaceLocation.plan, the folder part): the newest location to
 * keep, and the folder binding when it isn't already what that location says. Empty when nothing changes.
 */
export function applyIncoming(s: Space | undefined, spaceId: string, record: Record<string, unknown>, me: string | undefined): SpacePatch {
  const known = locationOf(s);
  const next = newest(known, readLocation(record.location));
  if (!next || (known && JSON.stringify(next) === JSON.stringify(known))) return {};
  // It puts the Space in a folder of this computer's that it isn't in: refused, and where it really runs is said again.
  if (s && me && next.folderPath && hostedBy(next, me) && !(isLocalFolder(s.folder) && s.folder!.path === next.folderPath))
    return { location: stays(s, known, next, me) } as SpacePatch;
  const patch: SpacePatch & { location?: SpaceLocation } = { location: next };
  const want = folderFor(next, me, spaceId, accountAccessOn(s));
  if (want !== undefined && !folderMatches(s?.folder, want)) patch.folder = want;
  return patch;
}

/** Where a Space really runs, as a change newer than the refused one, so that every device goes back to it. */
function stays(s: Space, known: SpaceLocation | undefined, refused: SpaceLocation, me: string): SpaceLocation {
  const base = { v: refused.v + 1, setBy: me, setAt: Date.now() };
  const own = known && hostedBy(known, me) ? known : undefined;
  if (isLocalFolder(s.folder))
    return { kind: "device", deviceId: me, serverId: own?.serverId, serverName: own?.serverName, serverSpaceId: s.id, folderPath: s.folder!.path, ...base };
  // An SSH server stays named after whoever chose it.
  if (known && !own) return { ...known, ...base, ...(known.kind === "ssh" ? { setBy: known.setBy } : {}) };
  return { kind: "none", ...base };
}

/**
 * The location an edit on this device sets (CloudSync.setLocation): a folder on this PC, a server over SSH, or none. The
 * account's device id names who changed it; undefined while signed out (nothing is published then).
 */
export async function locationForEdit(
  host: Host,
  s: Space | undefined,
  spaceId: string,
  folder: FolderBinding | null | undefined,
  /** The account's device the folder was chosen on (its Melon Server's id, its name): the Space moves there. */
  device?: { id: string; name?: string; serverId: string },
): Promise<SpaceLocation | undefined> {
  const status = await callCore<{ signedIn?: boolean; deviceId?: string | null }>(host, "cloud.status", {}, 4000).catch(() => undefined);
  const me = status?.signedIn ? status.deviceId ?? undefined : undefined;
  if (!me || s?.sync?.enabled === false) return undefined;
  const prev = locationOf(s);
  const base = { v: (prev?.v ?? 0) + 1, setBy: me, setAt: Date.now() };
  if (!folder || (!folder.path && !folder.ssh && !folder.environmentId)) return { kind: "none", ...base };
  if (folder.ssh) {
    const same = prev?.kind === "ssh" && prev.ssh === folder.ssh;
    return {
      kind: "ssh",
      ssh: folder.ssh,
      folderPath: folder.path || "~",
      ...(same ? { serverId: prev.serverId, serverSpaceId: prev.serverSpaceId, serverName: prev.serverName } : {}),
      ...base,
    };
  }
  if (device && folder.environmentId === device.serverId)
    return { kind: "device", deviceId: device.id, serverId: device.serverId, folderPath: folder.path || "~", serverSpaceId: spaceId, ...(device.name ? { serverName: device.name } : {}), ...base };
  // A Melon Server reached through account access is where the Space already is: its location doesn't change.
  if (folder.environmentId) return undefined;
  const info = await callCore<{ serverId?: string; environmentId?: string; hostname?: string }>(host, "remote.info", {}, 4000).catch(() => undefined);
  const serverId = info?.serverId ?? info?.environmentId;
  return {
    kind: "device",
    deviceId: me,
    folderPath: folder.path,
    serverSpaceId: spaceId,
    ...(serverId?.startsWith("ms2_") ? { serverId } : {}),
    ...(info?.hostname ? { serverName: info.hostname } : {}),
    ...base,
  };
}

/**
 * What to ask before an edit moves a Space off the device that hosts it, which ends what runs there
 * (SpaceLocation.swift `LocationMoveWarning`). Undefined when nothing is disconnected: it isn't hosted on a device now, or
 * the choice keeps the same host.
 */
export function locationMoveWarning(
  current: SpaceLocation | undefined,
  folder: FolderBinding | null | undefined,
  device: { id: string; name?: string; serverId: string } | undefined,
  me: string | undefined,
): { title: string; message: string; button: string } | undefined {
  if (!me || current?.kind !== "device" || !current.deviceId || folder === undefined) return undefined;
  const host = current.deviceId;
  const here = onLinux ? "this computer" : "this PC";
  let next: string | undefined;
  let destination: string;
  if (!folder || (!folder.path && !folder.ssh && !folder.environmentId)) destination = t("no project folder");
  else if (folder.ssh) destination = t("the remote server {ssh}", { ssh: folder.ssh });
  else if (device && folder.environmentId === device.serverId) {
    next = device.id;
    destination = t("a folder on {value}", { value: device.name ?? "the other device" });
  } else if (folder.environmentId) return undefined;
  else {
    next = me;
    destination = t("a folder on {here}", { here });
  }
  if (next === host) return undefined;
  const hostName = host === me ? here : (current.serverName ?? t("the other device"));
  const what = host === me ? t("{value}{value2} stops hosting it", { value: here[0]!.toUpperCase(), value2: here.slice(1) }) : t("Every device disconnects from {hostName}", { hostName });
  return {
    title: t("Move this Space off {hostName}?", { hostName }),
    message: t("It will run in {destination} instead. {what}: terminals and agents open there end, and the Space's files on {hostName} stay where they are but aren't part of this Space any more. All your devices follow the change.", { destination, what, hostName }),
    button: t("Move Space"),
  };
}

/** Whether this computer ran the Space from a folder of its own and `l` takes it elsewhere: it stops serving it. */
export const relinquishes = (s: Space | undefined, l: SpaceLocation, me: string | undefined): boolean =>
  !!s && s.sync?.origin !== "remote" && !s.folder?.environmentId && !s.folder?.ssh && !!s.folder?.path && !(l.kind === "device" && !!me && ownerOf(l) === me);

/**
 * A copy of a Space hosted on another computer follows that computer's server of today, as its entry in the account's
 * device directory says: a replaced server identity gets there before the Space's record does (CloudSync
 * `reconcileLocations`). Undefined when the folder is already right.
 */
export function healServer(s: Space, devices: readonly { deviceId: string; serverId?: string }[], me: string | undefined): FolderBinding | undefined {
  const l = locationOf(s);
  if (s.sync?.enabled === false || l?.kind !== "device" || !l.deviceId || l.deviceId === me) return undefined;
  const serverId = devices.find((d) => d.deviceId === l.deviceId)?.serverId;
  if (!serverId || serverId === l.serverId) return undefined;
  const want = folderFor({ ...l, serverId }, me, s.id, accountAccessOn(s));
  return want && !folderMatches(s.folder, want) ? want : undefined;
}

type Rec = Record<string, unknown>;

/** Whether a record describes a Space with no folder, from before explicit locations (SpaceLocation.recordHasNoFolder). */
export function recordHasNoFolder(d: Rec, spaceId: string): boolean {
  const location = readLocation(d.location);
  if (location) return location.kind === "none";
  const kind = (d.environment as { kind?: unknown } | undefined)?.kind;
  const serverSpace = text(d.serverSpaceId);
  return (kind === undefined || kind === "none") && !text(d.ssh) && !text(d.folderPath) && (!serverSpace || serverSpace === spaceId);
}

/**
 * The folder a copy gets from a record without a location: on its server by id when the Space is available on all the
 * account's devices or runs on a computer, else over the same SSH host (CloudSync.accountBinding / sshFolder). A copy of a
 * computer's Space that isn't shared stays bound to it: the Core says so instead of connecting. Undefined: nothing to bind.
 */
export function recordBinding(d: Rec, spaceId: string): FolderBinding | undefined {
  const account = (d.access as { account?: unknown } | undefined)?.account === true;
  const env = text(d.environmentId);
  const path = text(d.folderPath) ?? "~";
  const onComputer = (d.environment as { kind?: unknown } | undefined)?.kind === "local";
  if ((account || onComputer) && env?.startsWith("ms2_")) return { path, environmentId: env, remoteSpaceId: text(d.serverSpaceId) ?? spaceId };
  const ssh = text(d.ssh);
  if ((d.environment as { kind?: unknown } | undefined)?.kind === "ssh" && ssh) return { path, ssh, ...(text(d.serverSpaceId) ? { remoteSpaceId: text(d.serverSpaceId) } : {}) };
  return undefined;
}
