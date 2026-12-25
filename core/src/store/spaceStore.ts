/**
 * Space + Profile persistence — the Tier-1 external store. Everything lives
 * under ~/Library/Application Support/Melon/, keyed by id; repos are referenced by path
 * and never touched. Layout is kept in its own layout.json next to space.json.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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
import type { Config } from "../config.js";
import { logUnlessMissing } from "../log.js";
import { readJsonFile, writeFileAtomic } from "./atomicFile.js";

/** An id names one folder inside the store: never a path (`../x`), the store itself (``, `.`) or its parent. Windows
 *  drops trailing dots and spaces from a name, so those are out too. */
const isSpaceId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 128 && !/[/\\\0]/.test(id) && !/[. ]$/.test(id);

export class SpaceStore {
  constructor(private config: Config) {}

  async init(): Promise<void> {
    await this.keepPrivate();
    await mkdir(this.config.spacesDir, { recursive: true });
    await mkdir(this.config.profilesDir, { recursive: true });
    // Ensure a default profile exists (a shareable named profile users can join).
    const profiles = await this.listProfiles();
    if (profiles.length === 0) await this.createProfile("Default");
    await this.migrateProfiles();
  }

  /** Melon's data (Spaces, notes, terminal history, agents' files) is one person's: on Linux a new folder is usually
   *  readable by every user of the computer. */
  private async keepPrivate(): Promise<void> {
    await mkdir(this.config.home, { recursive: true, mode: 0o700 });
    if (process.platform === "win32" || ((await stat(this.config.home)).mode & 0o077) === 0) return;
    // Someone else's folder, or a disk without permissions, is left as it is.
    await chmod(this.config.home, 0o700).catch((e) => logUnlessMissing("spaces", "couldn't make the data folder private", e));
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

  private spaceDir(id: string): string {
    if (!isSpaceId(id)) throw new Error(`space not found: ${String(id)}`);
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
      orderedIds.map((id, i) =>
        this.inTurn(id, async () => {
          const space = await this.getSpace(asSpaceId(id));
          if (!space || space.order === i) return null;
          space.order = i;
          await this.writeSpace(space);
          return space;
        }),
      ),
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
    // (A space.json that can't be read still holds that id: it isn't written over.)
    const id = wanted && !existsSync(join(this.spaceDir(wanted), "space.json")) ? wanted : randomUUID();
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

  private inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prev = this.updates.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(work);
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

  saveLayout(id: SpaceId, name: string, tree: unknown): Promise<void> {
    return this.inTurn(id, async () => {
      const existing = (await this.readLayout(id)) ?? { active: name, arrangements: [] };
      const idx = existing.arrangements.findIndex((a) => a.name === name);
      if (idx >= 0) existing.arrangements[idx] = { name, tree };
      else existing.arrangements.push({ name, tree });
      existing.active = name;
      await writeFileAtomic(join(this.spaceDir(id), "layout.json"), JSON.stringify(existing, null, 2));
    });
  }

  private readLayout(id: SpaceId): Promise<SavedLayout | null> {
    return readJsonFile<SavedLayout>(join(this.spaceDir(id), "layout.json"), "spaces");
  }

  /** Per-Space write chains, so saves of one Space land in the order they were made. */
  private writes = new Map<string, Promise<void>>();

  private writeSpace(space: Space): Promise<void> {
    const { layout, ...rest } = space;
    void layout;
    const body = JSON.stringify(rest, null, 2);
    // A concurrent reader never sees a half-written space.json (atomicFile.ts).
    const file = join(this.spaceDir(space.id), "space.json");
    const write = () => writeFileAtomic(file, body);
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

  async listProfiles(): Promise<Profile[]> {
    return (await readJsonFile<Profile[]>(this.profilesIndex(), "spaces")) ?? [];
  }

  /** Changes to profiles.json run one after another. */
  private profileWrites: Promise<unknown> = Promise.resolve();

  private inProfileTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.profileWrites.then(work, work);
    this.profileWrites = run.catch(() => undefined);
    return run;
  }

  /** Remove a named profile from the list (its web data stays on disk). Refused while a Space still uses it. */
  deleteProfile(id: string): Promise<boolean> {
    return this.inProfileTurn(async () => {
      if ((await this.listSpaces()).some((s) => (s.profileId as string) === id)) return false;
      const all = await this.listProfiles();
      const rest = all.filter((p) => (p.id as string) !== id);
      if (rest.length === all.length) return false;
      await writeFileAtomic(this.profilesIndex(), JSON.stringify(rest, null, 2));
      return true;
    });
  }

  createProfile(name: string): Promise<Profile> {
    return this.inProfileTurn(async () => {
      const id = randomUUID();
      const profile: Profile = {
        id: asProfileId(id),
        name,
        partitionDir: join(this.config.profilesDir, id),
        createdAt: Date.now(),
      };
      await mkdir(profile.partitionDir, { recursive: true });
      const all = await this.listProfiles();
      all.push(profile);
      await writeFileAtomic(this.profilesIndex(), JSON.stringify(all, null, 2));
      return profile;
    });
  }
}
