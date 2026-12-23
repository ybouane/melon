/**
 * Two Core "devices" on one account against a LOCAL melon-cloud (in-memory MongoDB, 127.0.0.1, random port; see
 * test/support/local-cloud.ts): sign in by emailed code, the first device creates the vault, the second asks for the key and
 * the first approves it (three words compared), then Spaces, folders, tabs, tool tabs and splits sync both ways with a
 * conflict, a deletion, an offline edit that survives a restart, a device removal that rotates the key, and recovery with the
 * 24 words. Skipped when the sibling melon-cloud checkout (or its in-memory MongoDB binary) isn't available.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CloudService } from "../src/cloud/service.js";
import type { RecordData, RemoteChange, SyncHost, SyncSnapshot } from "../src/cloud/host.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { openRecord } from "../src/secure/vault.js";
import { startLocalCloud, type LocalCloud } from "./support/local-cloud.js";

delete process.env.MELON_SOCK;
delete process.env.MELON_SECRET_KEY;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** A stand-in for the shell: a small browser model, a snapshot of it, and the application of remote changes. */
class FakeShell implements SyncHost {
  model: Record<"spaces" | "folders" | "tabs" | "tooltabs" | "splits", Record<string, RecordData>> = { spaces: {}, folders: {}, tabs: {}, tooltabs: {}, splits: {} };
  applied: RemoteChange[] = [];
  service!: CloudService;
  /** Drop remote changes instead of applying them (a shell that isn't listening). */
  deaf = false;
  applyRemote(changes: RemoteChange[]): void {
    if (this.deaf) return;
    for (const c of changes) {
      if (c.data) this.model[c.collection][c.id] = c.data;
      else delete this.model[c.collection][c.id];
      this.applied.push(c);
    }
    // Acknowledge on a later tick, then send a fresh snapshot, as a shell over RPC does.
    setImmediate(() => {
      this.service.sync.ack(changes);
      this.push();
    });
  }
  push(extra: Partial<SyncSnapshot> = {}): void {
    this.service.sync.setSnapshot({ ready: true, ...structuredClone(this.model), ...extra });
  }
}

interface Device {
  home: string;
  shell: FakeShell;
  svc: CloudService;
}

let cloud: LocalCloud | null = null;
const homes: string[] = [];
const email = `ada-${Date.now()}@example.com`;

function boot(home?: string, online = true): Device {
  home ??= mkdtempSync(join(tmpdir(), "melon-core-cloud-"));
  if (!homes.includes(home)) homes.push(home);
  const shell = new FakeShell();
  const identity = loadOrCreateDevice(home, "Test device");
  const base = cloud!.base;
  const svc = new CloudService({
    home,
    host: shell,
    identity: () => identity,
    client: {
      config: () => (online ? { baseUrl: base, build: { version: cloud!.version, key: cloud!.buildKey }, appName: "Melon" } : { baseUrl: "http://127.0.0.1:9", build: { version: "x", key: "y".repeat(40) }, appName: "Melon" }),
      timeoutMs: 3000,
    },
    profile: () => ({ name: `Device ${home!.slice(-4)}`, platform: "test" }),
    sync: { debounceMs: 30, pollMs: 60_000, retryMs: 50 },
  });
  shell.service = svc;
  return { home, shell, svc };
}

async function signIn(d: Device): Promise<void> {
  await d.svc.account.start(email);
  await d.svc.account.verify(cloud!.codeFor(email));
}

before(async () => {
  cloud = await startLocalCloud();
});
after(async () => {
  await cloud?.close();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});


