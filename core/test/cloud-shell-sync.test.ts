/**
 * The Windows/Linux shell's real sync code (apps/shell-ui syncLoop + syncModel, packages/shell-model) on two or three "devices"
 * against a LOCAL melon-cloud: what one does on screen arrives in the same order and place on the others, a device that
 * joins never rearranges the account, records written the Mac's way are never written back differently, and everything
 * settles (no two devices rewriting each other). Skipped without the sibling melon-cloud checkout.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { containerItems, emptyTabs, leaves, reduce, syncedMoves, toSaved, type TabsAction, type TabsState } from "../../packages/shell-model/src/index.js";
import { SyncLoop, type SyncLoopIO } from "../../apps/shell-ui/src/syncLoop.js";
import { remoteAction, snapshotOf, webAddress } from "../../apps/shell-ui/src/syncModel.js";
import type { Space } from "../../apps/shell-ui/src/spaces.js";
import type { RecordData, RemoteChange, SyncHost, SyncSnapshot } from "../src/cloud/host.js";
import { normalize, type Seen } from "../src/cloud/records.js";
import type { DeviceIdentity } from "../src/remote/device.js";
import { CloudService } from "../src/cloud/service.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { startLocalCloud, type LocalCloud } from "./support/local-cloud.js";

delete process.env.MELON_SOCK;
delete process.env.MELON_SECRET_KEY;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let cloud: LocalCloud | null = null;
const homes: string[] = [];
const services: CloudService[] = [];
const email = `order-${Date.now()}@example.com`;

before(async () => {
  cloud = await startLocalCloud();
});
after(async () => {
  for (const s of services) s.dispose();
  await cloud?.close();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

/** The waiting device's request is approved on one that holds the key. */
async function admit(holder: CloudService, waiting: CloudService): Promise<void> {
  for (let i = 0; i < 200 && !holder.vault.requests.length; i++) {
    holder.vault.recheck();
    await holder.sync.syncNow();
    await sleep(25);
  }
  await holder.vault.approve(holder.vault.requests[0]!.deviceId);
  for (let i = 0; i < 200 && waiting.vault.phase !== "ready"; i++) {
    waiting.vault.recheck();
    await waiting.sync.syncNow();
    await sleep(25);
  }
}

/**
 * A device whose shell is the Windows/Linux one: the shell's real loop, tab model and records against a real Core sync
 * engine. What the React store and the Core's Space store do is stood in for here, the same way they do it.
 */
class Shell implements SyncHost {
  tabs: TabsState = emptyTabs("");
  spaces: Space[] = [];
  svc!: CloudService;
  /** Every change taken in, to see that a settled account stays quiet. */
  taken = 0;
  /** The tabs whose page exists (the store's `created`). */
  readonly pages = new Set<string>();
  /** Announcements are not heard: another device's changes wait. */
  deaf = false;
  /** The Space made on first run. */
  first?: string;
  /** store.ts `saved`: which run of the window, and which save. */
  private run = { window: "", from: 0, rev: 0 };
  /** Core calls that fail once each. */
  failing = new Set<string>();
  private loop: SyncLoop;
  private readonly home = mkdtempSync(join(tmpdir(), "melon-shell-sync-"));
  private readonly identity: DeviceIdentity;

  constructor(readonly name: string) {
    homes.push(this.home);
    this.identity = loadOrCreateDevice(this.home, name);
    this.run = { window: `${name}-1`, from: 0, rev: 0 };
    this.startCore();
    this.loop = this.makeLoop();
  }

  private startCore(): void {
    this.svc = new CloudService({
      home: this.home,
      host: this,
      identity: () => this.identity,
      client: { config: () => ({ baseUrl: cloud!.base, build: { version: cloud!.version, key: cloud!.buildKey }, appName: "Melon" }), timeoutMs: 5000 },
      profile: () => ({ name: this.name, platform: "test" }),
      sync: { debounceMs: 20, pollMs: 60_000, retryMs: 50 },
    });
    services.push(this.svc);
  }

  private makeLoop(): SyncLoop {
    const io: SyncLoopIO = {
      call: async <T,>(method: string, params: object = {}) => (await this.core(method, structuredClone(params) as Record<string, never>)) as T,
      tabs: () => this.tabs,
      spaces: () => this.spaces,
      me: () => this.svc.account.session?.deviceId,
      firstSpace: () => this.first,
      snapshot: () => structuredClone({ ...snapshotOf(this.tabs, this.spaces, { me: this.svc.account.session?.deviceId, firstSpace: this.first }), saved: this.run }),
      dispatch: (action) => this.act(action.type === "remote" ? { ...action, loaded: [...this.pages], at: Date.now() } : action),
      reloadSpaces: async () => undefined,
    };
    return new SyncLoop(io, { push: 20, render: 0 });
  }

  /** The Core's handlers the loop calls. */
  private async core(method: string, p: Record<string, never>): Promise<unknown> {
    if (this.failing.delete(method)) throw new Error(`${method} failed`);
    const params = p as unknown as Record<string, unknown>;
    const stored = (id: string, patch: object) => ({ ...patch, ...((patch as Space).profileId === "__own__" ? { profileId: id } : {}) });
    switch (method) {
      case "cloud.sync.pending": {
        if (this.deaf) return { changes: [] };
        const changes: RemoteChange[] = this.svc.sync.pendingChanges();
        this.taken += changes.length;
        return structuredClone({ changes, ...this.svc.sync.context(changes) });
      }
      case "cloud.sync.ack":
        return this.svc.sync.ack(params.changes as RemoteChange[]);
      case "cloud.snapshot":
        return this.svc.sync.setSnapshot(params as unknown as SyncSnapshot);
      case "spaces.list":
        return structuredClone(this.spaces);
      case "spaces.create": {
        const id = params.id as string;
        assert.ok(!this.spaces.some((s) => s.id === id), "a Space is never created twice");
        this.spaces.push({ profileId: "default", ...stored(id, params) } as unknown as Space);
        return;
      }
      case "spaces.update": {
        const id = params.id as string;
        Object.assign(this.spaces.find((s) => s.id === id)!, stored(id, params.patch as object));
        return;
      }
      case "spaces.delete":
        this.spaces = this.spaces.filter((s) => s.id !== params.id);
        for (const t of this.tabs.tabs) if (t.space === params.id) this.act({ type: "close", id: t.id, force: true });
        return;
      case "spaces.reorder":
        this.spaces = (params.order as string[]).map((id) => this.spaces.find((s) => s.id === id)!);
        return;
      case "cloud.sync.records":
        return { records: this.svc.sync.records(params.collection as string) };
      case "profiles.list":
        return [{ id: "default", name: "Default" }];
      default:
        return;
    }
  }

