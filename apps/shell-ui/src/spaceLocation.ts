/**
 * Where a synced Space runs, as its record's `location` says (Cloud/SpaceLocation.swift; docs/REMOTE-PROTOCOL.md §7.1): a
 * folder on one of the account's devices, a server over SSH, or no folder. Changing it is an explicit act on any device,
 * and the newest explicit change wins (`v`, then `setAt`, then `setBy`). A device that didn't change it never rewrites it:
 * the Core carries the record's location through this shell's snapshots, and a Space keeps the newest one it has seen.
 */
import type { Host } from "@melon/bridge";
import { callCore } from "./core.js";
import type { Space, SpacePatch } from "./spaces.js";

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

/** The folder the Space gets on device `me` (SpaceLocation.folder): null = no folder; undefined = nothing to bind it to yet. */
export function folderFor(l: SpaceLocation, me: string | undefined, spaceId: string, accountAccess: boolean): FolderBinding | null | undefined {
  const path = l.folderPath ?? "~";
  const mine = !!me && ownerOf(l) === me;
  switch (l.kind) {
    case "none":
      return null;
    case "device":
      if (mine) return l.folderPath ? { path: l.folderPath } : undefined;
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
  const patch: SpacePatch & { location?: SpaceLocation } = { location: next };
  const want = folderFor(next, me, spaceId, accountAccessOn(s));
  if (want !== undefined && !folderMatches(s?.folder, want)) patch.folder = want;
  return patch;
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