test("two devices: vault setup, approval, and two-way sync with a conflict and a deletion", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const A = boot();
  const B = boot();
  try {
    // ── device A: sign in, becomes the first device ──
    await signIn(A);
    assert.equal(A.svc.status().signedIn, true);
    await A.svc.sync.syncNow();
    assert.equal(A.svc.vault.phase, "setup", "no vault yet: set it up");
    const prepared = A.svc.vault.prepareSetup();
    assert.equal(prepared.words.length, 24);
    const made = await A.svc.vault.createVault(true);
    assert.deepEqual(made.words, prepared.words, "the words shown are the ones the vault was made with");
    assert.equal(A.svc.vault.phase, "ready");
    assert.equal(A.svc.vault.keyring?.epoch, 1);

    // The account key is stored in the secrets store, not in a plain file.
    const stored = readFileSync(join(A.home, "secrets.json"), "utf8");
    assert.ok(!stored.includes(A.svc.vault.keyring!.idKey), "keyring is encrypted at rest");
    assert.ok(!stored.includes(A.svc.account.session!.refreshToken), "session is encrypted at rest");

    // ── A's browser state ──
    A.shell.model.spaces.s1 = { name: "Work", icon: "briefcase", accent: "#4a90d9", order: 1, folderPath: "/work" };
    A.shell.model.folders.f1 = { spaceId: "s1", name: "Docs", order: 1, collapsed: false };
    A.shell.model.tabs.t1 = { spaceId: "s1", url: "https://example.com/a", title: "A", pinned: true, order: 1 };
    A.shell.model.tabs.t2 = { spaceId: "s1", url: "https://example.com/b", title: "B", pinned: false, folderId: "f1", order: 2 };
    A.shell.model.tooltabs.tt1 = { spaceId: "s1", kind: "terminal", title: "zsh", order: 3 };
    A.shell.model.splits.sp1 = { spaceId: "s1", tree: { children: [{ tab: "t1" }, { tab: "t2" }], vertical: false }, axisVertical: false };
    A.shell.push();
    await A.svc.sync.syncNow();
    assert.equal(A.svc.sync.getStatus().state, "synced");
    assert.equal(A.svc.sync.getStatus().outbox, 0);

    // What the service holds is sealed: it can't read the URL.
    const raw = await A.svc.client.json<{ records: { collection: string; id: string; data: { v: number; e: number } }[] }>("GET", "/v1/sync/pull?cursor=0&limit=100", { auth: true });
    assert.equal(raw.records.length, 6);
    assert.ok(raw.records.every((r) => r.data.v === 2 && r.data.e === 1));
    assert.ok(!JSON.stringify(raw).includes("example.com"), "record contents never reach the service in the clear");

    // ── device B: signs in, asks for the key ──
    await signIn(B);
    await B.svc.sync.syncNow();
    assert.equal(B.svc.vault.phase, "waiting");
    assert.equal(B.svc.sync.getStatus().state, "locked");
    B.shell.model.spaces.sB = { name: "Local B", order: 1 };
    B.shell.push(); // nothing is pushed or applied while locked
    await B.svc.sync.syncNow();
    assert.equal(B.svc.sync.getStatus().outbox, 0);
    const words = B.svc.vault.myWords!;
    assert.match(words, /^[A-Z2-7]{4} [A-Z2-7]{4} [A-Z2-7]{4}$/);

    // A sees the request (live frame, or the next round), compares the three words, approves.
    await until(async () => (A.svc.vault.recheck(), await A.svc.sync.syncNow(), A.svc.vault.requests.length > 0), "A to see B's key request");
    const req = A.svc.vault.requests[0]!;
    assert.equal(req.words, words, "both screens show the same three words");
    assert.equal(req.name, `Device ${B.home.slice(-4)}`, "the name arrives sealed to A (join profile)");
    await A.svc.vault.approve(req.deviceId);

    // B opens the envelope, merges what the account has, then uploads its own state.
    await until(async () => (B.svc.vault.recheck(), await B.svc.sync.syncNow(), B.svc.vault.phase === "ready"), "B to get the key");
    assert.equal(B.svc.vault.keyring?.epoch, 1);
    await until(() => !!B.shell.model.spaces.s1, "B to receive Work");
    // `order` leaves the shell as a place on screen and arrives as its synced value (records.ts).
    const same = (b?: RecordData, a?: RecordData) => assert.deepEqual({ ...b, order: 0 }, { ...a, order: 0 });
    same(B.shell.model.spaces.s1, A.shell.model.spaces.s1);
    same(B.shell.model.folders.f1, A.shell.model.folders.f1);
    same(B.shell.model.tabs.t2, A.shell.model.tabs.t2);
    assert.deepEqual(B.shell.model.splits.sp1, A.shell.model.splits.sp1);
    assert.ok(B.shell.model.tooltabs.tt1);
    // B's own Space (made while locked) now syncs too: it reaches A.
    await B.svc.sync.syncNow();
    await until(async () => (await A.svc.sync.syncNow(), applied(A, "spaces", "sB")), "A to receive B's Space");

    // ── device list: names are sealed with the account key and open on both devices ──
    const list = await A.svc.devices();
    assert.equal(list.length, 2);
    assert.ok(list.every((d) => d.platform === "test" && d.name.startsWith("Device ")), JSON.stringify(list));
    assert.equal(list.filter((d) => d.current).length, 1);

    // ── B → A in real time over the live socket (no explicit round on A) ──
    A.shell.applied.length = 0;
    B.shell.model.tabs.t3 = { spaceId: "s1", url: "https://example.org/c", title: "C", pinned: false, order: 4 };
    B.shell.push();
    await B.svc.sync.syncNow();
    await until(() => !!A.shell.model.tabs.t3, "A to receive tab C live");
    assert.equal(A.shell.model.tabs.t3!.url, "https://example.org/c");

    // ── conflict: both edit t1's title while disconnected from each other; the later write wins everywhere ──
    A.shell.model.tabs.t1 = { ...A.shell.model.tabs.t1!, customTitle: "A edited on A" };
    A.shell.push();
    await sleep(15);
    B.shell.model.tabs.t1 = { ...B.shell.model.tabs.t1!, customTitle: "A edited on B (later)" };
    B.shell.push();
    await A.svc.sync.syncNow(); // A pushes first
    await B.svc.sync.syncNow(); // B's write has the later clock: accepted
    await until(async () => (await A.svc.sync.syncNow(), A.shell.model.tabs.t1!.customTitle === "A edited on B (later)"), "A to take B's later write");
    assert.equal(B.shell.model.tabs.t1!.customTitle, "A edited on B (later)");

    // …and the other way round: the refused older write takes the newer record in.
    B.shell.model.tabs.t1 = { ...B.shell.model.tabs.t1!, customTitle: "B older" };
    B.shell.push();
    await sleep(15);
    A.shell.model.tabs.t1 = { ...A.shell.model.tabs.t1!, customTitle: "A newer" };
    A.shell.push();
    await A.svc.sync.syncNow();
    await B.svc.sync.syncNow(); // refused (older hlc): B takes A's
    await until(() => B.shell.model.tabs.t1!.customTitle === "A newer", "B to take A's newer write");

    // ── deletion: a tab closed on A closes on B; a folder removed on B disappears from A ──
    delete A.shell.model.tabs.t2;
    A.shell.push();
    await A.svc.sync.syncNow();
    await until(async () => (await B.svc.sync.syncNow(), !B.shell.model.tabs.t2), "B to close tab B");
    delete B.shell.model.folders.f1;
    B.shell.push();
    await B.svc.sync.syncNow();
    await until(async () => (await A.svc.sync.syncNow(), !A.shell.model.folders.f1), "A to lose the folder");
    // A tool tab B has shown and then closed closes everywhere, as on the Mac.
    assert.ok(B.shell.model.tooltabs.tt1);
    B.shell.model.tooltabs = {};
    B.shell.push();
    await B.svc.sync.syncNow();
    await until(async () => (await A.svc.sync.syncNow(), !A.shell.model.tooltabs.tt1), "A to close the tool tab B closed");

    // ── a shell that isn't listening loses nothing: the change stays pending, and isn't read as a deletion ──
    B.shell.deaf = true;
    A.shell.model.tabs.t4 = { spaceId: "s1", url: "https://example.net/d", title: "D", pinned: false, order: 9 };
    A.shell.push();
    await A.svc.sync.syncNow();
    await B.svc.sync.syncNow();
    assert.equal(B.svc.sync.pendingChanges().length, 1);
    B.shell.push(); // snapshot lacks t4: still pending, so not a deletion
    await B.svc.sync.syncNow();
    B.shell.deaf = false;
    assert.equal(B.svc.sync.redeliver(), 1);
    await until(() => !!B.shell.model.tabs.t4 && B.svc.sync.pendingChanges().length === 0, "B to apply the redelivered change");
    await B.svc.sync.syncNow();
    await A.svc.sync.syncNow();
    assert.ok(A.shell.model.tabs.t4, "t4 survived");
  } finally {
    A.svc.dispose();
    B.svc.dispose();
  }
});

