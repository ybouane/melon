/** Which runtime build a host gets (glibc / legacy glibc / musl), and the node:sqlite state store. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb, openSqlite } from "../src/remote/db.js";
import { classifyRuntimeOutput } from "../src/remote/failures.js";
import { libcFromMarkers, parseMarkers, platformRuntimeArch } from "../src/remote/ssh.js";
import { LIBC_PROBE_SH, baseArch, flavorOf, flavoredArch, runtimeArchFor } from "../src/remote/target.js";
import { installFailure } from "../src/remote/ssh.js";

test("each host gets the build for its CPU and C library", () => {
  const arch = (cpu: string, libc?: Parameters<typeof runtimeArchFor>[2], flavor: "bun" | "node" = "bun") => {
    const r = runtimeArchFor("linux", cpu, libc, "box", flavor);
    return r.ok ? r.arch : r.kind;
  };
  assert.equal(arch("x64", { kind: "gnu", version: "2.36" }), "x64");
  assert.equal(arch("x64", { kind: "gnu", version: "2.28" }), "x64");
  assert.equal(arch("arm64", { kind: "gnu", version: "2.34" }), "arm64");
  assert.equal(arch("x64", { kind: "gnu", version: "2.27" }), "x64-glibc217"); // Ubuntu 18.04
  assert.equal(arch("x64", { kind: "gnu", version: "2.26" }), "x64-glibc217"); // Amazon Linux 2
  assert.equal(arch("x64", { kind: "gnu", version: "2.17" }), "x64-glibc217"); // CentOS 7
  assert.equal(arch("x64", { kind: "gnu", version: "2.12" }), "glibc-too-old");
  // The single Bun binary runs on glibc 2.17+ on ARM64 too (Amazon Linux 2 on Graviton); the Node build doesn't.
  assert.equal(arch("arm64", { kind: "gnu", version: "2.26" }), "arm64");
  assert.equal(arch("arm64", { kind: "gnu", version: "2.26" }, "node"), "glibc-too-old"); // no legacy arm64 Node
  assert.equal(arch("x64", { kind: "gnu", version: "2.17" }, "node"), "x64-glibc217");
  assert.equal(arch("arm64", { kind: "gnu", version: "2.12" }), "glibc-too-old");
  assert.equal(arch("x64", { kind: "musl", version: "1.2.4" }), "x64-musl");
  assert.equal(arch("arm64", { kind: "musl" }), "arm64-musl");
  assert.equal(arch("x64", { kind: "musl", version: "1.2.2" }), "unsupported-platform");
  assert.equal(arch("x64"), "x64"); // unknown C library: the glibc build (its own checks report the rest)
  assert.deepEqual(runtimeArchFor("darwin", "arm64"), { ok: true, arch: "arm64" });
  assert.throws(() => platformRuntimeArch({ os: "linux", arch: "arm64", libc: { kind: "gnu", version: "2.26" } }, "box", "node"), /needs glibc 2\.28 or newer on ARM64 \(the server has 2\.26\)/);
  assert.throws(() => platformRuntimeArch({ os: "linux", arch: "arm64", libc: { kind: "gnu", version: "2.12" } }, "box"), /needs glibc 2\.17 or newer on ARM64/);
});

test("each build has a single-binary (plain name) and a Node (-node) flavor", () => {
  assert.equal(platformRuntimeArch({ os: "linux", arch: "x64", libc: { kind: "musl", version: "1.2.4" } }, "box"), "x64-musl");
  assert.equal(platformRuntimeArch({ os: "linux", arch: "x64", libc: { kind: "musl", version: "1.2.4" } }, "box", "node"), "x64-musl-node");
  assert.equal(platformRuntimeArch({ os: "linux", arch: "x64", libc: { kind: "gnu", version: "2.26" } }, "box", "node"), "x64-glibc217-node");
  assert.equal(platformRuntimeArch({ os: "darwin", arch: "arm64" }, "mac", "node"), "arm64-node");
  assert.equal(flavorOf("x64-glibc217"), "bun");
  assert.equal(flavorOf("arm64-musl-node"), "node");
  assert.equal(baseArch("arm64-musl-node"), "arm64-musl");
  assert.equal(flavoredArch("x64-node", "bun"), "x64");
  assert.equal(flavoredArch("x64-node", "node"), "x64-node");
});

test("a runtime that arrives intact but can't run is marked for the flavor fallback; a damaged one isn't", () => {
  const sigill = installFailure("verify", "MELON-DETAIL sh: line 1: 77 Illegal instruction (core dumped)\nexit status 132", "box");
  assert.equal(sigill.details?.["kind"], "unsupported-cpu");
  assert.equal(sigill.details?.["runtimeFailed"], true);
  assert.match(sigill.message, /processor/);
  const lib = installFailure("verify", "melon-service: error while loading shared libraries: libstdc++.so.6: cannot open shared object file", "box");
  assert.equal(lib.details?.["kind"], "missing-library");
  assert.equal(lib.details?.["runtimeFailed"], true);
  const other = installFailure("verify", "Segmentation fault\nexit status 139", "box");
  assert.equal(other.details?.["runtimeFailed"], true);
  assert.match(other.message, /doesn't run on box/);
  const damaged = installFailure("verify", "integrity check FAILED:\nmodified: bin/melon-service", "box");
  assert.equal(damaged.details?.["runtimeFailed"], undefined);
  assert.match(damaged.message, /integrity check/);
});

test("the C library is read from the probe's markers", () => {
  assert.deepEqual(libcFromMarkers(parseMarkers("motd\nMELON-GLIBC 2.28\n")), { kind: "gnu", version: "2.28" });
  assert.deepEqual(libcFromMarkers(parseMarkers("MELON-MUSL 1.2.5")), { kind: "musl", version: "1.2.5" });
  assert.deepEqual(libcFromMarkers(parseMarkers("MELON-MUSL unknown")), { kind: "musl", version: undefined });
  assert.equal(libcFromMarkers(parseMarkers("nothing")), undefined);
});

test("the libc probe is valid POSIX sh and reports this machine's C library", () => {
  const r = spawnSync("sh", ["-n"], { input: LIBC_PROBE_SH });
  assert.equal(r.status, 0, String(r.stderr));
  const out = execFileSync("sh", ["-s"], { input: LIBC_PROBE_SH, encoding: "utf8" });
  if (process.platform === "linux") assert.match(out, /^MELON-(GLIBC [\d.]+|MUSL \S+)$/m);
  else assert.equal(out.trim(), "");
});

test("musl loader errors are classified like glibc's", () => {
  const lib = classifyRuntimeOutput("Error loading shared library libstdc++.so.6: No such file or directory (needed by /x/node)", "h")!;
  assert.equal(lib.details?.kind, "missing-library");
  assert.match(lib.message, /apk add libstdc\+\+/);
  assert.equal(classifyRuntimeOutput("Error relocating /x/node: pthread_getname_np: symbol not found", "h")!.details?.kind, "unsupported-platform");
});

test("node:sqlite store: undefined binds as NULL, rows are plain objects, transactions roll back", async () => {
  const h = await mkdtemp(join(tmpdir(), "melon-sqlite-"));
  const db = openDb(h);
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  db.prepare("INSERT INTO devices(id,name,public_key,scopes,created_at,last_seen_at,enc_key) VALUES(?,?,?,?,?,?,?)").run("d", "n", "k", "[]", 1, 1, undefined);
  const row = db.prepare("SELECT id, enc_key FROM devices").get();
  assert.deepEqual(row, { id: "d", enc_key: null });
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  const ins = db.prepare("INSERT INTO agent_events(run_id,ts,event_json) VALUES(?,?,?)").run("r", 1, "{}");
  assert.equal(ins.changes, 1);
  assert.equal(Number(ins.lastInsertRowid), 1);
  assert.throws(
    db.transaction(() => {
      db.prepare("INSERT INTO agent_events(run_id,ts,event_json) VALUES(?,?,?)").run("r", 2, "{}");
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_events").get().n, 1);
  db.close();
  // Reopening runs the migrations again as a no-op.
  const again = openDb(h);
  assert.equal(again.prepare("SELECT value FROM meta WHERE key='schema'").get().value, "5");
  again.close();
  openSqlite(":memory:").close();
});