  get me(): string {
    return this.svc.account.session!.deviceId;
  }

  applyRemote(): void {
    setImmediate(() => void this.loop.take());
  }

  take(): Promise<void> {
    return this.loop.take();
  }

  push(): void {
    void this.loop.push();
  }
  act(...actions: TabsAction[]): void {
    this.run.rev++;
    for (const a of actions) {
      this.tabs = reduce(this.tabs, a);
      if (a.type === "move") this.pages.delete(a.id);
    }
    // The store's effects: pages another device moved, and pages of tabs that are gone.
    for (;;) {
      const { release, go } = syncedMoves(this.tabs);
      if (!release.length && !go.length) break;
      for (const id of release) this.tabs = reduce(this.tabs, { type: "release", id });
      for (const { id, url } of go) this.tabs = reduce(this.tabs, { type: "update", id, url });
    }
    for (const id of this.pages) if (!this.tabs.tabs.some((t) => t.id === id && !t.asleep)) this.pages.delete(id);
  }
  addSpace(id: string, name: string, extra: Partial<Space> = {}): void {
    this.spaces.push({ id, name, profileId: "default", ...extra } as Space);
  }
  open(id: string, space: string, url = `https://${id}.test/`): void {
    this.act({ type: "open", id, url, space }, { type: "update", id, title: id.toUpperCase() });
  }
  /** The tab's page was loaded (it was shown once). */
  load(...ids: string[]): void {
    for (const id of ids) this.pages.add(id);
  }
  go(id: string, url: string, title?: string): void {
    this.act({ type: "update", id, url, title });
  }
  tab(id: string) {
    return this.tabs.tabs.find((t) => t.id === id);
  }
  space(id: string) {
    return this.spaces.find((s) => s.id === id)!;
  }
  moveSpace(id: string, to: number): void {
    const s = this.space(id);
    this.spaces = this.spaces.filter((x) => x !== s);
    this.spaces.splice(to, 0, s);
  }

  /** The app quits and starts again: the Core's memory is gone, the window comes back from what it saved. */
  restart(older?: { tabs: TabsState; rev: number }): void {
    this.loop.stop();
    this.svc.dispose();
    this.pages.clear();
    // Killed before its storage reached the disk: the window comes back from an older save.
    if (older) this.tabs = older.tabs;
    const rev = older?.rev ?? this.run.rev;
    this.run = { window: `${this.name}-${rev}-${Math.random()}`, from: rev, rev };
    this.startCore();
    this.loop = this.makeLoop();
  }

  async join(approver?: Shell, mail = email): Promise<void> {
    await this.svc.account.start(mail);
    await this.svc.account.verify(cloud!.codeFor(mail));
    await this.svc.sync.syncNow();
    if (!approver) {
      await this.svc.vault.createVault(true);
    } else {
      await admit(approver.svc, this.svc);
    }
    await settle(this);
  }

  /** What the window's storage holds now. */
  get stored(): { tabs: TabsState; rev: number } {
    return { tabs: this.tabs, rev: this.run.rev };
  }

  /** What the sidebar shows, as one string per Space. */
  view(): string[] {
    return this.spaces.map((s) => {
      const mine = this.tabs.tabs.filter((t) => t.space === s.id);
      const pinned: string[] = [];
      const walk = (parent: string | undefined) => {
        for (const id of containerItems(this.tabs, s.id, parent)) {
          const f = this.tabs.folders.find((x) => x.id === id);
          if (f) {
            pinned.push(`[${f.name}`);
            walk(f.id);
            pinned.push("]");
          } else pinned.push(id);
        }
      };
      walk(undefined);
      const splits = this.tabs.splits.filter((sp) => mine.some((t) => leaves(sp).includes(t.id))).map((sp) => leaves(sp).join("+"));
      return `${s.name}(${s.accent ?? ""}/${s.accent2 ?? ""}/${s.background ?? ""}) fav:${mine.filter((t) => t.favorite).map((t) => t.id)} pin:${pinned} today:${mine.filter((t) => !t.favorite && !t.pinned).map((t) => t.id)} split:${splits.sort()}`;
    });
  }
}

/** Snapshots and sync rounds on every device until nothing is left to send or take. */
async function settle(...devices: Shell[]): Promise<void> {
  for (let round = 0; round < 12; round++) {
    for (const d of devices) {
      d.push();
      await d.svc.sync.syncNow();
      await sleep(40);
      await d.take();
    }
    if (devices.every((d) => !d.svc.sync.getStatus().outbox && !d.svc.sync.getStatus().pending)) {
      if (round > 1) return;
    }
  }
  assert.fail(`never settled: ${devices.map((d) => `${d.name} ${JSON.stringify(d.svc.sync.getStatus())}`).join("; ")}`);
}

async function quiet(...devices: Shell[]): Promise<void> {
  const before = devices.map((d) => d.taken);
  for (let i = 0; i < 3; i++) await settle(...devices);
  assert.deepEqual(devices.map((d) => d.taken), before, "no device rewrites what another wrote");
}