const applied = (d: Device, col: "spaces" | "folders" | "tabs" | "tooltabs" | "splits", id: string) => !!d.shell.model[col][id];

test("offline edits survive a restart and are pushed when the network is back", { timeout: 60_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const email2 = `offline-${Date.now()}@example.com`;
  const home = mkdtempSync(join(tmpdir(), "melon-core-cloud-"));
  homes.push(home);
  let d = boot(home);
  await d.svc.account.start(email2);
  await d.svc.account.verify(cloud!.codeFor(email2));
  await d.svc.sync.syncNow();
  await d.svc.vault.createVault(true);
  d.shell.model.spaces.o1 = { name: "Offline", order: 1 };
  d.shell.push();
  const d1 = d;
  await until(async () => (await d1.svc.sync.syncNow(), JSON.stringify(d1.svc.sync.getStatus()).includes('"synced"') && d1.svc.sync.getStatus().outbox === 0 && !!(d1.svc.store.readJson<{ base: Record<string, unknown> }>("state.json")?.base ?? {})["spaces/o1"]), "the first Space to be synced");
  d.svc.dispose();

  // Restart with the network unreachable: an edit queues in the outbox on disk.
  d = boot(home, false);
  d.svc.start();
  d.shell.model.spaces.o1 = { name: "Offline", order: 1 };
  d.shell.model.tabs.ot = { spaceId: "o1", url: "https://offline.example/", title: "Written offline", pinned: false, order: 1 };
  d.shell.push();
  await d.svc.sync.syncNow();
  assert.equal(d.svc.sync.getStatus().state, "offline");
  const onDisk = JSON.parse(readFileSync(join(home, "cloud", "state.json"), "utf8")) as { outbox: Record<string, unknown> };
  assert.ok(onDisk.outbox["tabs/ot"], "the edit is in state.json");
  d.svc.dispose();

  // Restart online: the outbox is pushed without the host sending the tab again.
  d = boot(home);
  d.svc.start();
  await d.svc.sync.syncNow();
  assert.equal(d.svc.sync.getStatus().outbox, 0);
  assert.equal(d.svc.sync.getStatus().state, "synced");
  // A fresh device of the same account (recovery words) sees it.
  const words = (await d.svc.vault.pendingRecoveryWords()) ?? [];
  assert.equal(words.length, 0, "saved:true leaves no reminder");
  const raw = await d.svc.client.json<{ records: { id: string }[] }>("GET", "/v1/sync/pull?cursor=0&limit=100", { auth: true });
  assert.ok(raw.records.some((r) => r.id === "ot"));
  d.svc.dispose();
});

