import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSshConfig } from "../src/modules/ssh.js";

test("ssh config: follows Include (absolute + glob), lists every alias, skips wildcards, negations and directories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-sshcfg-"));
  await mkdir(join(dir, "conf.d", "nested"), { recursive: true });
  await writeFile(
    join(dir, "conf.d", "work.conf"),
    "Host build ci !skipme\n  HostName 10.0.0.5\n  User deploy\n",
  );
  await writeFile(join(dir, "extra"), "Host solo\n  HostName solo.example.com\n");
  await writeFile(
    join(dir, "config"),
    [
      `Include ${join(dir, "conf.d", "*.conf")}`,
      `Include ${join(dir, "conf.d", "*")}`, // matches the directory "nested": must be skipped, not crash
      `Include ${join(dir, "extra")}`,
      "Host *",
      "  ServerAliveInterval 30",
      "Host laptop pi*",
      "  User me",
      `Include ${join(dir, "config")}`, // self-include: must not loop
    ].join("\n"),
  );
  const hosts = await parseSshConfig(join(dir, "config"));
  assert.deepEqual(hosts.map((h) => h.host).sort(), ["build", "ci", "laptop", "solo"]);
  assert.equal(hosts.find((h) => h.host === "ci")?.hostName, "10.0.0.5");
  assert.equal(hosts.find((h) => h.host === "build")?.user, "deploy");
  assert.equal(hosts.find((h) => h.host === "laptop")?.user, "me");
});
