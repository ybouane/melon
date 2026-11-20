/**
 * The two flavors of Melon Server (the single Bun binary, and for one cycle its Node build `<arch>-node`), end to end
 * through the real SSH bootstrap (fake `ssh`): a host where the binary can't run (here: SIGILL on `verify`) gets the
 * Node build of the same version instead, and the host is remembered as a Node host.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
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
const cpu = process.arch === "arm64" ? "arm64" : "x64";
let work = "", remoteHome = "", runtimes = "", home = "";
const index: unknown[] = [];

/** A runtime of `arch` whose launcher runs this checkout's Core; `brokenVerify` makes it die like a SIGILL'd binary. */
function buildArtifact(version: string, arch: string, brokenVerify = false): void {
  const stage = join(work, `stage-${arch}`, `melon-service-${version}`);
  rmSync(dirname(stage), { recursive: true, force: true });
  mkdirSync(join(stage, "bin"), { recursive: true });
  const run = `cd ${JSON.stringify(coreDir)}\nexport MELON_CORE_VERSION=${version}\nexec node --import tsx ${JSON.stringify(join(coreDir, "src", "cli.ts"))} "$@"\n`;
  writeFileSync(
    join(stage, "bin", "melon-service"),
    `#!/bin/sh\n${brokenVerify ? `if [ "$1" = verify ]; then echo "$0: line 9: 4242 Illegal instruction (core dumped)" >&2; exit 132; fi\n` : ""}${run}`,
    { mode: 0o755 },
  );
  chmodSync(join(stage, "bin", "melon-service"), 0o755);
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(buildManifest(stage, { version, os, arch })));
  mkdirSync(runtimes, { recursive: true });
  const file = `melon-service-${version}-${os}-${arch}.tar.gz`;
  execFileSync("tar", ["-czf", join(runtimes, file), "-C", dirname(stage), `melon-service-${version}`]);
  const sha256 = createHash("sha256").update(readFileSync(join(runtimes, file))).digest("hex");
  index.push({ version, os, arch, path: file, sha256 });
  writeFileSync(join(runtimes, "index.json"), JSON.stringify(index));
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

const instancePid = (): number | null => {
  try {
    return (JSON.parse(readFileSync(join(remoteHome, ".melon-service", "data", "environment", "instance.json"), "utf8")) as { pid: number }).pid;
  } catch {
    return null;
  }
};
const installedArch = (): string =>
  (JSON.parse(readFileSync(join(readlinkSync(join(remoteHome, ".melon-service", "current")), "manifest.json"), "utf8")) as { arch: string }).arch;

before(async () => {
  delete process.env.MELON_UPDATE_URL;
  delete process.env.MELON_CLOUD_URL;
  work = await mkdtemp(join(tmpdir(), "melon-flavor-"));
  remoteHome = join(work, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  runtimes = join(work, "runtimes");
  home = await mkdtemp(join(tmpdir(), "melon-flavor-local-"));
  process.env.MELON_SSH_BIN = join(here, "fixtures", "fake-ssh.mjs");
  process.env.FAKE_REMOTE_HOME = remoteHome;
});

/** Stop the temporary Core a test left running on the fake host. */
const stopRemote = (): void => {
  const pid = instancePid();
  if (!pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* gone */
  }
};

after(() => {
  stopRemote();
  rmSync(work, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

test("a host where the single binary can't run gets the Node build of the same version, and is remembered", async () => {
  buildArtifact("3.0.0.1", cpu, true); // the Bun binary: dies with SIGILL on this "host"
  buildArtifact("3.0.0.1", `${cpu}-node`); // its Node build
  const a = await supervisor("3.0.0.1");
  try {
    const s = await a.sup.addSsh("fakehost");
    assert.equal(s.coreVersion, "3.0.0.1");
    assert.equal(installedArch(), `${cpu}-node`, "the Node build is what runs");
    const recs = JSON.parse(readFileSync(join(home, "environment", "environments.json"), "utf8")) as { runtimeFlavor?: string; runtimeFallback?: string }[];
    assert.equal(recs[0]?.runtimeFlavor, "node");
    assert.match(recs[0]?.runtimeFallback ?? "", /processor/);
  } finally {
    await a.stop();
  }
});

test("without a Node build the binary's failure is reported as it is (one clear, permanent error)", async () => {
  stopRemote();
  index.length = 0;
  rmSync(runtimes, { recursive: true, force: true });
  rmSync(join(remoteHome, ".melon-service"), { recursive: true, force: true });
  rmSync(join(home, "environment"), { recursive: true, force: true });
  buildArtifact("3.0.0.2", cpu, true);
  const b = await supervisor("3.0.0.2");
  try {
    await assert.rejects(b.sup.addSsh("fakehost"), (e: Error & { details?: Record<string, unknown> }) => {
      assert.equal(e.details?.["kind"], "unsupported-cpu");
      assert.equal(e.details?.["permanent"], true);
      return true;
    });
  } finally {
    await b.stop();
  }
});