test("a Space switched off for sync: never pushed, leaves without a tombstone, and its copy elsewhere stays", { timeout: 60_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const email3 = `exclude-${Date.now()}@example.com`;
  const d = boot();
  await d.svc.account.start(email3);
  await d.svc.account.verify(cloud!.codeFor(email3));
  await d.svc.sync.syncNow();
  await d.svc.vault.createVault(true);
  const pulled = async () =>
    (await d.svc.client.json<{ records: { collection: string; id: string; data: unknown }[] }>("GET", "/v1/sync/pull?cursor=0&limit=100", { auth: true })).records;
  try {
    d.shell.model.spaces.k1 = { name: "Kept", order: 1 };
    d.shell.model.spaces.x1 = { name: "Home only", order: 2 };
    d.shell.model.tabs.xt = { spaceId: "x1", url: "https://private.example/", title: "Private", pinned: false, order: 1 };
    // Off from the start: nothing of it is ever sent.
    d.shell.push({ excludedSpaces: ["x1"] });
    await d.svc.sync.syncNow();
    let ids = (await pulled()).map((r) => r.id);
    assert.ok(ids.includes("k1"));
    assert.ok(!ids.includes("x1") && !ids.includes("xt"), "an excluded Space and its tabs are never pushed");

    // Switched off after it synced: its records leave quietly (no tombstone deletes the other devices' copies).
    d.shell.push();
    await d.svc.sync.syncNow();
    assert.ok((await pulled()).some((r) => r.id === "x1" && r.data));
    d.shell.push({ excludedSpaces: ["x1"] });
    await d.svc.sync.syncNow();
    const after = await pulled();
    assert.ok(after.some((r) => r.id === "x1" && r.data), "the copy on the service is kept");
    assert.equal(d.svc.sync.getStatus().outbox, 0);
    const base = d.svc.store.readJson<{ base: Record<string, unknown> }>("state.json")?.base ?? {};
    assert.ok(!base["spaces/x1"] && !base["tabs/xt"], "this device forgets it in sync");
  } finally {
    d.svc.dispose();
  }
});

