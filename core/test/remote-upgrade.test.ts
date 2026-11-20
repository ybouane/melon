/**
 * Version mismatch → smooth upgrade, end to end through the real SSH bootstrap (fake `ssh`): a host left on an older
 * Melon Server is upgraded in place on connect and its temporary Core restarted onto the new version, without manual
 * steps and without a reconnect storm; and a host whose first-time setup fails is not set up again on every tool call.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { EventBus } from "../src/bus.js";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/ctx.js";
import { buildManifest } from "../src/remote/manifest.js";
import { EnvironmentSupervisor } from "../src/remote/supervisor.js";
import { SpaceStore } from "../src/store/spaceStore.js";

const here = dirname(fileURLToPath(import.meta.url));
const coreDir = resolve(here, "..");
const os = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
let work = "", remoteHome = "", runtimes = "", sshLog = "", home = "";

function buildArtifact(version: string): void {
  const stage = join(work, "stage", `melon-service-${version}`);
  mkdirSync(join(stage, "bin"), { recursive: true });
  writeFileSync(
    join(stage, "bin", "melon-service"),
    `#!/bin/sh\ncd ${JSON.stringify(coreDir)}\nexport MELON_CORE_VERSION=${version}\nexec node --import tsx ${JSON.stringify(join(coreDir, "src", "cli.ts"))} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(join(stage, "bin", "melon-service"), 0o755);
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(stage, { version, os, arch })));
  mkdirSync(runtimes, { recursive: true });
  const file = `melon-service-${version}-${os}-${arch}.tar.gz`;
  execFileSync("tar", ["-czf", join(runtimes, file), "-C", join(work, "stage"), `melon-service-${version}`]);
  const sha = createHash("sha256").update(readFileSync(join(runtimes, file))).digest("hex");
  writeFileSync(join(runtimes, "index.json"), JSON.stringify([{ version, os, arch, path: file, sha256: sha }]));
}

const instance = (): { pid: number; version: string } =>
  JSON.parse(readFileSync(join(remoteHome, ".melon-service", "data", "environment", "instance.json"), "utf8"));
const sshExecs = (): string[] =>
  existsSync(sshLog)
    ? readFileSync(sshLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === "exec").map((e) => e.cmd as string)
    : [];

async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function supervisor(coreVersion: string) {
  process.env.MELON_HOME = home;
  delete process.env.MELON_SOCK;
  const config = loadConfig();
  const ctx = createContext(config, new EventBus(), new SpaceStore(config));
  await ctx.store.init();
  const sup = new EnvironmentSupervisor(ctx, {
    artifactDirs: [runtimes],
    watchNetwork: false,
    bootstrapService: false,
    bootstrapTunnel: false,
    coreVersion,
    timings: { probeTimeoutMs: 1500, failbackMs: 60_000, backoffBaseMs: 200, backoffMaxMs: 1000 },
  });
  return { ctx, sup, async stop() { await sup.dispose(); ctx.getDb()?.close(); } };
}

before(async () => {
  delete process.env.MELON_UPDATE_URL;
  delete process.env.MELON_CLOUD_URL;
  work = await mkdtemp(join(tmpdir(), "melon-upgrade-"));
  remoteHome = join(work, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  runtimes = join(work, "runtimes");
  sshLog = join(work, "ssh.log");
  home = await mkdtemp(join(tmpdir(), "melon-upgrade-local-"));
  process.env.MELON_SSH_BIN = join(here, "fixtures", "fake-ssh.mjs");
  process.env.FAKE_REMOTE_HOME = remoteHome;
  process.env.FAKE_SSH_LOG = sshLog;
});

after(() => {
  try {
    process.kill(instance().pid, "SIGTERM");
  } catch {
    /* none */
  }
});

test("a host on an older Melon Server is upgraded on connect and restarted onto the new version", async () => {
  buildArtifact("1.0.0.1");
  const a = await supervisor("1.0.0.1");
  const s = await a.sup.addSsh("fakehost");
  assert.equal(s.coreVersion, "1.0.0.1");
  const oldPid = instance().pid;
  await a.stop(); // the temporary Core keeps running on the host

  // This Mac updated to 1.0.0.2: the host must follow, by itself.
  buildArtifact("1.0.0.2");
  const b = await supervisor("1.0.0.2");
  try {
    b.sup.autoconnect();
    const id = b.sup.list()[0]!.environmentId;
    await until(() => b.sup.list()[0]?.state === "connected" && b.sup.summarize(id).coreVersion === "1.0.0.2", 60_000, "upgraded + connected");
    assert.match(readlinkSync(join(remoteHome, ".melon-service", "current")), /1\.0\.0\.2-/);
    assert.equal(instance().version, "1.0.0.2");
    assert.notEqual(instance().pid, oldPid, "the old temporary Core was restarted onto the new version");
    assert.match(readlinkSync(join(remoteHome, ".melon-service", "previous")), /1\.0\.0\.1-/, "rollback target kept");
    const installs = sshExecs().filter((c) => c === "sh -s").length;
    // Stays connected: no reconnect storm, no second install.
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(b.sup.list()[0]?.state, "connected");
    assert.equal(sshExecs().filter((c) => c === "sh -s").length, installs);
  } finally {
    await b.stop();
  }
});

test("a host whose setup fails permanently is not set up again on every tool call", async () => {
  const c = await supervisor("1.0.0.2");
  try {
    const sp = await c.ctx.store.createSpace({ name: "Denied", folder: { path: "~/x", ssh: "denied" } } as never);
    const sup = c.sup as unknown as { intercept(m: string, p: unknown, l: () => Promise<unknown>): Promise<unknown> };
    const n0 = (): number => readFileSync(sshLog, "utf8").split("\n").filter((l) => l.includes('"host":"denied"')).length;
    await assert.rejects(sup.intercept("fs.list", { spaceId: sp.id, path: "" }, async () => []), /authentication|Permission denied/i);
    // The failed setup's own SSH calls can still be landing in the log: take the baseline once it has settled.
    let first = n0();
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (n0() === first) break;
      first = n0();
    }
    for (let i = 0; i < 5; i++) await assert.rejects(sup.intercept("search.files", { spaceId: sp.id, query: "x" }, async () => []));
    assert.equal(n0(), first, "no further SSH attempts after a permanent failure");
    const st = (await c.sup.spaceStatus()).find((x) => x.spaceId === sp.id)!;
    assert.equal(st.state, "offline");
    assert.equal(st.stopped, true);
    assert.equal(st.failure, "ssh-auth");
  } finally {
    await c.stop();
  }
});

test("an older temporary Melon Server started by ANOTHER device is restarted onto the new version, not refused", async () => {
  // The previous test left a temporary Core on the host, launched by the first device.
  const before = instance();
  buildArtifact("1.0.0.3");
  const otherHome = await mkdtemp(join(tmpdir(), "melon-upgrade-other-"));
  const saved = home;
  home = otherHome; // a different Mac: its own device key
  const c = await supervisor("1.0.0.3");
  try {
    const s = await c.sup.addSsh("fakehost");
    assert.equal(s.coreVersion, "1.0.0.3");
    assert.equal(instance().version, "1.0.0.3", "the host now runs the new version");
    assert.notEqual(instance().pid, before.pid, "the other device's older temporary Core was replaced");
    assert.equal(c.sup.list()[0]?.state, "connected");
  } finally {
    await c.stop();
    home = saved;
  }
});
