/**
 * History, extensions, passwords and the device directory between two Core "devices" on a LOCAL melon-cloud (test/support/
 * local-cloud.ts), plus the Mac record formats as fixtures (test/fixtures/sync-extras-vectors.json, checked by the Swift
 * tests too): ids, canonical text, the password digest kept on disk, and a record the Mac sealed that opens here.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CloudService } from "../src/cloud/service.js";
import { historyToWrite, passwordNaturalKey, profileOfRecord, recordIdFor, storedForm } from "../src/cloud/extras.js";
import type { ExtraCollection, RecordData, RemoteChange, SyncHost, SyncSnapshot } from "../src/cloud/host.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { openRecord, sealRecord, type Keyring } from "../src/secure/vault.js";
import { canon } from "../src/secure/session.js";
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

type Extra = Record<ExtraCollection, Record<string, RecordData>>;
/** A shell with a Space, and the four extras as its browser holds them (natural keys). */
class Shell implements SyncHost {
  extras: Extra = { history: {}, extensions: {}, passwords: {}, prefs: {} };
  /** Collections the shell hasn't read yet (left out of the snapshot). */
  unread = new Set<ExtraCollection>();
  excludedProfiles: string[] = [];
  applied: RemoteChange[] = [];
  /** Changes the shell can't take in (a profile that isn't loaded here): acknowledged, never held. */
  skip: (c: RemoteChange) => boolean = () => false;
  service!: CloudService;
  applyRemote(changes: RemoteChange[]): void {
    for (const c of changes) {
      if (c.collection === "spaces" || c.collection === "folders" || c.collection === "tabs" || c.collection === "tooltabs" || c.collection === "splits") continue;
      this.applied.push(c);
      if (this.skip(c)) continue;
      const col = c.collection;
      const d = c.data ?? c.previous ?? null;
      const nk = !d ? undefined : col === "history" ? (d.url as string) : col === "extensions" ? `${d.profileId}:${d.extId}` : col === "passwords" ? passwordNaturalKey(d.profileId as string, d.origin as string, d.username as string) : (d.key as string);
      if (c.data && nk) this.extras[col][nk] = c.data;
      else if (!c.data) {
        assert.ok(col === "history" || col === "prefs" || c.previous, "a deleted extension or password says which one it was");
        if (nk) delete this.extras[col][nk];
      }
    }
    setImmediate(() => {
      this.service.sync.ack(changes);
      this.push();
    });
  }
  idOf(col: ExtraCollection, nk: string): string {
    return recordIdFor(this.service.vault.keyring!, col, nk);
  }
  push(): void {
    const snap: SyncSnapshot = { ready: true, spaces: { s1: { name: "Work", order: 1 } }, excludedProfiles: this.excludedProfiles };
    for (const col of Object.keys(this.extras) as ExtraCollection[]) if (!this.unread.has(col)) snap[col] = structuredClone(this.extras[col]);
    this.service.sync.setSnapshot(snap);
  }
}
interface Device {
  home: string;
  shell: Shell;
  svc: CloudService;
}

let cloud: LocalCloud | null = null;
const homes: string[] = [];
const email = `extras-${Date.now()}@example.com`;
const now = () => Math.floor(Date.now() / 1000);

function boot(home?: string): Device {
  home ??= mkdtempSync(join(tmpdir(), "melon-core-extras-"));
  homes.push(home);
  const shell = new Shell();
  const identity = loadOrCreateDevice(home, "Test device");
  const svc = new CloudService({
    home,
    host: shell,
    identity: () => identity,
    client: { config: () => ({ baseUrl: cloud!.base, build: { version: cloud!.version, key: cloud!.buildKey }, appName: "Melon" }), timeoutMs: 3000 },
    profile: () => ({ name: `Device ${home!.slice(-4)}`, platform: "test" }),
    sync: { debounceMs: 30, pollMs: 60_000, retryMs: 50 },
  });
  shell.service = svc;
  return { home, shell, svc };
}
const round = async (...ds: Device[]) => {
  for (const d of ds) {
    d.shell.push();
    await d.svc.sync.syncNow();
  }
};