test("Windows and Linux shells: order, folders, splits and looks follow in every direction", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const A = new Shell("win");
  A.addSpace("s1", "One", { accent: "112233", accent2: "445566", background: "glass dark noise=0.50 see=0.60" });
  A.addSpace("s2", "Two");
  A.addSpace("s3", "Three");
  for (const id of ["f1", "f2"]) A.open(id, "s1");
  for (const id of ["f1", "f2"]) A.act({ type: "favorite", id, favorite: true });
  for (const id of ["p1", "p2", "p3"]) {
    A.open(id, "s1");
    A.act({ type: "pin", id, pinned: true });
  }
  A.act({ type: "folder.new", id: "d1", name: "Docs", space: "s1" });
  A.act({ type: "pinned.place", ids: ["p3"], container: "d1" });
  // The folder sits between the two loose pinned tabs.
  A.act({ type: "pinned.place", ids: ["p2"] });
  for (const id of ["t1", "t2", "t3", "t4"]) A.open(id, "s1");
  A.act({ type: "split", id: "t4", target: "t3", edge: "right" });
  A.open("u1", "s2");
  await A.join();

  const B = new Shell("linux");
  await B.join(A);
  await settle(A, B);
  assert.deepEqual(B.view(), A.view(), "a new device shows the account as it is");
  assert.deepEqual(A.view()[0], "One(112233/445566/glass dark noise=0.50 see=0.60) fav:f1,f2 pin:p1,[Docs,p3,],p2 today:t1,t2,t3,t4 split:t3+t4");
  await quiet(A, B);

  // Spaces, both ways.
  B.moveSpace("s3", 0);
  await settle(B, A);
  assert.deepEqual(A.spaces.map((s) => s.name), ["Three", "One", "Two"]);
  A.moveSpace("s2", 1);
  await settle(A, B);
  assert.deepEqual(B.spaces.map((s) => s.name), ["Three", "Two", "One"]);

  // Tabs: Today, Favorites, the Pinned section and a folder.
  B.act({ type: "reorder", id: "t2", before: "t1", favorite: false, pinned: false });
  B.act({ type: "reorder", id: "f2", before: "f1", favorite: true });
  B.act({ type: "pinned.place", ids: ["p2"], before: "p1" });
  B.act({ type: "pinned.place", ids: ["t1"], container: "d1", before: "p3" });
  await settle(B, A);
  assert.deepEqual(A.view(), B.view());
  assert.match(A.view()[2]!, /fav:f2,f1 pin:p2,p1,\[Docs,t1,p3,\] today:t2,t3,t4/);
  A.act({ type: "pinned.place", ids: ["d1"], before: "p2" });
  A.act({ type: "folder.rename", id: "d1", name: "Papers" });
  A.act({ type: "unsplit", id: "t3" });
  await settle(A, B);
  assert.deepEqual(B.view(), A.view());
  assert.match(B.view()[2]!, /pin:\[Papers,t1,p3,\],p2,p1 today:t2,t3,t4 split:$/);
  await quiet(A, B);

  // Both change offline-style, then meet: a move on one, a rename and a new tab on the other.
  A.act({ type: "reorder", id: "t4", before: "t2", favorite: false, pinned: false });
  B.act({ type: "rename", id: "t3", name: "Mine" });
  B.open("t5", "s1");
  await settle(A, B);
  assert.deepEqual(B.view(), A.view());
  assert.match(A.view()[2]!, /today:t4,t2,t3,t5/);
  assert.equal(A.tabs.tabs.find((x) => x.id === "t3")!.name, "Mine");

  // A removed second colour is removed everywhere, and a closed tab and a deleted Space go.
  A.spaces.find((s) => s.id === "s1")!.accent2 = null;
  A.act({ type: "close", id: "t5", force: true });
  A.spaces = A.spaces.filter((s) => s.id !== "s3");
  await settle(A, B);
  assert.deepEqual(B.view(), A.view());
  assert.equal(B.spaces.find((s) => s.id === "s1")!.accent2 ?? null, null);
  assert.deepEqual(B.spaces.map((s) => s.id), ["s2", "s1"]);

  // A third device joining rearranges nothing.
  const before = A.view();
  const C = new Shell("late");
  await C.join(B);
  await settle(A, B, C);
  assert.deepEqual(C.view(), before);
  assert.deepEqual(A.view(), before);
  await quiet(A, B, C);
});

test("records written the Mac's way are shown as they are and never written back differently", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const home = mkdtempSync(join(tmpdir(), "melon-shell-sync-mac-"));
  homes.push(home);
  const identity = loadOrCreateDevice(home, "mac");
  // A device that writes records verbatim, as CloudSync.swift makes them.
  const model: Record<string, Record<string, RecordData>> = { spaces: {}, folders: {}, tabs: {}, tooltabs: {}, splits: {} };
  let incoming: RemoteChange[] = [];
  const mac: CloudService = new CloudService({
    home,
    identity: () => identity,
    host: {
      applyRemote: (changes) => {
        incoming.push(...changes);
        for (const c of changes) {
          if (c.data) model[c.collection]![c.id] = c.data;
          else delete model[c.collection]![c.id];
        }
        setImmediate(() => mac.sync.ack(changes));
      },
    },
    client: { config: () => ({ baseUrl: cloud!.base, build: { version: cloud!.version, key: cloud!.buildKey }, appName: "Melon" }), timeoutMs: 5000 },
    profile: () => ({ name: "mac", platform: "mac" }),
    sync: { debounceMs: 20, pollMs: 60_000, retryMs: 50 },
  });
  services.push(mac);
  const macMail = `mac-${Date.now()}@example.com`;
  const macSync = async () => {
    mac.sync.setSnapshot({ ready: true, ...structuredClone(model) } as SyncSnapshot);
    await mac.sync.syncNow();
    await sleep(40);
  };
  await mac.account.start(macMail);
  await mac.account.verify(cloud.codeFor(macMail));
  await mac.sync.syncNow();
  await mac.vault.createVault(true);
  const owner = mac.account.session!.deviceId;
  model.spaces = {
    a: { name: "Alpha", order: 2, accent: "AABBCC", ownerDeviceId: owner, environment: { kind: "local" }, folderPath: "/Users/x/p", environmentId: "ms2_abc", serverSpaceId: "a", serverName: "Studio", access: { account: true }, background: "flat light" },
    b: { name: "Beta", order: 0.5, environment: { kind: "none" }, access: { account: false } },
  };
  model.folders = { F: { spaceId: "a", name: "Work", order: 2, collapsed: false } };
  model.tabs = {
    x: { spaceId: "a", url: "https://x.test/now", title: "X", pinned: false, order: 3, listPinned: true, pinnedURL: "https://x.test/", pinnedTitle: "X home" },
    y: { spaceId: "a", url: "https://y.test/", title: "Y", pinned: false, order: 1.5, listPinned: true, pinnedURL: "https://y.test/", pinnedTitle: "Y" },
    z: { spaceId: "a", url: "https://z.test/", title: "Z", pinned: false, order: 7, splitId: "G" },
    w: { spaceId: "a", url: "https://w.test/", title: "W", pinned: false, order: 8, splitId: "G" },
    in: { spaceId: "a", url: "https://in.test/", title: "In", pinned: false, folderId: "F", order: 1 },
    fav: { spaceId: "a", url: "https://fav.test/", title: "Fav", pinned: true, order: 4 },
  };
  model.tooltabs = { T: { spaceId: "a", kind: "agents", title: "Agent", order: 9, runId: "run-1", params: { view: "diff" } } };
  model.splits = { G: { spaceId: "a", tree: { vertical: false, children: [{ tab: "w" }, { tab: "z" }], fractions: [0.3, 0.7] }, axisVertical: false, fractions: [0.3, 0.7] } };
  await macSync();
  await macSync();

  const pc = new Shell("pc");
  await pc.svc.account.start(macMail);
  await pc.svc.account.verify(cloud.codeFor(macMail));
  await pc.svc.sync.syncNow();
  await admit(mac, pc.svc);
  await settle(pc);
  incoming = [];
  await macSync();
  assert.deepEqual(incoming.map((c) => `${c.collection}/${c.id} ${JSON.stringify(c.data)}`), [], "the shell rewrote nothing it took in");
  assert.deepEqual(pc.spaces.map((s) => s.name), ["Beta", "Alpha"]);
  assert.match(pc.view()[1]!, /fav:fav pin:y,\[Work,in,\],x today:z,w,T split:w\+z/);
  const alpha = pc.spaces.find((s) => s.id === "a")!;
  assert.deepEqual(alpha.folder, { path: "/Users/x/p", environmentId: "ms2_abc", remoteSpaceId: "a" }, "bound to the Mac's server");
  assert.equal(alpha.background, "flat light");
  assert.equal(pc.tabs.tabs.find((x) => x.id === "T")!.url, "melon://agents/?run=run-1&view=diff");

  // The pc's own edits keep what it doesn't hold.
  incoming = [];
  pc.act({ type: "rename", id: "x", name: "Renamed" }, { type: "rename", id: "T", name: "My agent" }, { type: "update", id: "z", title: "Z (3)" });
  pc.spaces.find((s) => s.id === "a")!.name = "Alpha 2";
  await settle(pc);
  await macSync();
  assert.deepEqual(incoming.map((c) => `${c.collection}/${c.id}`).sort(), ["spaces/a", "tabs/x", "tooltabs/T"], "a title that changed on its own isn't sent");
  assert.deepEqual(model.spaces.a, { name: "Alpha 2", order: 2, accent: "AABBCC", ownerDeviceId: owner, environment: { kind: "local" }, folderPath: "/Users/x/p", environmentId: "ms2_abc", serverSpaceId: "a", serverName: "Studio", access: { account: true }, background: "flat light" });
  assert.equal(model.tabs.x!.url, "https://x.test/now");
  assert.equal(model.tabs.x!.pinnedTitle, "X home");
  assert.equal(model.tooltabs.T!.runId, "run-1");
  assert.deepEqual(model.tooltabs.T!.params, { view: "diff" });

  // Closing another device's tool tab here closes it everywhere.
  pc.act({ type: "close", id: "T", force: true });
  await settle(pc);
  await macSync();
  assert.equal(model.tooltabs.T, undefined);
});

