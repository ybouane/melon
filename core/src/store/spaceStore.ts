/**
 * Space + Profile persistence — the Tier-1 external store. Everything lives
 * under ~/Library/Application Support/Melon/, keyed by id; repos are referenced by path
 * and never touched. Layout is kept in its own layout.json next to space.json.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  asProfileId,
  asSpaceId,
  type FolderBinding,
  type Profile,
  type SavedLayout,
  type Space,
  type SpaceId,
} from "@melon/types";
import { RpcError } from "@melon/rpc-protocol";
import type { Config } from "../config.js";
import { logUnlessMissing, logWarn } from "../log.js";

const isSpaceId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_][\w.-]{0,127}$/.test(id);

export class SpaceStore {
  constructor(private config: Config) {}

  async init(): Promise<void> {
    await mkdir(this.config.spacesDir, { recursive: true });
    await mkdir(this.config.profilesDir, { recursive: true });
    // Ensure a default profile exists (a shareable named profile users can join).
    const profiles = await this.listProfiles();
    if (profiles.length === 0) await this.createProfile("Default");
    await this.migrateProfiles();
  }

  /// One-time migration: pin each space's `profileId` to its OWN id. The web partition is now keyed by
  /// profileId; existing data lives under `melon-<spaceId>`, so profileId := spaceId keeps every space's
  /// cookies/extensions intact AND isolated by default. Sharing is opt-in (set profileId to a named
  /// profile's id afterwards) and survives because the marker stops this from running again.
  private async migrateProfiles(): Promise<void> {
    const marker = join(this.config.profilesDir, ".profilemap-v1");
    try {
      await readFile(marker, "utf8");
      return; // already migrated
    } catch {
      /* not migrated yet */
    }
    for (const space of await this.listSpaces()) {
      if (space.profileId !== (space.id as string)) {
        await this.updateSpace(space.id, { profileId: asProfileId(space.id) });
      }
    }
    await writeFile(marker, "1");
  }

  /** The Space's folder. An id is one plain name: `../x`, or nothing, would name a folder that isn't a Space's. */
  private spaceDir(id: string): string {
    if (!isSpaceId(id)) throw new RpcError("invalid_params", "invalid Space id");
    return join(this.config.spacesDir, id);
  }

  async listSpaces(): Promise<Space[]> {
    let ids: string[];
    try {
      ids = await readdir(this.config.spacesDir);
    } catch (e) {
      logUnlessMissing("spaces", "cannot list spaces dir", e);
      return [];
    }
    const spaces: Space[] = [];
    for (const id of ids) {
      if (!isSpaceId(id)) continue;
      const space = await this.getSpace(asSpaceId(id));
      if (space) spaces.push(space);
    }
    // Explicit drag-reorder rank first (order), then creation time for any space without one.
    return spaces.sort((a, b) => {
      const ao = a.order ?? Number.MAX_SAFE_INTEGER;
      const bo = b.order ?? Number.MAX_SAFE_INTEGER;
      return ao !== bo ? ao - bo : a.createdAt - b.createdAt;
    });
  }

  /** Persist a new Space order (drag-reorder): `order` = position in the list. Returns the Spaces whose place changed. */
  async reorderSpaces(orderedIds: string[]): Promise<Space[]> {
    const moved = await Promise.all(
      orderedIds.map(async (id, i) => {
        // In the Space's own line of updates: a rename made at the same moment isn't written over with the old name.
        return this.inTurn(asSpaceId(id), async () => {
          const space = await this.getSpace(asSpaceId(id));
          if (!space || space.order === i) return null;
          space.order = i;
          await this.writeSpace(space);
          return space;
        });
      }),
    );
    return moved.filter((s) => s !== null);
  }

  async getSpace(id: SpaceId): Promise<Space | null> {
    try {
      const raw = await readFile(join(this.spaceDir(id), "space.json"), "utf8");
      const space = JSON.parse(raw) as Space;
      // Normalize a path-less folder (older spaces persisted `folder: {}`) to no folder, so clients never
      // see a malformed binding.
      if (space.folder && !space.folder.path && !space.folder.ssh) delete space.folder;
      const layout = await this.readLayout(id);
      if (layout) space.layout = layout;
      return space;
    } catch (e) {
      logUnlessMissing("spaces", `space ${id} unreadable`, e);
      return null;
    }
  }

  async createSpace(input: {
    id?: string;
    name: string;
    folder?: { path?: string; remote?: string; ssh?: string; environmentId?: string; remoteSpaceId?: string };
    profileId?: string;
    icon?: string;
    accent?: string;
    accent2?: string;
    background?: string;
    sync?: Space["sync"];
  }): Promise<Space> {
    const wanted = input.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id) ? input.id : undefined;
    const id = wanted && !(await this.getSpace(asSpaceId(wanted))) ? wanted : randomUUID();
    // Never persist an empty folder binding (`{}`) — a folder must have a path; otherwise drop it so it
    // reads back as "no folder" (a malformed `folder: {}` is what was blanking the native space bar).
    const folder = input.folder?.path ? (input.folder as FolderBinding) : undefined;
    // By DEFAULT a space joins the shared "Default" profile (shared cookies/logins/extensions). Pass an
    // explicit profileId to use a named profile, or the sentinel "__own__" for an ISOLATED own profile.
    let profileId = input.profileId;
    if (!profileId) profileId = (await this.listProfiles())[0]?.id ?? (await this.createProfile("Default")).id;
    else if (profileId === "__own__") profileId = id;
    const now = Date.now();
    const space: Space = {
      id: asSpaceId(id),
      name: input.name,
      icon: input.icon,
      accent: input.accent,
      accent2: input.accent2,
      background: input.background,
      ...(input.sync && typeof input.sync === "object" ? { sync: input.sync } : {}),
      folder,
      profileId: asProfileId(profileId),
      pinned: [],
      noteFolders: [],
      createdAt: now,
      updatedAt: now,
    };
    await mkdir(this.spaceDir(id), { recursive: true });
    await this.writeSpace(space);
    return space;
  }

  /** Per-Space update chains: each update reads the Space after the previous one wrote it. */
  private updates = new Map<string, Promise<unknown>>();

  /**
   * Patch a Space. Updates of one Space run one after another: two at once (a location's folder and its "Available on
   * all my devices" switch, sent together) used to both read the Space before either wrote it, and the second write put
   * back the old Space without the first one's change (a Space lost its folder that way).
   */
  updateSpace(id: SpaceId, patch: Partial<Space>): Promise<Space> {
    return this.inTurn(id, () => this.applyUpdate(id, patch));
  }

  private inTurn<T>(id: SpaceId, change: () => Promise<T>): Promise<T> {
    const prev = this.updates.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(change);
    this.updates.set(id, run);
    void run.finally(() => {
      if (this.updates.get(id) === run) this.updates.delete(id);
    }).catch(() => undefined);
    return run;
  }

  private async applyUpdate(id: SpaceId, patch: Partial<Space>): Promise<Space> {
    const space = await this.getSpace(id);
    if (!space) throw new Error(`space not found: ${id}`);
    // "__own__" → this space's own (isolated) profile.
    if ((patch as { profileId?: string }).profileId === "__own__")
      (patch as { profileId?: string }).profileId = id as string;
    const next: Space = { ...space, ...patch, id: space.id, updatedAt: Date.now() };
    // `sync: null` clears the Space's sync state (back to the default: it syncs); any other field is kept as is.
    if ((patch as { sync?: unknown }).sync === null) delete next.sync;
    const { layout, ...rest } = next;
    void layout; // layout persisted separately
    await this.writeSpace(rest as Space);
    return next;
  }

  async deleteSpace(id: SpaceId): Promise<void> {
    await rm(this.spaceDir(id), { recursive: true, force: true });
  }

  async saveLayout(id: SpaceId, name: string, tree: unknown): Promise<void> {
    const existing = (await this.readLayout(id)) ?? { active: name, arrangements: [] };
    const idx = existing.arrangements.findIndex((a) => a.name === name);
    if (idx >= 0) existing.arrangements[idx] = { name, tree };
    else existing.arrangements.push({ name, tree });
    existing.active = name;
    await writeFile(join(this.spaceDir(id), "layout.json"), JSON.stringify(existing, null, 2));
  }

  private async readLayout(id: SpaceId): Promise<SavedLayout | null> {
    try {
      return JSON.parse(await readFile(join(this.spaceDir(id), "layout.json"), "utf8")) as SavedLayout;
    } catch (e) {
      logUnlessMissing("spaces", `layout for ${id} unreadable`, e);
      return null;
    }
  }

  /** Per-Space write chains, so saves of one Space land in the order they were made. */
  private writes = new Map<string, Promise<void>>();

  private writeSpace(space: Space): Promise<void> {
    const { layout, ...rest } = space;
    void layout;
    const body = JSON.stringify(rest, null, 2);
    // Write-then-rename: a concurrent reader never sees a half-written space.json. The temp name is unique, so two
    // saves of the same Space in the same millisecond (a terminal and Files opening together) can't collide.
    const file = join(this.spaceDir(space.id), "space.json");
    const write = async () => {
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, body);
      await rename(tmp, file);
    };
    const prev = this.writes.get(space.id) ?? Promise.resolve();
    const next = prev.then(write, write);
    this.writes.set(space.id, next);
    void next.finally(() => { if (this.writes.get(space.id) === next) this.writes.delete(space.id); }).catch(() => {});
    return next;
  }

  // ── profiles ────────────────────────────────────────────────────────────────
  private profilesIndex(): string {
    return join(this.config.profilesDir, "profiles.json");
  }

  /** The profiles in `file`: null when there is no such file, "damaged" when it's there and isn't that. */
  private async readProfiles(file: string): Promise<Profile[] | null | "damaged"> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e; // not ours to read just now: neither empty nor damaged
    }
    try {
      const all = JSON.parse(raw) as Profile[];
      if (Array.isArray(all) && all.every((p) => p && typeof p.id === "string")) return all;
    } catch {
      /* not JSON */
    }
    return "damaged";
  }

  /** The named profiles, from the copy of the last list when the file is damaged. */
  async listProfiles(): Promise<Profile[]> {
    const main = await this.readProfiles(this.profilesIndex());
    if (main !== "damaged" && main !== null) return main;
    const copy = await this.readProfiles(`${this.profilesIndex()}.bak`);
    if (main === "damaged") logWarn("spaces", `profiles.json is damaged${Array.isArray(copy) ? ": using its copy" : ""}`, "");
    return Array.isArray(copy) ? copy : [];
  }

  /** Changes to the list, one after another: two at once each wrote the list without the other's change. */
  private profileChanges: Promise<unknown> = Promise.resolve();
  private changeProfiles<T>(change: (all: Profile[]) => Promise<{ list: Profile[] | null; result: T }>): Promise<T> {
    const run = this.profileChanges.then(async () => {
      const file = this.profilesIndex();
      const was = await this.readProfiles(file);
      const { list, result } = await change(await this.listProfiles());
      if (!list) return result;
      // What's in a damaged file may still be worth something: kept beside the new one.
      if (was === "damaged") await rename(file, `${file}.damaged-${Date.now()}`);
      const body = JSON.stringify(list, null, 2);
      for (const to of [file, `${file}.bak`]) {
        const tmp = `${to}.${randomUUID()}.tmp`;
        await writeFile(tmp, body);
        await rename(tmp, to);
      }
      return result;
    });
    this.profileChanges = run.catch(() => undefined);
    return run;
  }

  /** Remove a named profile from the list (its web data stays on disk). Refused while a Space still uses it. */
  async deleteProfile(id: string): Promise<boolean> {
    if ((await this.listSpaces()).some((s) => (s.profileId as string) === id)) return false;
    return this.changeProfiles(async (all) => {
      const rest = all.filter((p) => (p.id as string) !== id);
      const found = rest.length !== all.length;
      return { list: found ? rest : null, result: found };
    });
  }

  async createProfile(name: string): Promise<Profile> {
    const id = randomUUID();
    const profile: Profile = {
      id: asProfileId(id),
      name,
      partitionDir: join(this.config.profilesDir, id),
      createdAt: Date.now(),
    };
    await mkdir(profile.partitionDir, { recursive: true });
    return this.changeProfiles(async (all) => ({ list: [...all, profile], result: profile }));
  }
}
