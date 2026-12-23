/** Melon version ordering, signed release lookups from the update feed, and verified runtime downloads. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = publicKey.export({ type: "spki", format: "der" });
process.env.MELON_RELEASE_PUBKEY = der.subarray(der.length - 32).toString("base64url");
const { compareVersions, downloadRuntime, isReleaseVersion, latestRuntime, melonPart, releasedRuntime } = await import(
  "../src/remote/releases.js"
);

const body = Buffer.from("pretend this is a tarball");
const sha = createHash("sha256").update(body).digest("hex");
const sign = (v: string, os: string, arch: string, digest = sha) =>
  edSign(null, Buffer.from(`melon-service|${v}|${os}|${arch}|${digest}`), privateKey).toString("base64url");

let server: Server;
let base = "";
const served: Record<string, unknown> = {};

before(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/file.tgz") return void res.end(body);
    const hit = served[`${u.pathname}?${u.searchParams.get("os")}/${u.searchParams.get("arch")}`];
    if (!hit) return void res.writeHead(404).end("{}");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(hit));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MELON_UPDATE_URL = base;
});
after(() => server.close());

test("only https and this machine's own loopback make a feed or download address", async () => {
  const { isSecureFeedUrl } = await import("../src/remote/updater.js");
  for (const ok of ["https://melon.surf/x", "http://127.0.0.1:8098/a", "http://localhost", "http://localhost/a"]) assert.ok(isSecureFeedUrl(ok), ok);
  for (const no of ["http://localhost.example.com/a", "http://127.0.0.1.example.com", "http://localhost@example.com", "http://localhost:1@example.com", "http://example.com"]) {
    assert.equal(isSecureFeedUrl(no), false, no);
  }
});

test("Melon versions order by Chromium version, then suffix (none < a < z < aa)", () => {
  const sorted = ["156.0.8078.47-aa", "156.0.8078.47-b", "155.9.9999.99", "156.0.8078.47", "156.0.8078.47-a", "156.0.8078.48"];
  sorted.sort(compareVersions);
  assert.deepEqual(sorted, ["155.9.9999.99", "156.0.8078.47", "156.0.8078.47-a", "156.0.8078.47-b", "156.0.8078.47-aa", "156.0.8078.48"]);
  assert.equal(compareVersions("156.0.8078.47", "156.0.8078.47"), 0);
  assert.ok(compareVersions("0.0.0-dev", "156.0.8078.47") < 0, "a development version is older than any release");
  assert.ok(isReleaseVersion("156.0.8078.47-c"));
  assert.ok(!isReleaseVersion("0.0.0-dev") && !isReleaseVersion("156.0.8078.47-A") && !isReleaseVersion("156.0.8078.47-"));
});

test("MAJOR.MINOR.PATCH versions: only the Melon part counts, and every old-format version is older", () => {
  assert.ok(isReleaseVersion("0.9.0") && isReleaseVersion("158.0.8127.36-0.9.0") && isReleaseVersion("10.20.30"));
  assert.ok(!isReleaseVersion("0.9") && !isReleaseVersion("0.9.0.") && !isReleaseVersion("v0.9.0") && !isReleaseVersion("158.0.8127.36-0.9"));
  const sorted = ["0.10.0", "158.0.8127.36-b", "0.9.10", "1.0.0", "0.9.2", "156.0.8078.47-as", "0.9.0", "158.0.8127.36"];
  sorted.sort(compareVersions);
  assert.deepEqual(sorted, ["156.0.8078.47-as", "158.0.8127.36", "158.0.8127.36-b", "0.9.0", "0.9.2", "0.9.10", "0.10.0", "1.0.0"]);
  // The Chromium part of an app version is ignored, in both directions.
  assert.equal(compareVersions("157.0.1.1-0.9.3", "158.0.8127.36-0.9.3"), 0);
  assert.ok(compareVersions("157.0.1.1-0.9.4", "158.0.8127.36-0.9.3") > 0);
  assert.ok(compareVersions("158.0.8127.36-0.9.3", "0.9.4") < 0, "an app version compares with a server version by its Melon part");
  assert.ok(compareVersions("999.0.0.0-zzz", "0.0.1") < 0, "the newest old-format version is older than the first new one");
  assert.equal(melonPart("158.0.8127.36-0.9.1"), "0.9.1");
  assert.equal(melonPart("0.9.1"), "0.9.1");
  assert.equal(melonPart("158.0.8127.36-b"), null);
});

test("a released runtime is returned only with a valid release signature", async () => {
  const v = "156.0.8078.47-a";
  const entry = { version: v, url: `https://updates.melon.surf/melon-service/${v}/x.tgz`, size: body.length, sha256: sha };
  served[`/v1/updates/melon-service/${v}?linux/x64`] = { ...entry, sig: sign(v, "linux", "x64") };
  const r = await releasedRuntime(v, "linux", "x64");
  assert.equal(r?.version, v);
  assert.equal(r?.os, "linux");

  served[`/v1/updates/melon-service/${v}?linux/arm64`] = { ...entry, sig: sign(v, "linux", "x64") }; // signed for another arch
  await assert.rejects(() => releasedRuntime(v, "linux", "arm64"), /signature/);
  served[`/v1/updates/melon-service/${v}?darwin/arm64`] = { ...entry, sig: "" };
  await assert.rejects(() => releasedRuntime(v, "darwin", "arm64"), /incomplete/);
  served[`/v1/updates/melon-service/${v}?darwin/x64`] = { ...entry, url: "http://evil.example/x.tgz", sig: sign(v, "darwin", "x64") };
  await assert.rejects(() => releasedRuntime(v, "darwin", "x64"), /incomplete/, "only https downloads");

  // A validly signed release is still refused when it isn't the version asked for.
  served[`/v1/updates/melon-service/156.0.8078.48?linux/x64`] = { ...entry, sig: sign(v, "linux", "x64") };
  await assert.rejects(() => releasedRuntime("156.0.8078.48", "linux", "x64"));

  assert.equal(await releasedRuntime("156.0.8078.99", "linux", "x64"), null, "unreleased version");
  assert.equal(await releasedRuntime("0.0.0-dev", "linux", "x64"), null, "dev versions are never looked up");
});

test("latest lookups and verified downloads", async () => {
  const v = "156.0.8078.48";
  served[`/v1/updates/melon-service/latest?linux/x64`] = { version: v, url: `${base}/file.tgz`.replace("http:", "https:"), size: body.length, sha256: sha, sig: sign(v, "linux", "x64") };
  const r = await latestRuntime("linux", "x64");
  assert.equal(r?.version, v);
  const cache = mkdtempSync(join(tmpdir(), "melon-rel-"));
  const file = await downloadRuntime({ ...r!, url: `${base}/file.tgz` }, cache);
  assert.deepEqual(readFileSync(file), body);
  assert.equal(await downloadRuntime({ ...r!, url: `${base}/missing` }, cache), file, "a cached copy whose checksum holds is reused");
  await assert.rejects(
    () => downloadRuntime({ ...r!, version: "156.0.8078.49", sha256: "0".repeat(64), url: `${base}/file.tgz` }, cache),
    /checksum/,
  );
});