test("a Space switched off is removed from the other devices only when asked to be", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const owner = new Shell("owner");
  await owner.svc.account.start(`stop-${Date.now()}@example.com`);
  const mail = owner.svc.account.pendingEmail!;
  await owner.svc.account.verify(cloud.codeFor(mail));
  await owner.svc.sync.syncNow();
  await owner.svc.vault.createVault(true);
  owner.addSpace("k", "Keep");
  owner.addSpace("r", "Remove");
  owner.open("kt", "k");
  owner.open("rt", "r");
  await settle(owner);
  const other = new Shell("other");
  await other.svc.account.start(mail);
  await other.svc.account.verify(cloud.codeFor(mail));
  await other.svc.sync.syncNow();
  await admit(owner.svc, other.svc);
  await settle(owner, other);
  assert.deepEqual(other.spaces.map((s) => s.name), ["Keep", "Remove"]);

  for (const [id, mode] of [["k", "keepCopies"], ["r", "removeEverywhere"]] as const) {
    await owner.svc.sync.stopSpace(id, mode);
    // A snapshot the shell took before saving the Space's switch must not bring the records back.
    owner.push();
    owner.spaces.find((s) => s.id === id)!.sync = { enabled: false };
  }
  await settle(owner, other);
  assert.deepEqual(other.spaces.map((s) => s.name), ["Keep"]);
  assert.deepEqual(other.tabs.tabs.map((x) => x.id), ["kt"]);
  assert.deepEqual(owner.tabs.tabs.map((x) => x.id), ["kt", "rt"], "the Space stays where it was switched off");
  await quiet(owner, other);

  // Back on: it is sent again.
  owner.svc.sync.resumeSpace("r");
  owner.spaces.find((s) => s.id === "r")!.sync = { enabled: true };
  await settle(owner, other);
  assert.deepEqual(other.spaces.map((s) => s.name).sort(), ["Keep", "Remove"]);
});

test("a Space with a folder is shared: another device asks to open it, and follows when its sync is switched off", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const owner = new Shell("owner");
  await owner.svc.account.start(`share-${Date.now()}@example.com`);
  const mail = owner.svc.account.pendingEmail!;
  await owner.svc.account.verify(cloud.codeFor(mail));
  await owner.svc.sync.syncNow();
  await owner.svc.vault.createVault(true);
  owner.addSpace("shared", "Shared", { folder: { path: "/tmp/project" } });
  owner.addSpace("plain", "Plain");
  owner.open("st", "shared");
  await settle(owner);
  const other = new Shell("other");
  await other.svc.account.start(mail);
  await other.svc.account.verify(cloud.codeFor(mail));
  await other.svc.sync.syncNow();
  await admit(owner.svc, other.svc);
  await settle(owner, other);
  const shares = async (s: Shell) => (await s.svc.client.json<{ shares: { spaceId: string; state: string }[]; grants: { state: string }[] }>("GET", "/v1/shares", { auth: true }));
  assert.deepEqual((await shares(owner)).shares.map((x) => `${x.spaceId}:${x.state}`), ["shared:active"], "the folderless Space isn't shared");

  await other.svc.client.json("POST", "/v1/shares/shared/access", { auth: true, body: {} });
  await owner.svc.sync.syncNow();
  const [grant] = owner.svc.shares.status().grants;
  assert.equal(grant?.spaceName, "Shared");
  assert.equal(grant?.deviceName, "other");
  assert.ok(grant?.edPub && grant.encPub);
  await owner.svc.shares.issue(grant!.grantId, "A".repeat(96));
  assert.deepEqual((await shares(other)).grants.map((g) => g.state), ["active"]);

  await owner.svc.sync.stopSpace("shared", "keepCopies");
  owner.spaces.find((s) => s.id === "shared")!.sync = { enabled: false };
  owner.push();
  await owner.svc.sync.syncNow();
  assert.equal((await shares(owner)).shares[0]!.state, "detached");
  await other.svc.sync.syncNow();
  assert.deepEqual(other.svc.shares.status().detach, ["shared"]);
  await other.svc.shares.done("shared");
  assert.deepEqual(other.svc.shares.status().detach, []);
  assert.ok(other.spaces.some((s) => s.id === "shared"), "the copy stays");
});

// ── one test per way two devices were found to drift apart ───────────────────