test("removing a device rotates the key; the removed device can't read new records; recovery words open the vault", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const email3 = `rotate-${Date.now()}@example.com`;
  const A = boot();
  const B = boot();
  const C = boot();
  try {
    await A.svc.account.start(email3);
    await A.svc.account.verify(cloud!.codeFor(email3));
    await A.svc.sync.syncNow();
    const words = A.svc.vault.prepareSetup().words;
    await A.svc.vault.createVault(false);
    assert.ok(A.svc.vault.recoveryReminder, "words not confirmed yet: the reminder stays");
    assert.deepEqual(A.svc.vault.pendingRecoveryWords(), words);
    A.svc.vault.confirmRecoverySaved();
    assert.equal(A.svc.vault.recoveryReminder, false);
    A.shell.model.spaces.r1 = { name: "Secret", order: 1 };
    A.shell.model.tabs.rt = { spaceId: "r1", url: "https://before.example/", title: "before", pinned: false, order: 1 };
    A.shell.push();
    await A.svc.sync.syncNow();

    // B joins by approval.
    await B.svc.account.start(email3);
    await B.svc.account.verify(cloud!.codeFor(email3));
    await B.svc.sync.syncNow();
    await until(async () => (A.svc.vault.recheck(), await A.svc.sync.syncNow(), A.svc.vault.requests.length > 0), "request");
    await A.svc.vault.approve(A.svc.vault.requests[0]!.deviceId);
    await until(async () => (B.svc.vault.recheck(), await B.svc.sync.syncNow(), B.svc.vault.phase === "ready"), "B ready");
    const oldKeyring = structuredClone(B.svc.vault.keyring!);
    const bId = B.svc.account.session!.deviceId;

    // A signs B out: epoch 2, sealed to the remaining verified holders (A).
    await A.svc.removeDevice(bId);
    assert.equal(A.svc.vault.keyring?.epoch, 2);
    assert.equal((await A.svc.devices()).length, 1);
    // B's session is revoked: it can't refresh or call.
    await assert.rejects(() => B.svc.client.json("GET", "/v1/account", { auth: true }), (e: { status?: number }) => e.status === 401);
    assert.equal(B.svc.account.session, null, "a revoked device ends up signed out");

    // New writes are sealed under epoch 2; the old keyring can't open them, the new one can.
    A.shell.model.tabs.rt = { ...A.shell.model.tabs.rt!, title: "after removal", url: "https://after.example/" };
    A.shell.push();
    await A.svc.sync.syncNow();
    const pulled = await A.svc.client.json<{ records: { collection: string; id: string; data: { e: number } & Record<string, unknown> }[] }>("GET", "/v1/sync/pull?cursor=0&limit=100", { auth: true });
    const rt = pulled.records.find((r) => r.id === "rt")!;
    assert.equal(rt.data.e, 2);
    assert.equal(openRecord(oldKeyring, "tabs", "rt", rt.data), null, "the removed device can't read what is written after it left");
    assert.ok(openRecord(A.svc.vault.keyring!, "tabs", "rt", rt.data));
    // Old records are re-encrypted gradually under the new epoch.
    await A.svc.sync.syncNow();
    await A.svc.sync.syncNow();
    const again = await A.svc.client.json<{ records: { id: string; data: { e: number } }[] }>("GET", "/v1/sync/pull?cursor=0&limit=100", { auth: true });
    assert.ok(again.records.filter((r) => r.id === "r1").every((r) => r.data.e === 2), "Space record re-sealed under epoch 2");

    // C has no device to ask: it recovers with the 24 words (typed sloppily) and syncs everything.
    await C.svc.account.start(email3);
    await C.svc.account.verify(cloud!.codeFor(email3));
    await C.svc.sync.syncNow();
    assert.equal(C.svc.vault.phase, "waiting");
    await assert.rejects(() => C.svc.vault.recover(words.slice(0, 23).join(" ")), /24 words/);
    const sloppy = words.map((w, i) => (i % 2 ? w.toUpperCase() : w.slice(0, Math.max(4, w.length - 1)))).join("\n  ");
    await C.svc.vault.recover(sloppy);
    assert.equal(C.svc.vault.keyring?.epoch, 2, "the recovery envelope was re-sealed with the rotation");
    await until(async () => (await C.svc.sync.syncNow(), !!C.shell.model.tabs.rt), "C to sync after recovery");
    assert.equal(C.shell.model.tabs.rt!.url, "https://after.example/");
    // The recovery key can be replaced (a rotation naming the new one).
    const fresh = A.svc.vault.prepareNewRecoveryKey().words;
    assert.notDeepEqual(fresh, words);
    await A.svc.vault.commitNewRecoveryKey();
    assert.equal(A.svc.vault.keyring?.epoch, 3);
    await assert.rejects(() => C.svc.vault.recover(words.join(" ")), /aren't the recovery key/);
  } finally {
    A.svc.dispose();
    B.svc.dispose();
    C.svc.dispose();
  }
});