before(async () => {
  cloud = await startLocalCloud();
});
after(async () => {
  await cloud?.close();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

test("history, extensions, passwords and the device directory sync between two devices, sealed", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const A = boot();
  const B = boot();
  B.shell.skip = (c) => c.collection === "extensions" && c.data?.profileId === "work";
  for (const d of [A, B]) {
    await d.svc.account.start(email);
    await d.svc.account.verify(cloud.codeFor(email));
  }
  await A.svc.sync.syncNow();
  A.svc.vault.prepareSetup();
  await A.svc.vault.createVault(true);
  await B.svc.sync.syncNow();
  await until(async () => (A.svc.vault.recheck(), await A.svc.sync.syncNow(), A.svc.vault.requests.length > 0), "A to see B's request");
  await A.svc.vault.approve(A.svc.vault.requests[0]!.deviceId);
  await until(async () => (B.svc.vault.recheck(), await B.svc.sync.syncNow(), B.svc.vault.phase === "ready"), "B to get the key");

  // ── A: a few visits, two extensions, two passwords (one "never save"), its device record ──
  const t0 = now();
  A.shell.extras.history = {
    "https://secret.example/a": { url: "https://secret.example/a", title: "Secret A", date: t0 - 60, visits: 3 },
    "https://old.example/": { url: "https://old.example/", title: "Too old", date: t0 - 40 * 86_400 },
  };
  A.shell.extras.extensions = {
    "default:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": { profileId: "default", extId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Ext A" },
    "work:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb": { profileId: "work", extId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "Ext B" },
  };
  const pw1 = { profileId: "default", origin: "https://bank.example/", username: "me", password: "hunter2-secret", blocked: false };
  A.shell.extras.passwords = {
    [passwordNaturalKey("default", pw1.origin, "me")]: pw1,
    [passwordNaturalKey("default", "https://never.example/", "")]: { profileId: "default", origin: "https://never.example/", username: "", password: "", blocked: true },
  };
  const devA = { key: `melon.device/${A.svc.account.session!.deviceId}`, deviceId: A.svc.account.session!.deviceId, name: "A's computer", serverId: "ms2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", home: "/home/a", platform: "linux" };
  A.shell.extras.prefs = { [devA.key]: devA };
  await round(A);

  // What the service holds is sealed (no URL, no password, no extension name) under opaque ids.
  const raw = await A.svc.client.json<{ records: { collection: string; id: string; data: { v: number } }[] }>("GET", "/v1/sync/pull?cursor=0&limit=100", { auth: true });
  const col = (c: string) => raw.records.filter((r) => r.collection === c);
  assert.equal(col("history").length, 1, "a visit older than the window isn't sent");
  assert.equal(col("extensions").length, 2);
  assert.equal(col("passwords").length, 2);
  assert.equal(col("prefs").length, 1);
  const text = JSON.stringify(raw);
  for (const secret of ["secret.example", "hunter2", "bank.example", "Ext A", "ms2_aaaa", "default:aaaa"]) assert.ok(!text.includes(secret), `${secret} never reaches the service in the clear`);
  assert.ok(col("passwords").every((r) => r.data.v === 2 && /^[A-Za-z0-9_-]{32}$/.test(r.id)));
  // The sync state on disk keeps no password.
  const state = readFileSync(join(A.home, "cloud", "state.json"), "utf8");
  assert.ok(!state.includes("hunter2"), "the password isn't in the sync state on disk");
  assert.ok(state.includes("pwd"), "…a digest stands in so a change is noticed");

  // ── B takes everything in ──
  await B.svc.sync.syncNow();
  await until(() => B.shell.applied.length >= 6, "B to receive the extras");
  const got = (c: ExtraCollection) => B.shell.applied.filter((x) => x.collection === c && x.data);
  assert.equal(got("history").length, 1);
  assert.deepEqual(got("history")[0]!.data, { url: "https://secret.example/a", title: "Secret A", date: t0 - 60, visits: 3 });
  assert.equal(got("extensions").length, 2);
  assert.deepEqual(got("passwords").map((x) => x.data!.password).sort(), ["", "hunter2-secret"]);
  assert.equal(got("passwords").find((x) => x.data!.blocked)!.data!.blocked, true);
  assert.deepEqual(got("prefs")[0]!.data, devA);
  assert.equal(B.svc.sync.directory().length, 1, "B sees A in the device directory");
  assert.equal(B.svc.sync.directory()[0]!.serverId, devA.serverId);
  assert.ok(!readFileSync(join(B.home, "cloud", "state.json"), "utf8").includes("hunter2"), "a pending password waits sealed on disk too");

  // ── B settles: nothing is pushed back (no ping-pong), even though B stores history differently ──
  B.shell.extras.history["https://secret.example/a"] = { url: "https://secret.example/a", title: "Secret A", date: t0 - 60, visits: 1 };
  await round(B);
  await round(A);
  await round(B);
  const idle = async (d: Device) => {
    const s = JSON.parse(readFileSync(join(d.home, "cloud", "state.json"), "utf8")) as { cursor: number; outbox: object; clockMs: number; clockCounter: number };
    return JSON.stringify([s.outbox, s.clockMs, s.clockCounter]);
  };
  const before = [await idle(A), await idle(B)];
  for (let i = 0; i < 3; i++) await round(A, B);
  assert.deepEqual([await idle(A), await idle(B)], before, "idle rounds change nothing: no push-back loop");

  // ── a newer visit on B reaches A; an older one doesn't overwrite ──
  B.shell.extras.history["https://secret.example/a"] = { url: "https://secret.example/a", title: "Secret A v2", date: t0 + 5, visits: 1 };
  await round(B);
  await until(async () => (await round(A), A.shell.extras.history["https://secret.example/a"]?.title === "Secret A v2"), "A to take the newer visit");
  assert.equal(A.shell.extras.history["https://secret.example/a"]!.visits, 3, "the larger visit count is kept");

  // ── a password changed on B reaches A; a removal propagates only from a device that had it ──
  const nk = passwordNaturalKey("default", pw1.origin, "me");
  B.shell.extras.passwords[nk] = { ...pw1, password: "new-password" };
  await round(B);
  await until(async () => (await round(A), A.shell.extras.passwords[nk]?.password === "new-password"), "A to take the new password");
  delete A.shell.extras.passwords[nk];
  await round(A);
  await until(async () => (await round(B), !B.shell.extras.passwords[nk]), "B to lose the removed password");
  // An extension on a profile the device never loaded isn't a removal: B has the `work:` record but never had it installed.
  assert.ok(!B.shell.extras.extensions["work:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]);
  await round(B);
  await round(A);
  assert.ok(A.shell.extras.extensions["work:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"], "no deletion from a device that never had it");
  // …but one removed on the device that had it is.
  delete A.shell.extras.extensions["default:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"];
  await round(A);
  await until(async () => (await round(B), !B.shell.extras.extensions["default:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]), "B to lose the extension");

  // ── a collection the shell hasn't read yet (or a profile opted out) is never read as deleted ──
  A.shell.unread.add("passwords");
  A.shell.extras.passwords = {};
  await round(A);
  await round(B);
  assert.ok(B.shell.extras.passwords[passwordNaturalKey("default", "https://never.example/", "")], "an unread collection isn't a deletion");
  A.shell.unread.delete("passwords");
  A.shell.extras.passwords = structuredClone(B.shell.extras.passwords);
  A.shell.excludedProfiles = ["default"];
  delete A.shell.extras.passwords[passwordNaturalKey("default", "https://never.example/", "")];
  await round(A);
  await round(B);
  assert.ok(B.shell.extras.passwords[passwordNaturalKey("default", "https://never.example/", "")], "an opted-out profile leaves quietly");
});

test("an extension removed and then installed again on the same device syncs again", { timeout: 120_000 }, async (t) => {
  if (!cloud) return t.skip("no local melon-cloud (set MELON_CLOUD_DIR)");
  const mail = `extras-again-${Date.now()}@example.com`;
  const A = boot();
  const B = boot();
  for (const d of [A, B]) {
    await d.svc.account.start(mail);
    await d.svc.account.verify(cloud.codeFor(mail));
  }
  await A.svc.sync.syncNow();
  A.svc.vault.prepareSetup();
  await A.svc.vault.createVault(true);
  await B.svc.sync.syncNow();
  await until(async () => (A.svc.vault.recheck(), await A.svc.sync.syncNow(), A.svc.vault.requests.length > 0), "A to see B's request");
  await A.svc.vault.approve(A.svc.vault.requests[0]!.deviceId);
  await until(async () => (B.svc.vault.recheck(), await B.svc.sync.syncNow(), B.svc.vault.phase === "ready"), "B to get the key");
  const key = "default:cccccccccccccccccccccccccccccccc";
  const ext = { profileId: "default", extId: "cccccccccccccccccccccccccccccccc", name: "Ext C" };
  A.shell.extras.extensions = { [key]: ext };
  await round(A);
  await until(async () => (await round(B), !!B.shell.extras.extensions[key]), "B to install it");
  await round(B); // B has it in its own snapshot now (it is something this device had)
  // B takes it out (the person removed it from the review card): a deletion A follows.
  delete B.shell.extras.extensions[key];
  await round(B);
  await until(async () => (await round(A), !A.shell.extras.extensions[key]), "A to drop it");
  // The person installs it again on B, and then on A: each device writes it anew over the old deletion.
  B.shell.extras.extensions[key] = ext;
  await round(B);
  await round(A);
  await round(B);
  await until(async () => (await round(A), !!A.shell.extras.extensions[key]), "A to get it back");
  await round(A);
  // And a device that had it taken away, then put it back by hand, publishes it again.
  delete A.shell.extras.extensions[key];
  await round(A);
  await until(async () => (await round(B), !B.shell.extras.extensions[key]), "B to follow the removal");
  A.shell.extras.extensions[key] = ext;
  await round(A);
  await until(async () => (await round(B), !!B.shell.extras.extensions[key]), "B to get it back from A");
  await round(B);
  // A removal that arrives from the other device, then the person installs it again here: that is a new change to publish
  // (the guard that stops a change bouncing back must not outlive the copy it was guarding).
  delete A.shell.extras.extensions[key];
  await round(A);
  await until(async () => (await round(B), !B.shell.extras.extensions[key]), "B to follow A's removal");
  B.shell.extras.extensions[key] = ext;
  await round(B);
  await until(async () => (await round(A), !!A.shell.extras.extensions[key]), "A to get B's new install");
});

/** MELON_WRITE_EXTRAS_VECTORS=1 writes the fixture from the vault vectors' keyring (the Swift tests then open it with the Mac code). */
function writeVectors(file: string): void {
  const keyring = (JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "vault-vectors.json"), "utf8")) as { keyring: Keyring }).keyring;
  const recs: [ExtraCollection, string, RecordData][] = [
    ["history", "https://example.com/a?b=c", { url: "https://example.com/a?b=c", title: "Example – ünïcode ✓", date: 1_780_000_000, visits: 3 }],
    ["extensions", "default:abcdefghijklmnopabcdefghijklmnop", { profileId: "default", extId: "abcdefghijklmnopabcdefghijklmnop", name: "Some Extension" }],
    ["passwords", passwordNaturalKey("default", "https://example.com", "me@example.com"), { profileId: "default", origin: "https://example.com", username: "me@example.com", password: "p\"w/\\é", blocked: false }],
    ["passwords", passwordNaturalKey("work", "https://never.example", ""), { profileId: "work", origin: "https://never.example", username: "", password: "", blocked: true }],
    ["prefs", "melon.device/dev_mac", { key: "melon.device/dev_mac", deviceId: "dev_mac", name: "Alice’s MacBook Pro", serverId: "ms2_vectorsvectorsvectorsvectors", home: "/Users/alice", platform: "mac" }],
  ];
  const ids = recs.map(([collection, naturalKey]) => ({ collection, naturalKey, id: recordIdFor(keyring, collection, naturalKey) }));
  const sealed = recs.map(([collection, nk, data], i) => {
    const id = ids[i]!.id;
    return { collection, id, canonical: canon(data), record: sealRecord(keyring, collection, id, data, Buffer.alloc(12, 20 + i)) };
  });
  const storedForms = recs.filter(([c]) => c === "passwords").map(([c, , data]) => ({ data: canon(data), stored: storedForm(keyring, c, canon(data))! }));
  writeFileSync(file, JSON.stringify({ note: "Generated by core/test/cloud-extras.test.ts (MELON_WRITE_EXTRAS_VECTORS=1) from the keyring of vault-vectors.json. Fixed nonces: the Swift code must open every record and produce the same ids, canonical text and password digests.", keyring, ids, storedForms, sealed }, null, 2) + "\n");
}

test("Mac-written records: ids, canonical text, password digest and sealed records match the fixtures", () => {
  if (process.env.MELON_WRITE_EXTRAS_VECTORS === "1") writeVectors(join(import.meta.dirname, "fixtures", "sync-extras-vectors.json"));
  const v = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "sync-extras-vectors.json"), "utf8")) as {
    keyring: Keyring;
    ids: { collection: ExtraCollection; naturalKey: string; id: string }[];
    storedForms: { data: string; stored: string }[];
    sealed: { collection: ExtraCollection; id: string; canonical: string; record: { v: 2; e: number; n: string; c: string } }[];
  };
  for (const o of v.ids) assert.equal(recordIdFor(v.keyring, o.collection, o.naturalKey), o.id, `${o.collection} id of ${JSON.stringify(o.naturalKey)}`);
  for (const o of v.storedForms) assert.equal(storedForm(v.keyring, "passwords", o.data), o.stored);
  for (const o of v.sealed) {
    const plain = openRecord(v.keyring, o.collection, o.id, o.record);
    assert.ok(plain, `a ${o.collection} record sealed by the Mac opens`);
    assert.equal(canon(plain), o.canonical, "same canonical text");
    // Sealed here with the same nonce: byte for byte what the Mac sealed.
    assert.deepEqual(sealRecord(v.keyring, o.collection, o.id, plain, Buffer.from(o.record.n, "base64url")), o.record);
  }
});

test("a visit is only written when it is newer than what the account has", () => {
  const agreed = { url: "https://a/", title: "A", date: 100, visits: 4 };
  assert.deepEqual(historyToWrite({ url: "https://a/", title: "A!", date: 100, visits: 1 }, agreed), agreed);
  assert.deepEqual(historyToWrite({ url: "https://a/", title: "A!", date: 90 }, agreed), agreed);
  assert.deepEqual(historyToWrite({ url: "https://a/", title: "A!", date: 101, visits: 2 }, agreed), { url: "https://a/", title: "A!", date: 101, visits: 4 });
  assert.deepEqual(historyToWrite({ url: "https://b/", title: "B", date: 7.9 }, null), { url: "https://b/", title: "B", date: 7 });
  assert.equal(historyToWrite({ title: "no url", date: 1 }, null), null);
});

test("a visit keeps its profile, so a Space excluded from the sync excludes its history too", () => {
  const rec = historyToWrite({ profileId: "work", url: "https://a/", title: "A", date: 5 }, null);
  assert.deepEqual(rec, { profileId: "work", url: "https://a/", title: "A", date: 5 });
  assert.equal(profileOfRecord("history", rec), "work");
  assert.equal(profileOfRecord("history", { url: "https://a/", date: 5 }), undefined);
});
