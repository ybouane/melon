/** macOS privacy (TCC) refusals on a Mac that serves other devices: which paths count, and the error devices get. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { RpcError } from "@melon/rpc-protocol";
import {
  DenialThrottle,
  classifyProtectedPath,
  isPrivacyRefusal,
  privacyDenial,
  refusedPath,
} from "../src/remote/privacy.js";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildModules, Router } from "../src/router.js";
import { SpaceStore } from "../src/store/spaceStore.js";
import { RemoteRuntime } from "../src/remote/runtime.js";
import { loadOrCreateDevice } from "../src/remote/device.js";
import { EnvironmentClient } from "../src/remote/connection.js";

const home = "/Users/me";
const eperm = (path?: string, message = "EPERM: operation not permitted, scandir"): NodeJS.ErrnoException =>
  Object.assign(new Error(path ? `${message} '${path}'` : message), { code: "EPERM", ...(path ? { path } : {}) });
const ctx = { home, macName: "Studio.local", app: "Melon" as const, platform: "darwin" as const };

test("classifyProtectedPath names the folders macOS asks about", () => {
  assert.equal(classifyProtectedPath("/Users/me/Downloads", home, "darwin")?.location, "downloads");
  assert.equal(classifyProtectedPath("/Users/me/Downloads/a/b.zip", home, "darwin")?.location, "downloads");
  assert.equal(classifyProtectedPath("/Users/me/Desktop/", home, "darwin")?.location, "desktop");
  assert.equal(classifyProtectedPath("/Users/me/Documents/repo", home, "darwin")?.location, "documents");
  assert.equal(classifyProtectedPath("/Users/me/Library/Mobile Documents/com~apple~CloudDocs/x", home, "darwin")?.location, "icloud");
  assert.equal(classifyProtectedPath("/Users/me/Library/Mail/V10", home, "darwin")?.location, "fullDisk");
  assert.equal(classifyProtectedPath("/Users/me/Library/Containers/com.other.app/Data", home, "darwin")?.location, "fullDisk");
  const vol = classifyProtectedPath("/Volumes/Backup/photos", home, "darwin");
  assert.equal(vol?.location, "volume");
  assert.equal(vol?.label, "the drive “Backup”");
});

test("classifyProtectedPath ignores unprotected places, look-alikes and other systems", () => {
  assert.equal(classifyProtectedPath("/Users/me/Projects/x", home, "darwin"), null);
  assert.equal(classifyProtectedPath("/Users/me/DownloadsOld/x", home, "darwin"), null);
  assert.equal(classifyProtectedPath("/Users/me/Library/Caches/x", home, "darwin"), null);
  assert.equal(classifyProtectedPath("relative/Downloads", home, "darwin"), null);
  assert.equal(classifyProtectedPath("/Users/me/Downloads", home, "linux"), null);
});

test("isPrivacyRefusal: EPERM and tools' 'Operation not permitted', never EACCES or ENOENT", () => {
  assert.equal(isPrivacyRefusal(eperm("/Users/me/Downloads")), true);
  assert.equal(isPrivacyRefusal(new Error("fatal: cannot open '/Users/me/Documents/r/.git/HEAD': Operation not permitted")), true);
  assert.equal(isPrivacyRefusal(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })), false);
  assert.equal(isPrivacyRefusal(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })), false);
  assert.equal(isPrivacyRefusal(new Error("something else")), false);
});

test("refusedPath: the error's path, one quoted in a message, else the Space folder", () => {
  assert.equal(refusedPath(eperm("/Users/me/Desktop/a"), home), "/Users/me/Desktop/a");
  assert.equal(refusedPath(new Error("ls: /Users/me/Downloads: Operation not permitted"), home), "/Users/me/Downloads");
  assert.equal(refusedPath(new Error("open '/Volumes/Backup/x': Operation not permitted"), home), "/Volumes/Backup/x");
  assert.equal(refusedPath(new Error("Operation not permitted"), home, "/Users/me/Documents/r"), "/Users/me/Documents/r");
  assert.equal(refusedPath(new Error("Operation not permitted"), home), null);
});

test("privacyDenial gives remote devices an error that says what to do on the Mac", () => {
  const d = privacyDenial(eperm("/Users/me/Downloads"), ctx);
  assert.ok(d);
  assert.ok(d.error instanceof RpcError);
  assert.equal(d.error.code, "permission_denied");
  assert.equal(d.error.retryable, false);
  assert.equal(
    d.error.message,
    "macOS on Studio needs to allow Melon to access the Downloads folder — approve it on that Mac or turn on Full Disk Access for Melon there.",
  );
  assert.deepEqual(d.error.details, {
    reason: "macos-privacy",
    location: "downloads",
    label: "the Downloads folder",
    mac: "Studio",
    path: "/Users/me/Downloads",
  });
});

test("privacyDenial: Full Disk Access places point to the switch; the service is named as such", () => {
  const d = privacyDenial(eperm("/Users/me/Library/Safari/Bookmarks.plist"), { ...ctx, app: "Melon Server" });
  assert.match(d!.error.message, /allow Melon Server to access Safari's data — turn on Full Disk Access for Melon Server on that Mac/);
});

test("privacyDenial uses the Space folder for a tool's error without a path", () => {
  const d = privacyDenial(new Error("git status failed: Operation not permitted"), { ...ctx, fallbackPath: "/Users/me/Documents/repo" });
  assert.equal(d?.hit.location, "documents");
});

test("privacyDenial leaves everything else alone", () => {
  assert.equal(privacyDenial(eperm("/Users/me/Projects/x"), ctx), null); // EPERM outside protected places
  assert.equal(privacyDenial(Object.assign(new Error("EACCES"), { code: "EACCES", path: "/Users/me/Downloads" }), ctx), null);
  assert.equal(privacyDenial(new RpcError("permission_denied", "path escapes Space folder"), ctx), null);
  assert.equal(privacyDenial(eperm("/Users/me/Downloads"), { ...ctx, platform: "linux" }), null);
});

test("DenialThrottle notifies once per place per interval", () => {
  const t = new DenialThrottle(1000);
  assert.equal(t.take("downloads", 0), true);
  assert.equal(t.take("downloads", 500), false);
  assert.equal(t.take("desktop", 500), true);
  assert.equal(t.take("downloads", 1500), true);
});

// ── End to end: a remote device's call that macOS refuses, over a real Noise session ─────────────────────────────────

test("a remote call refused by macOS reaches the device as a clear error and tells the Mac once", { skip: process.platform !== "darwin" }, async () => {
  const mhome = await mkdtemp(join(tmpdir(), "melon-tcc-"));
  const prevHome = process.env.MELON_HOME;
  process.env.MELON_HOME = mhome;
  delete process.env.MELON_SOCK;
  const bus = new EventBus();
  const config = loadConfig();
  const ctx = createContext(config, bus, new SpaceStore(config));
  await ctx.store.init();
  const runtime = new RemoteRuntime(ctx, "9.9.9-test");
  const router = new Router(buildModules(ctx, { runtime, client: null }));
  runtime.attachRouter(router);
  const s = await runtime.listen({ host: "127.0.0.1", port: 0 });
  await router.init();
  s.setReady();
  const events: { event: string; payload: unknown }[] = [];
  const unsub = bus.subscribe((event, payload) => void events.push({ event, payload }));
  // The handler as macOS makes it fail. Nothing touches the real Downloads folder (that could prompt on this Mac).
  const downloads = join(homedir(), "Downloads");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (router as any).handlers["fs.read"] = async () => {
    throw Object.assign(new Error(`EPERM: operation not permitted, open '${downloads}/a.txt'`), { code: "EPERM", path: `${downloads}/a.txt` });
  };
  const device = loadOrCreateDevice(await mkdtemp(join(tmpdir(), "melon-tccdev-")), "phone");
  const inv = runtime.authority.createInvitation({ preApproved: true, scopes: ["*"] as never, boundKey: device.publicKey, createdBy: "ssh-bootstrap" });
  const c = new EnvironmentClient({
    target: { baseUrl: `ws://127.0.0.1:${s.port}` },
    pin: { serverId: runtime.identity.serverId, edPub: runtime.identity.file.publicKey },
    device,
    invite: { id: inv.id, secret: inv.secret },
    connectTimeoutMs: 8000,
  });
  try {
    await c.connect();
    const sp = (await router.dispatch("spaces.create" as never, { name: "Home" } as never)) as { id: string };
    const fail = async () => {
      try {
        await c.call("fs.read", { spaceId: sp.id, path: "Downloads/a.txt" });
        return null;
      } catch (e) {
        return e as RpcError;
      }
    };
    const e1 = await fail();
    assert.equal(e1?.code, "permission_denied");
    assert.match(e1!.message, /^macOS on .+ needs to allow Melon to access the Downloads folder — approve it on that Mac or turn on Full Disk Access/);
    assert.equal(e1?.details?.location, "downloads");
    const e2 = await fail();
    assert.equal(e2?.code, "permission_denied");
    const notices = events.filter((e) => e.event === "privacy.denied");
    assert.equal(notices.length, 1, "one notice per place, however often the device retries");
    const n = notices[0]!.payload as { location: string; device: string; method: string; app: string };
    assert.equal(n.location, "downloads");
    assert.equal(n.device, "phone");
    assert.equal(n.method, "fs.read");
    assert.equal(n.app, "app");
  } finally {
    c.close();
    unsub();
    await runtime.dispose();
    await router.dispose();
    if (prevHome === undefined) delete process.env.MELON_HOME;
    else process.env.MELON_HOME = prevHome;
  }
});