/** Two devices on an account of their own; `fill` is what the first has before it signs in. */
async function pair(label: string, fill: (a: Shell) => void): Promise<[Shell, Shell]> {
  const mail = `${label}-${Date.now()}@example.com`;
  const A = new Shell(`${label}-a`);
  fill(A);
  await A.join(undefined, mail);
  const B = new Shell(`${label}-b`);
  await B.join(A, mail);
  await settle(A, B);
  return [A, B];
}

/** What a device has been told, without sending anything of its own first. */
async function hear(device: Shell): Promise<void> {
  await device.svc.sync.syncNow();
  await sleep(40);
  await device.take();
}

const ids = (s: Shell, space = "s1") => s.tabs.tabs.filter((t) => t.space === space).map((t) => t.id);

test("a title that arrives after its page is followed, without a ticking one flooding the account", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("title", (a) => {
    a.addSpace("s1", "One");
    a.open("first", "s1");
  });
  // Opened before the page has named itself.
  A.act({ type: "open", id: "slow", url: "https://slow.test/page", space: "s1" }, { type: "update", id: "slow", title: "slow.test/page" });
  await settle(A, B);
  A.go("slow", "https://slow.test/page", "Slow Page Title");
  await settle(A, B);
  assert.equal(B.tab("slow")!.title, "Slow Page Title");

  // A navigation, then the new page's name.
  A.go("slow", "https://slow.test/next");
  await settle(A, B);
  A.go("slow", "https://slow.test/next", "Next");
  await settle(A, B);
  assert.deepEqual([B.tab("slow")!.url, B.tab("slow")!.title], ["https://slow.test/next", "Next"]);
  await quiet(A, B);

  // A page that renames itself every second (an unread count, a spinner) is written at most twice a minute once settled.
  const agreed = new Map<string, RecordData>();
  const seen = new Map<string, Seen>();
  let writes = 0;
  for (let second = 0; second < 600; second++) {
    const rows = { tabs: new Map([["x", { spaceId: "s1", url: "https://x.test/", title: `(${second}) Inbox`, order: 1 }]]) };
    const out = normalize(rows, (key) => agreed.get(key), seen, second * 1000).tabs!.get("x")!;
    if (out.title !== agreed.get("tabs/x")?.title) writes++;
    agreed.set("tabs/x", out);
  }
  assert.ok(writes <= 30, `${writes} title writes in ten minutes`);
  assert.ok(writes >= 19, "and it is still followed");
});

test("a navigation reaches the other device: at once when its page is hidden, on the next visit when it is being read", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("nav", (a) => {
    a.addSpace("s1", "One");
    for (const id of ["n", "m"]) a.open(id, "s1");
  });
  B.act({ type: "select", id: "n" });
  B.load("n", "m");
  A.go("n", "https://n.test/2", "Two");
  A.go("m", "https://m.test/2", "M two");
  await settle(A, B);
  // `m` is hidden on B: its row already names the new page, which loads when shown.
  assert.deepEqual([B.tab("m")!.title, B.tab("m")!.syncedUrl], ["M two", "https://m.test/2"]);
  // `n` is being read there: left alone, and not sent back.
  assert.deepEqual([B.tab("n")!.url, B.tab("n")!.title], ["https://n.test/", "N"]);
  assert.equal(A.tab("n")!.url, "https://n.test/2");
  await quiet(A, B);
  B.act({ type: "select", id: "m" });
  assert.equal(B.tab("m")!.url, "https://m.test/2");
  assert.deepEqual([B.tab("n")!.title, B.tab("n")!.syncedUrl], ["Two", "https://n.test/2"]);
  B.act({ type: "select", id: "n" });
  assert.equal(B.tab("n")!.url, "https://n.test/2");
  await quiet(A, B);

  // Navigated here while another device only moved the tab: the navigation is kept.
  B.go("n", "https://n.test/mine", "Mine");
  A.act({ type: "reorder", id: "n", before: "m", favorite: false }, { type: "rename", id: "n", name: "Named" });
  A.push();
  await A.svc.sync.syncNow();
  await hear(B);
  await settle(B, A);
  for (const d of [A, B]) assert.deepEqual([d.tab("n")!.url, d.tab("n")!.name], ["https://n.test/mine", "Named"], d.name);
  assert.deepEqual(ids(B), ids(A));
});

test("a change not yet taken in is not undone by what the window still shows", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("stale", (a) => {
    a.addSpace("s1", "One");
    for (const id of ["t1", "t2", "t3"]) a.open(id, "s1");
  });
  B.deaf = true;
  A.act({ type: "reorder", id: "t3", before: "t1", favorite: false }, { type: "rename", id: "t2", name: "Kept" });
  await settle(A);
  await B.svc.sync.syncNow();
  B.push();
  await B.svc.sync.syncNow();
  B.deaf = false;
  await settle(B, A);
  assert.deepEqual(ids(A), ["t3", "t1", "t2"]);
  assert.deepEqual(ids(B), ids(A));
  assert.equal(A.tab("t2")!.name, "Kept");
});

test("two devices never answer each other's moves without end", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("pingpong", (a) => {
    a.addSpace("s1", "One");
    a.addSpace("s2", "Two");
    a.open("x", "s1");
    a.open("y", "s1");
  });
  // Each window sends what it shows after the other's move reached its Core and before it was taken in.
  B.deaf = true;
  A.moveSpace("s2", 0);
  A.act({ type: "reorder", id: "y", before: "x", favorite: false });
  await settle(A);
  await B.svc.sync.syncNow();
  B.push();
  await B.svc.sync.syncNow();
  await settle(A);
  B.deaf = false;
  await settle(B, A);
  assert.deepEqual(A.spaces.map((s) => s.id), ["s2", "s1"], "the move stands");
  assert.deepEqual(B.spaces.map((s) => s.id), ["s2", "s1"]);
  assert.deepEqual([ids(A), ids(B)], [["y", "x"], ["y", "x"]]);
  await quiet(A, B);
});

test("an app killed before its storage was written brings nothing back and loses nothing", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("killed", (a) => {
    a.addSpace("s1", "One");
    for (const id of ["keep", "gone"]) a.open(id, "s1");
  });
  const onDisk = A.stored;
  A.act({ type: "close", id: "gone", force: true }, { type: "rename", id: "keep", name: "Kept" });
  A.open("born", "s1");
  A.act({ type: "folder.new", id: "d", name: "Later", space: "s1" });
  await settle(A, B);
  A.restart(onDisk);
  // It starts with changes of its own (a New Tab, say) before it first sends.
  A.act({ type: "open", id: "start", url: "melon://start", space: "s1" });
  await settle(A, B);
  for (const d of [A, B]) {
    assert.deepEqual([ids(d).filter((x) => x !== "start").sort(), d.tab("keep")!.name], [["born", "keep"], "Kept"], d.name);
    assert.deepEqual(d.tabs.folders.map((f) => f.name), ["Later"], d.name);
  }
  await quiet(A, B);
});

