/**
 * Melon Cloud's announcements and reports for the Windows shell (cloud/messages.ts, cloud/feedback.ts): the pinned-key
 * signature check, freshness and ordering, the offline cache, the counters, and the report payloads (the macOS app's).
 * No network: a fake fetch. Run with a clean environment (`env -i`), as every Core test.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { EventBus } from "../src/bus.js";
import { CloudClient } from "../src/cloud/client.js";
import type { CloudConfig } from "../src/cloud/config.js";
import { CloudFeedback, lastCrashInfo, recentLog, scrub } from "../src/cloud/feedback.js";
import { CloudMessages, MAX_AGE_MS, pinnedKey, verifyEnvelope } from "../src/cloud/messages.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { cloudModule } from "../src/modules/cloud.js";
import { SpaceStore } from "../src/store/spaceStore.js";

delete process.env.MELON_SOCK;
delete process.env.MELON_SECRET_KEY;
delete process.env.MELON_CLOUD_PUBKEY;
const tmp = () => mkdtempSync(join(tmpdir(), "melon-cloud-msg-"));
const CFG: CloudConfig = { baseUrl: "https://cloud.example", build: { version: "158.0.1-a", key: "k".repeat(40) }, appName: "Melon" };

function keys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "jwk" }).x!;
  return { privateKey, pub: Buffer.from(raw, "base64url").toString("base64") };
}
function envelope(privateKey: KeyObject, payload: unknown) {
  const bytes = Buffer.from(JSON.stringify(payload));
  return { kid: "k1", payload: bytes.toString("base64url"), sig: sign(null, bytes, privateKey).toString("base64url") };
}

type Req = { url: string; method: string; body?: unknown; headers: Record<string, string> };
function fakeFetch(answer: (r: Req) => Response | Promise<Response>) {
  const seen: Req[] = [];
  const f = (async (url: URL | string, init: RequestInit = {}) => {
    const r: Req = { url: String(url), method: init.method ?? "GET", headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(r);
    return answer(r);
  }) as typeof fetch;
  return { f, seen };
}

test("announcements: only signed by the pinned key, fresh and newer than the last; cached for offline", async () => {
  const home = tmp();
  try {
    const { privateKey, pub } = keys();
    const other = keys();
    let now = Date.now();
    let next: unknown = envelope(privateKey, { issuedAt: now - 1000, messages: [{ id: "m1", rev: 1, title: "Hello" }] });
    const net = fakeFetch(() => new Response(JSON.stringify(next)));
    const client = new CloudClient({ config: () => CFG, fetch: net.f });

    // Without the pinned key nothing is fetched or shown.
    assert.deepEqual(await new CloudMessages(client, { home, publicKey: () => undefined }).list(), { messages: [] });
    assert.equal(net.seen.length, 0);
    assert.equal(pinnedKey("short"), null);

    const m = new CloudMessages(client, { home, publicKey: () => pub, now: () => now });
    assert.deepEqual((await m.list({ locale: "fr-FR" })).messages.map((x) => x.id), ["m1"]);
    const asked = new URL(net.seen[0]!.url);
    assert.equal(asked.pathname, "/v1/messages");
    assert.equal(asked.searchParams.get("app"), "windows");
    assert.equal(asked.searchParams.get("version"), "158.0.1-a");
    assert.equal(asked.searchParams.get("channel"), "stable");
    assert.equal(asked.searchParams.get("locale"), "fr-FR");
    assert.ok(net.seen[0]!.headers["x-melon-signature"], "the request carries the build proof");
    assert.ok(readFileSync(join(home, "cloud", "messages.json"), "utf8").includes("payload"), "the envelope is cached");

    // Asked again soon: the service isn't.
    await m.list();
    assert.equal(net.seen.length, 1);

    // A forged, a stale and an older payload are each refused; the last good set stays.
    now += 10 * 60_000;
    next = envelope(other.privateKey, { issuedAt: now, messages: [{ id: "forged" }] });
    assert.deepEqual((await m.list()).messages.map((x) => x.id), ["m1"]);
    now += 10 * 60_000;
    next = envelope(privateKey, { issuedAt: now - MAX_AGE_MS - 1, messages: [{ id: "stale" }] });
    assert.deepEqual((await m.list()).messages.map((x) => x.id), ["m1"]);
    now += 10 * 60_000;
    next = envelope(privateKey, { issuedAt: now - 60 * 60_000, messages: [{ id: "older" }] });
    assert.deepEqual((await m.list()).messages.map((x) => x.id), ["m1"]);
    now += 10 * 60_000;
    next = { payload: "x", sig: "y" };
    assert.deepEqual((await m.list()).messages.map((x) => x.id), ["m1"]);
    now += 10 * 60_000;
    next = envelope(privateKey, { issuedAt: now, messages: [{ id: "m2" }, { nope: true }] });
    assert.deepEqual((await m.list()).messages.map((x) => x.id), ["m2"], "a newer signed set replaces it; entries without an id are dropped");

    // Offline after a restart: the cached set (still verified).
    const offline = new CloudClient({ config: () => CFG, fetch: (async () => { throw new TypeError("offline"); }) as typeof fetch });
    assert.deepEqual((await new CloudMessages(offline, { home, publicKey: () => pub, now: () => now }).list()).messages.map((x) => x.id), ["m2"]);
    // A tampered cache is not trusted.
    const cached = JSON.parse(readFileSync(join(home, "cloud", "messages.json"), "utf8"));
    cached.payload = Buffer.from(JSON.stringify({ issuedAt: now, messages: [{ id: "evil" }] })).toString("base64url");
    writeFileSync(join(home, "cloud", "messages.json"), JSON.stringify(cached));
    assert.deepEqual((await new CloudMessages(offline, { home, publicKey: () => pub, now: () => now }).list()).messages, []);
    assert.equal(verifyEnvelope(cached, pinnedKey(pub)!), null);

    // Counters: the known events only, to the message's path.
    const ev = fakeFetch(() => new Response(null, { status: 204 }));
    const em = new CloudMessages(new CloudClient({ config: () => CFG, fetch: ev.f }), { home, publicKey: () => pub });
    assert.deepEqual(await em.event("m 2", "shown"), { ok: true });
    assert.equal(new URL(ev.seen[0]!.url).pathname, "/v1/messages/m%202/events");
    assert.deepEqual(ev.seen[0]!.body, { event: "shown" });
    assert.deepEqual(await em.event("m2", "hacked"), { ok: false });
    assert.equal(ev.seen.length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("reports: the Mac's payloads, signed in when there is a session, scrubbed log, crash reports deduplicated", async () => {
  const dir = tmp();
  try {
    const log = join(dir, "core.log");
    writeFileSync(log, [...Array.from({ length: 700 }, (_, i) => `line ${i}`), "opened https://secret.example/x for me@mail.com in C:\\Users\\alice\\x"].join("\n"));
    const net = fakeFetch(() => new Response(JSON.stringify({ id: "R-0042" })));
    const client = new CloudClient({ config: () => CFG, fetch: net.f });
    client.tokenProvider = async () => "tok";
    let signedIn = true;
    const fb = new CloudFeedback(client, { signedIn: () => signedIn, logFile: () => log });

    const png = `data:image/png;base64,${Buffer.from("png").toString("base64")}`;
    assert.deepEqual(await fb.submit({ kind: "bug", comment: " It broke ", email: "a@b.co", screenshot: png, includeLog: true, locale: "en-US" }), { id: "R-0042" });
    const r = net.seen[0]!;
    assert.equal(r.method, "POST");
    assert.equal(new URL(r.url).pathname, "/v1/feedback");
    assert.equal(r.headers.authorization, "Bearer tok");
    const body = r.body as Record<string, any>;
    assert.equal(body.kind, "bug");
    assert.equal(body.source, "user");
    assert.equal(body.comment, "It broke");
    assert.equal(body.email, "a@b.co");
    assert.equal(body.appVersion, "158.0.1-a");
    assert.equal(body.locale, "en-US");
    assert.equal(body.environment.build, "official");
    assert.deepEqual(body.attachments.map((a: any) => [a.kind, a.name, a.contentType]), [
      ["raster", "window.png", "image/png"],
      ["log", "Melon.log", "text/plain"],
    ]);
    const text = Buffer.from(body.attachments[1].base64, "base64").toString();
    assert.equal(text.split("\n").length, 600, "the last 600 lines");
    assert.ok(text.endsWith("opened <url> for <email> in ~\\x"), text.slice(-80));

    // Signed out: no token; no log option: no attachments; a feature request needs no attachment either.
    signedIn = false;
    await fb.submit({ kind: "feature", comment: "Dark mode", includeLog: false });
    assert.equal(net.seen[1]!.headers.authorization, undefined);
    assert.equal((net.seen[1]!.body as any).attachments, undefined);
    await assert.rejects(() => fb.submit({ kind: "spam", comment: "x" }), /kind/);
    await assert.rejects(() => fb.submit({ kind: "bug", comment: "  " }), /comment/);
    assert.equal(net.seen.length, 2);

    // A crash: never with the account, once a day for the same failure, at most five per run.
    signedIn = true;
    const crash = { source: "auto", title: "browser: EXC", errors: [{ kind: "crash", message: "EXC", stack: "a\nb", process: "browser", t: 1, count: 1 }], crashReport: { name: "c.dmp.json", base64: "e30=" } };
    assert.deepEqual(await fb.submit(crash), { id: "R-0042" });
    const c = net.seen[2]!;
    assert.equal(c.headers.authorization, undefined);
    assert.equal((c.body as any).kind, "error");
    assert.deepEqual((c.body as any).attachments, [{ kind: "log", name: "c.dmp.json", contentType: "application/json", base64: "e30=" }]);
    assert.deepEqual(await fb.submit(crash), { id: "", skipped: true });
    for (let i = 0; i < 6; i++) await fb.submit({ ...crash, errors: [{ ...crash.errors[0], stack: `s${i}` }] });
    assert.equal(net.seen.length, 3 + 4, "five automatic reports in a run");

    // Not configured: a clear refusal, no network.
    const off = new CloudFeedback(new CloudClient({ config: () => null, fetch: net.f }), { signedIn: () => false });
    await assert.rejects(() => off.submit({ kind: "bug", comment: "x" }), /isn't set up/);
    assert.equal(scrub("see /Users/bob/x and /home/eve/y"), "see ~/x and ~/y");
    assert.equal(
      scrub("melon://editor/?p=a ssh root@10.0.0.7 then bob@build-box to 192.168.1.20:22 and fe80::1ff:fe23:4567 at nas.local, api.example.com /Volumes/My Disk/proj"),
      "<url> ssh <email> then <email> to <ip>:22 and <ip> at <host>, <host> /Volumes/<volume>/proj",
    );
    const kept = "Melon 1.0.19 Chromium 159.0.7390.54 at 12:34:56 on 127.0.0.1 in base::debug::Stack() index.ts Melon.app @melon/rpc-protocol pkg@1.2.3";
    assert.equal(scrub(kept), kept);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the report's log includes the run before the last restart", () => {
  const dir = tmp();
  try {
    const log = join(dir, "core.log");
    assert.equal(recentLog(log), null);
    writeFileSync(`${log}.1`, "the crash");
    writeFileSync(log, "started again");
    assert.equal(recentLog(log), "the crash\n--- restart ---\nstarted again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports carry the last crash's note, and its minidump only when asked", async () => {
  const dir = tmp();
  const saved = { dir: process.env.MELON_CRASH_DIR, dumps: process.env.MELON_CRASH_DUMPS };
  try {
    const now = Date.now();
    const dumps = join(dir, "Crashpad");
    mkdirSync(join(dumps, "reports"), { recursive: true });
    const name = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.dmp";
    writeFileSync(join(dumps, "reports", name), Buffer.alloc(50_000, 7));
    writeFileSync(join(dir, "melon-last-crash.json"), JSON.stringify({ id: "win-1", process: "Melon", message: "Exception 0xC0000005 at chrome.dll+0x1", stack: "Exception 0xC0000005 at chrome.dll+0x1\n  at chrome.dll+0x2", time: now - 60_000, dump: name }));
    process.env.MELON_CRASH_DIR = dir;
    process.env.MELON_CRASH_DUMPS = dumps;
    const info = lastCrashInfo(now);
    assert.equal(info?.time, now - 60_000);
    assert.equal(info?.dumpBytes, 50_000);

    const net = fakeFetch(() => new Response(JSON.stringify({ id: "R-1" })));
    const fb = new CloudFeedback(new CloudClient({ config: () => CFG, fetch: net.f }), { signedIn: () => false });
    await fb.submit({ kind: "bug", comment: "x", includeLog: true });
    const a1 = (net.seen[0]!.body as any).attachments as any[];
    assert.deepEqual(a1.map((a) => [a.kind, a.name]), [["state", "crash.json"]], "the note goes with the log option, the dump does not");
    assert.match(Buffer.from(a1[0].base64, "base64").toString(), /chrome\.dll\+0x2/);

    await fb.submit({ kind: "bug", comment: "x", includeLog: false, includeCrashDump: true });
    const a2 = (net.seen[1]!.body as any).attachments as any[];
    assert.deepEqual(a2.map((a) => [a.kind, a.name, a.contentType]), [["other", "crash.dmp.gz", "application/gzip"]]);
    assert.ok(gunzipSync(Buffer.from(a2[0].base64, "base64")).equals(Buffer.alloc(50_000, 7)));

    // A note older than a day, or a dump name that is a path, gives nothing.
    assert.equal(lastCrashInfo(now + 86_400_000), null);
    writeFileSync(join(dir, "melon-last-crash.json"), JSON.stringify({ id: "x", message: "m", time: now, dump: "../../etc/passwd" }));
    assert.deepEqual(lastCrashInfo(now), { time: now });
    await fb.submit({ kind: "bug", comment: "x", includeLog: false, includeCrashDump: true });
    assert.equal((net.seen[2]!.body as any).attachments, undefined);
  } finally {
    for (const [k, v] of [["MELON_CRASH_DIR", saved.dir], ["MELON_CRASH_DUMPS", saved.dumps]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the cloud module answers cloud.messages, cloud.messages.event and cloud.feedback", async () => {
  const home = tmp();
  try {
    const { privateKey, pub } = keys();
    const net = fakeFetch((r) =>
      new URL(r.url).pathname === "/v1/messages"
        ? new Response(JSON.stringify(envelope(privateKey, { issuedAt: Date.now(), messages: [{ id: "n1", title: "Hi" }] })))
        : new Response(JSON.stringify({ id: "R-1" })),
    );
    const config = loadConfig({ ...process.env, MELON_HOME: home });
    const ctx = createContext(config, new EventBus(), new SpaceStore(config));
    const m = cloudModule(ctx, { publicKey: () => pub, service: { client: { config: () => CFG, fetch: net.f } } });
    const h = m.handlers as unknown as Record<string, (p: unknown) => Promise<any>>;
    assert.deepEqual((await h["cloud.messages"]!({ app: "windows" })).messages.map((x: any) => x.id), ["n1"]);
    assert.deepEqual(await h["cloud.messages.event"]!({ id: "n1", event: "clicked" }), { ok: true });
    assert.deepEqual(await h["cloud.feedback"]!({ kind: "feedback", comment: "[After a day with Melon] nice" }), { id: "R-1" });
    m.dispose?.();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