test("account: refresh on 401, sign-in errors, device-flow approval, sign out and delete", { timeout: 60_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const email4 = `acct-${Date.now()}@example.com`;
  const A = boot();
  try {
    await assert.rejects(() => A.svc.account.verify("123456"), /Ask for a sign-in code/);
    await assert.rejects(() => A.svc.account.start("nope"), /valid email/);
    await A.svc.account.start(email4);
    assert.equal(A.svc.account.phase, "awaitingCode");
    await assert.rejects(() => A.svc.account.verify("12"), /6 digits/);
    const real = cloud!.codeFor(email4);
    const wrong = real === "000000" ? "111111" : "000000";
    await assert.rejects(() => A.svc.account.verify(wrong), (e: { cloudCode?: string }) => e.cloudCode === "invalid_code");
    await A.svc.account.verify(real);
    assert.equal(A.svc.account.phase, "signedIn");

    // A rejected access token is refreshed once and the call repeated.
    const s = A.svc.account.session!;
    const before = s.refreshToken;
    (A.svc.account as unknown as { _session: typeof s })._session = { ...s, accessToken: "garbage" };
    const info = await A.svc.account.info();
    assert.equal(info.account.email, email4);
    assert.notEqual(A.svc.account.session!.refreshToken, before, "the refresh token rotated");
    // An expired token is refreshed before the call, once for concurrent callers.
    (A.svc.account as unknown as { _session: typeof s })._session = { ...A.svc.account.session!, expiresAt: 0 };
    await Promise.all([A.svc.account.info(), A.svc.account.info(), A.svc.account.info()]);

    // Approve a headless host (device flow).
    const flow = await A.svc.client.json<{ deviceCode: string; userCode: string }>("POST", "/v1/auth/device", { body: {} });
    await A.svc.account.approveDevice(flow.userCode.toLowerCase());
    const tok = await A.svc.client.json<{ accessToken?: string; deviceId?: string }>("POST", "/v1/auth/device/token", { body: { deviceCode: flow.deviceCode } });
    assert.ok(tok.accessToken && tok.deviceId, "the headless host got a session");
    await assert.rejects(() => A.svc.account.approveDevice("ZZZZ-ZZZZ"), (e: { status?: number }) => e.status === 404);

    // The session persists across a restart (secrets store), and signing out clears it.
    const again = boot(A.home);
    assert.equal(again.svc.account.session?.email, email4);
    again.svc.dispose();
    await assert.rejects(() => A.svc.deleteAccount("someone@else.com"), /isn't your account's email/);
    await A.svc.account.signOut();
    assert.equal(A.svc.account.session, null);
    const gone = boot(A.home);
    assert.equal(gone.svc.account.session, null, "the stored session is gone");
    gone.svc.dispose();

    // Sign in again and delete the account.
    await A.svc.account.start(email4);
    await A.svc.account.verify(cloud!.codeFor(email4));
    await A.svc.deleteAccount(email4);
    assert.equal(A.svc.account.session, null);
    await assert.rejects(() => A.svc.account.verify("123456"), /Ask for a sign-in code/);
  } finally {
    A.svc.dispose();
  }
});