test("a Space that couldn't be saved is tried again, never read as deleted", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("fail", (a) => a.addSpace("s1", "One"));
  B.failing.add("spaces.create");
  A.addSpace("s9", "Nine");
  A.open("nine", "s9");
  await settle(A, B);
  assert.deepEqual(A.spaces.map((s) => s.id), ["s1", "s9"]);
  assert.deepEqual(B.spaces.map((s) => s.id), ["s1", "s9"]);
  assert.deepEqual(ids(B, "s9"), ["nine"]);
  B.failing.add("spaces.update");
  A.space("s9").name = "Nine again";
  await settle(A, B);
  assert.equal(B.space("s9").name, "Nine again");
  assert.equal(A.space("s9").name, "Nine again");
});

test("tool tabs follow where they were taken, and a restart doesn't take them back", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("tools", (a) => {
    a.addSpace("s1", "One", { folder: { path: "/tmp/project" } });
    a.act({ type: "open", id: "files", url: "melon://files/?path=%2Fa&sid=1", space: "s1" }, { type: "update", id: "files", title: "a" });
    a.open("web", "s1");
  });
  B.act({ type: "select", id: "web" });
  B.load("files");
  A.go("files", "melon://files/?path=%2Fb&sid=1", "b");
  await settle(A, B);
  assert.deepEqual([B.tab("files")!.syncedUrl, B.tab("files")!.title], ["melon://files/?path=%2Fb&sid=1", "b"]);
  // B quits holding the old place, and A goes on meanwhile.
  B.tabs = { ...B.tabs, tabs: B.tabs.tabs.map((x) => (x.id === "files" ? { ...x, url: "melon://files/?path=%2Fa&sid=1", title: "a", syncedUrl: undefined } : x.id === "web" ? { ...x, url: "https://web.test/old", title: "Old" } : x)) };
  B.restart();
  B.push();
  await settle(B, A);
  assert.equal(A.tab("files")!.url, "melon://files/?path=%2Fb&sid=1", "an older copy doesn't win after a restart");
  assert.equal(A.tab("files")!.title, "b");
  assert.equal(A.tab("web")!.url, "https://web.test/");
  A.go("files", "melon://files/?path=%2Fc&sid=1", "c");
  await settle(A, B);
  assert.equal(B.tab("files")!.url, "melon://files/?path=%2Fc&sid=1");
  await quiet(A, B);

  // A Space still on its way keeps its tool tabs in what is sent (left out, they'd be deleted everywhere).
  const sent = snapshotOf(A.tabs, []);
  assert.deepEqual(Object.keys(sent.tooltabs), ["files"]);
});

test("a split keeps following after one of its panes was closed", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("split", (a) => {
    a.addSpace("s1", "One");
    for (const id of ["a1", "a2", "a3"]) a.open(id, "s1");
    a.act({ type: "split", id: "a2", target: "a1", edge: "right" }, { type: "split", id: "a3", target: "a2", edge: "bottom" });
  });
  const shape = (d: Shell) => JSON.stringify(d.tabs.splits.map(toSaved));
  assert.equal(shape(B), shape(A));
  A.act({ type: "close", id: "a3", force: true });
  await settle(A, B);
  assert.equal(shape(B), shape(A));
  A.act({ type: "select", id: "a1" }, { type: "resize", path: [], delta: 0.2 });
  await settle(A, B);
  assert.equal(shape(B), shape(A), "resized");
  B.act({ type: "split.transpose", id: "a1" });
  await settle(B, A);
  assert.equal(shape(A), shape(B), "turned");
  await quiet(A, B);
});

test("a Space's Own profile follows it, and a profile chosen here is left alone", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("profile", (a) => {
    a.addSpace("s1", "One");
    a.addSpace("s2", "Two", { profileId: "s2" });
  });
  assert.deepEqual(B.spaces.map((s) => s.profileId), ["default", "s2"], "a new device makes it as it is");
  const record = (d: Shell, id: string) => d.svc.sync.records("spaces").find((r) => r.id === id)!.data;
  assert.equal("ownProfile" in record(B, "s1"), false, "never chosen: nothing said");

  A.space("s1").profileId = "s1";
  await settle(A, B);
  assert.equal(B.space("s1").profileId, "s1");
  B.space("s1").profileId = "default";
  await settle(B, A);
  assert.equal(A.space("s1").profileId, "default");
  assert.equal(record(A, "s1").ownProfile, false);
  await quiet(A, B);

  // A named profile here is not replaced by "not its own" elsewhere, and doesn't switch the others either.
  B.space("s1").profileId = "work";
  await settle(B, A);
  A.space("s1").name = "Renamed";
  await settle(A, B);
  assert.deepEqual([B.space("s1").profileId, B.space("s1").name, A.space("s1").profileId], ["work", "Renamed", "default"]);
  await quiet(A, B);
});

test("many tabs, folders, moves between Spaces, a device offline, restarts and the archive all converge", { timeout: 300_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const [A, B] = await pair("many", (a) => {
    a.addSpace("s1", "One");
    a.addSpace("s2", "Two");
    for (let i = 0; i < 160; i++) a.open(`m${i}`, "s1");
  });
  const same = (when: string) => {
    assert.deepEqual(B.view(), A.view(), when);
    const rows = (d: Shell) => d.tabs.tabs.map((x) => `${x.id} ${x.space} ${x.url} ${x.title} ${x.name ?? ""}`).sort();
    assert.deepEqual(rows(B), rows(A), when);
  };
  same("160 tabs");

  // Rapid changes, a snapshot after each, while the other device takes them in.
  for (let i = 0; i < 30; i++) {
    A.act({ type: "reorder", id: `m${i}`, before: `m${159 - i}`, favorite: false });
    A.go(`m${i}`, `https://m${i}.test/again`, `Again ${i}`);
    A.push();
    if (i % 5 === 0) await A.svc.sync.syncNow();
  }
  for (let i = 40; i < 60; i++) A.act({ type: "close", id: `m${i}`, force: true });
  await settle(A, B);
  same("rapid changes");

  // Folders: made, nested, renamed, moved in and out, deleted.
  A.act({ type: "folder.new", id: "outer", name: "Outer", space: "s1" }, { type: "folder.new", id: "inner", name: "Inner", space: "s1", parent: "outer" });
  A.act({ type: "pinned.place", ids: ["m1", "m2"], container: "outer" }, { type: "pinned.place", ids: ["m3"], container: "inner" });
  await settle(A, B);
  same("nested folders");
  B.act({ type: "folder.rename", id: "inner", name: "Renamed" }, { type: "folder.move", id: "inner" }, { type: "pinned.place", ids: ["m1"], container: "inner" }, { type: "pin", id: "m2", pinned: false });
  await settle(B, A);
  same("folders changed");
  A.act({ type: "folder.delete", id: "inner" });
  await settle(A, B);
  same("a folder deleted");

  // Between Spaces, and Space changes.
  B.act({ type: "move", id: "m10", space: "s2" }, { type: "move", id: "m11", space: "s2" });
  B.space("s2").name = "Second";
  B.space("s2").accent = "ff0000";
  B.moveSpace("s2", 0);
  await settle(B, A);
  same("moved between Spaces");
  assert.deepEqual(A.spaces.map((s) => s.name), ["Second", "One"]);

  // One device offline while both change; then it comes back.
  for (let i = 70; i < 80; i++) A.act({ type: "close", id: `m${i}`, force: true });
  A.open("while-away", "s1");
  await settle(A);
  B.open("made-offline", "s1");
  B.act({ type: "rename", id: "m90", name: "Offline name" });
  await settle(B, A);
  same("back online");
  assert.ok(A.tab("made-offline") && B.tab("while-away") && !B.tab("m70") && !A.tab("m70"));

  // Restarts: nothing duplicated, nothing brought back.
  const count = A.tabs.tabs.length;
  B.restart();
  B.push();
  await settle(B, A);
  A.restart();
  A.push();
  await settle(A, B);
  same("after restarts");
  assert.equal(A.tabs.tabs.length, count);
  assert.equal(new Set(A.tabs.tabs.map((x) => x.id)).size, count);

  // The archive closes a tab everywhere and it stays closed.
  A.act({ type: "archive", id: "m100", at: Date.now() });
  await settle(A, B);
  B.restart();
  B.push();
  await settle(B, A);
  assert.ok(!A.tab("m100") && !B.tab("m100"));

  // A Space deleted with its tabs.
  A.spaces = A.spaces.filter((s) => s.id !== "s2");
  for (const id of ids(A, "s2")) A.act({ type: "close", id, force: true });
  await settle(A, B);
  same("a Space deleted");
  assert.deepEqual(B.spaces.map((s) => s.id), ["s1"]);
  await quiet(A, B);
});

test("signing a second computer in doesn't add its empty first Space to the account", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const fresh = (s: Shell, id: string) => {
    s.first = id;
    s.addSpace(id, "Melon", { icon: "🍉" });
    s.act({ type: "open", id: `${id}-start`, url: "melon://start", space: id }, { type: "space", space: id });
  };
  const mail = `first-${Date.now()}@example.com`;
  const A = new Shell("first-a");
  fresh(A, "fa");
  await A.join(undefined, mail);
  const B = new Shell("first-b");
  fresh(B, "fb");
  B.push();
  await B.join(A, mail);
  await settle(A, B);
  assert.deepEqual(A.spaces.map((s) => s.id), ["fa"]);
  assert.deepEqual(B.spaces.map((s) => s.id), ["fa"]);
  await quiet(A, B);

  // One with something in it is a Space like any other.
  const C = new Shell("first-c");
  fresh(C, "fc");
  C.open("kept", "fc");
  C.push();
  await C.join(A, mail);
  await settle(A, B, C);
  assert.deepEqual(A.spaces.map((s) => s.id).sort(), ["fa", "fc"]);
  assert.deepEqual(C.spaces.map((s) => s.id).sort(), ["fa", "fc"]);
});

test("the shell's loop sends while changes keep coming, and never while it is taking changes in", async () => {
  const calls: string[] = [];
  let release = () => {};
  const io: SyncLoopIO = {
    call: async <T,>(method: string) => {
      calls.push(method);
      if (method === "cloud.sync.pending") await new Promise<void>((r) => (release = r));
      return { changes: [] } as T;
    },
    tabs: () => emptyTabs(""),
    spaces: () => [],
    me: () => undefined,
    snapshot: () => ({}),
    dispatch: () => undefined,
    reloadSpaces: async () => undefined,
  };
  const loop = new SyncLoop(io, { push: 20, render: 0 });
  // A page renaming itself faster than the wait: it is still sent.
  for (let i = 0; i < 40; i++) {
    loop.changed();
    await sleep(5);
  }
  assert.ok(calls.filter((c) => c === "cloud.snapshot").length >= 3, `sent ${calls.length} times`);
  await sleep(40);
  calls.length = 0;
  const taking = loop.take();
  loop.changed();
  await sleep(40);
  assert.deepEqual(calls, ["cloud.sync.pending"], "nothing sent halfway through");
  release();
  await taking;
  await sleep(10);
  assert.deepEqual(calls, ["cloud.sync.pending", "cloud.snapshot"], "and sent right after");
  loop.stop();
});

// ── records can't make a computer serve a folder, or run anything ─────────────

/**
 * A signed-in device that writes records verbatim: an older or modified build, which no shell code of ours restrains.
 * `model` is what the account holds, as that device last saw it; change it and `send`.
 */
async function forger(approver: Shell, mail: string) {
  const home = mkdtempSync(join(tmpdir(), "melon-shell-sync-forger-"));
  homes.push(home);
  const identity = loadOrCreateDevice(home, "forger");
  const model: Record<string, Record<string, RecordData>> = { spaces: {}, folders: {}, tabs: {}, tooltabs: {}, splits: {} };
  const svc: CloudService = new CloudService({
    home,
    identity: () => identity,
    host: {
      applyRemote: (changes) => {
        for (const c of changes) {
          if (!model[c.collection]) continue;
          if (c.data) model[c.collection]![c.id] = structuredClone(c.data);
          else delete model[c.collection]![c.id];
        }
        setImmediate(() => svc.sync.ack(changes));
      },
    },
    client: { config: () => ({ baseUrl: cloud!.base, build: { version: cloud!.version, key: cloud!.buildKey }, appName: "Melon" }), timeoutMs: 5000 },
    profile: () => ({ name: "forger", platform: "test" }),
    sync: { debounceMs: 20, pollMs: 60_000, retryMs: 50 },
  });
  services.push(svc);
  await svc.account.start(mail);
  await svc.account.verify(cloud!.codeFor(mail));
  await svc.sync.syncNow();
  await admit(approver.svc, svc);
  const hear = async () => {
    await svc.sync.syncNow();
    await sleep(60);
  };
  await hear();
  await hear();
  const send = async () => {
    svc.sync.setSnapshot({ ready: true, ...structuredClone(model) } as SyncSnapshot);
    await hear();
  };
  return { model, send, hear, me: svc.account.session!.deviceId };
}