test("a host that doesn't manage Space locations never drops one: a rename keeps the record's location", { timeout: 60_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const email4 = `location-${Date.now()}@example.com`;
  const d = boot();
  await d.svc.account.start(email4);
  await d.svc.account.verify(cloud!.codeFor(email4));
  await d.svc.sync.syncNow();
  await d.svc.vault.createVault(true);
  const agreed = () => JSON.parse((d.svc.sync as unknown as { state: { base: Record<string, { data: string }> } }).state.base["spaces/l1"]!.data) as RecordData;
  try {
    const location = { kind: "ssh", ssh: "prod-eu-1", folderPath: "~/app", v: 2, setBy: "mac-1", setAt: 1 };
    // As another device wrote it (a Mac): its location and the older fields next to it.
    d.shell.model.spaces.l1 = { name: "App", order: 1, location, ssh: "prod-eu-1", folderPath: "~/app", ownerDeviceId: "mac-1" };
    d.shell.push();
    await d.svc.sync.syncNow();
    // This host only knows the name and order: renaming sends what it has.
    d.shell.model.spaces.l1 = { name: "App (renamed)", order: 1 };
    d.shell.push();
    await d.svc.sync.syncNow();
    const r = agreed();
    assert.equal(r.name, "App (renamed)");
    assert.deepEqual(r.location, location, "the location is carried");
    assert.equal(r.ssh, "prod-eu-1");
    assert.equal(r.ownerDeviceId, "mac-1");
  } finally {
    d.svc.dispose();
  }
});

test("a mass deletion without proof waits for the person; a vault set up again is only taken when accepted", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const address = `held-${Date.now()}@example.com`;
  const sign = async (d: Device) => {
    await d.svc.account.start(address);
    await d.svc.account.verify(cloud!.codeFor(address));
  };
  const approve = async (from: Device, to: Device) => {
    await until(async () => (from.svc.vault.recheck(), await from.svc.sync.syncNow(), from.svc.vault.requests.length > 0), "the key request");
    assert.equal(from.svc.vault.requests[0]!.unsigned, false, "this build signs its encryption key");
    await from.svc.vault.approve(from.svc.vault.requests[0]!.deviceId);
    to.svc.vault.recheck();
    await to.svc.sync.syncNow();
  };
  const A = boot();
  const B = boot();
  try {
    await sign(A);
    await A.svc.sync.syncNow();
    await A.svc.vault.createVault(true);
    A.shell.model.spaces.s1 = { name: "Work", order: 1 };
    for (let i = 0; i < 30; i++) A.shell.model.tabs[`t${i}`] = { spaceId: "s1", url: `https://example.com/${i}`, title: `${i}`, pinned: false, order: i };
    A.shell.push();
    await A.svc.sync.syncNow();
    await sign(B);
    await B.svc.sync.syncNow();
    await approve(A, B);
    await until(async () => (await B.svc.sync.syncNow(), Object.keys(B.shell.model.tabs).length === 30), "B to receive the tabs");
    await B.svc.sync.syncNow();

    // Deletions made with the sign-in alone (no proof), as a stolen session or the service would.
    const hlc = `${String(Date.now() + 60_000).padStart(15, "0")}-0000-${A.svc.account.session!.deviceId}`;
    await A.svc.client.json("POST", "/v1/sync/push", { auth: true, body: { ops: Object.keys(A.shell.model.tabs).map((id) => ({ collection: "tabs", id, hlc, data: null })) } });
    await B.svc.sync.syncNow();
    assert.equal(B.svc.sync.getStatus().heldDeletes, 30);
    assert.equal(Object.keys(B.shell.model.tabs).length, 30, "nothing is deleted before the answer");
    B.svc.sync.answerHeldDeletes(false);
    await B.svc.sync.syncNow();
    assert.equal(B.svc.sync.getStatus().heldDeletes, 0);
    const kept = await B.svc.client.json<{ records: { collection: string; data: unknown }[] }>("GET", "/v1/sync/pull?cursor=0&limit=200", { auth: true });
    assert.equal(kept.records.filter((r) => r.collection === "tabs" && r.data !== null).length, 30, "kept here: put back everywhere");

    // A starts over; B signs in again and is offered another key than the one it held.
    await A.svc.vault.resetSync(address);
    A.svc.sync.accountChanged();
    await A.svc.sync.syncNow();
    await A.svc.vault.createVault(true);
    await B.svc.sync.syncNow(); // its session was signed out by the reset
    B.svc.sync.accountChanged();
    await sign(B);
    B.svc.sync.accountChanged();
    await B.svc.sync.syncNow();
    await approve(A, B);
    assert.equal(B.svc.vault.phase, "changed");
    assert.equal(B.svc.vault.keyring, null);
    assert.equal(B.svc.sync.getStatus().state, "locked");
    B.svc.vault.acceptNewKey();
    await B.svc.sync.syncNow();
    assert.equal(B.svc.vault.phase, "ready");
  } finally {
    A.svc.dispose();
    B.svc.dispose();
  }
});