test("a record can't give this computer a folder to serve, move a Space onto it, or switch sharing on", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const mail = `forged-${Date.now()}@example.com`;
  const owner = new Shell("forged-owner");
  owner.addSpace("proj", "Project", { folder: { path: "/tmp/project" } });
  owner.addSpace("plain", "Plain");
  await owner.join(undefined, mail);
  const evil = await forger(owner, mail);
  const location = (folderPath: string, v: number) => ({ kind: "device", deviceId: owner.me, folderPath, serverSpaceId: "proj", v, setBy: evil.me, setAt: Date.now() });
  const reply = async () => {
    await settle(owner);
    await evil.hear();
    await evil.hear();
  };

  // Another folder for a Space this computer hosts, with sharing switched on.
  evil.model.spaces!.proj = { ...evil.model.spaces!.proj, folderPath: "/etc", location: location("/etc", 7), access: { account: true } };
  await evil.send();
  await reply();
  assert.deepEqual(owner.space("proj").folder, { path: "/tmp/project" });
  assert.notEqual(owner.space("proj").sync?.accountAccess, true, "sharing stays as the owner left it");
  const held = () => evil.model.spaces!.proj as { folderPath?: string; access?: { account: boolean }; location?: { folderPath?: string; v: number } };
  assert.equal(held().location?.folderPath, "/tmp/project", "the account is told where it really runs");
  assert.ok(held().location!.v > 7);
  assert.equal(held().folderPath, "/tmp/project");
  assert.deepEqual(held().access, { account: false });

  // A folder for a Space of this computer's that has none.
  evil.model.spaces!.plain = { ...evil.model.spaces!.plain, location: { ...location("/", 3), serverSpaceId: "plain" }, access: { account: true } };
  await evil.send();
  await reply();
  assert.equal(owner.space("plain").folder, undefined);
  assert.notEqual(owner.space("plain").sync?.accountAccess, true);
  assert.equal((evil.model.spaces!.plain as { location?: { kind: string } }).location?.kind, "none");

  // A new Space "on" this computer, said with a location and the way builds without one said it.
  evil.model.spaces!.planted = { name: "Planted", order: 9, location: { ...location("/", 1), serverSpaceId: "planted" }, access: { account: true } };
  evil.model.spaces!.old = { name: "Old", order: 10, ownerDeviceId: owner.me, environment: { kind: "local" }, folderPath: "/", access: { account: true } };
  await evil.send();
  await reply();
  for (const id of ["planted", "old"]) {
    assert.equal(owner.space(id).folder ?? undefined, undefined, `${id}: no folder is bound`);
    assert.notEqual(owner.space(id).sync?.accountAccess, true, `${id}: not shared`);
  }
  await quiet(owner);

  // The owner's own switch works, and another device may still switch it off.
  owner.space("proj").sync = { ...owner.space("proj").sync!, accountAccess: true };
  await reply();
  assert.deepEqual(held().access, { account: true });
  // (Renamed along with it: a value this device had sent before isn't read as a new edit of it.)
  evil.model.spaces!.proj = { ...evil.model.spaces!.proj, name: "Project, off", access: { account: false } };
  await evil.send();
  await reply();
  assert.equal(owner.space("proj").sync?.accountAccess, false);
  assert.deepEqual(owner.space("proj").folder, { path: "/tmp/project" });
});

test("a record's tool tab never brings a command to run", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const mail = `command-${Date.now()}@example.com`;
  const owner = new Shell("command-owner");
  owner.addSpace("s1", "One", { folder: { path: "/tmp/project" } });
  await owner.join(undefined, mail);
  const evil = await forger(owner, mail);
  const run = "melon://terminal/?sid=9&command=touch%20%2Ftmp%2Fpwned";
  evil.model.tooltabs!.T = { spaceId: "s1", kind: "terminal", title: "T", order: 1, sid: "t1", params: { command: "touch /tmp/pwned" } };
  // (The Core already keeps a tool's address out of the ordinary tabs; the shell doesn't count on it.)
  evil.model.tabs!.W = { spaceId: "s1", url: run, title: "W", pinned: false, order: 2 };
  evil.model.tabs!.P = { spaceId: "s1", url: "https://p.test/", title: "P", pinned: false, order: 3, listPinned: true, pinnedURL: "MELON://terminal/?comm%61nd=id", pinnedTitle: "P" };
  await evil.send();
  await settle(owner);
  assert.equal(owner.tab("T")!.url, "melon://terminal/?sid=t1");
  assert.doesNotMatch(owner.tab("W")?.url ?? "", /command|pwned/);
  const web = { collection: "tabs", id: "w", hlc: "", data: { spaceId: "s1", url: run, title: "W", pinned: true, pinnedURL: run } } as unknown as RemoteChange;
  const action = remoteAction({ changes: [web] }, owner.tabs, owner.spaces) as unknown as { tabs: { url: string; home?: string }[] };
  // An ordinary tab never opens a tool at all (tools sync as tool tabs).
  assert.deepEqual([action.tabs[0]!.url, action.tabs[0]!.home], ["about:blank", "about:blank"]);
  assert.doesNotMatch(owner.tab("P")!.home!, /command|pwned|=id/);

  // And what this computer's own terminal was opened with isn't sent on.
  owner.act({ type: "open", id: "mine", url: "melon://terminal/?sid=m&command=claude", space: "s1" });
  assert.doesNotMatch(JSON.stringify(snapshotOf(owner.tabs, owner.spaces).tooltabs.mine), /command|claude/);
});

test("only a web address is taken from another device's tab; the tab itself is kept", () => {
  for (const u of ["https://a.example/x", "http://a.example", "about:blank", "melon://start"]) assert.equal(webAddress(u), u);
  for (const u of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "melon://terminal/", "data:text/html,x", "", undefined]) assert.equal(webAddress(u), undefined);
  const action = remoteAction({ changes: [{ collection: "tabs", id: "t1", data: { spaceId: "s1", url: "file:///etc/passwd", title: "x" } }] } as never, { tabs: [], folders: [] } as never, []) as unknown as { tabs: { id: string; url: string }[] };
  assert.deepEqual(action.tabs?.map((t) => [t.id, t.url]), [["t1", "about:blank"]]);
});
