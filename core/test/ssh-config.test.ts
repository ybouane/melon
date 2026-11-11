import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseKnownHosts, parseSshConfig } from "../src/modules/ssh.js";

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

test("known_hosts: plain and [host]:port entries, minus hashed lines, patterns, revoked keys, git hosts and config aliases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "melon-known-"));
  const f = join(dir, "known_hosts");
  await writeFile(
    f,
    [
      "box.example.com,203.0.113.7 ssh-ed25519 AAAA",
      "[nest.example.com]:2222 ssh-ed25519 AAAA",
      "|1|abc=|def= ssh-ed25519 AAAA",
      "*.internal ssh-ed25519 AAAA",
      "@revoked old.example.com ssh-rsa AAAA",
      "@cert-authority ca.example.com ssh-ed25519 AAAA",
      "github.com ssh-ed25519 AAAA",
      "10.0.0.5 ssh-ed25519 AAAA",
      "box.example.com ssh-rsa AAAA",
    ].join("\n"),
  );
  const hosts = await parseKnownHosts(f, [{ host: "build", hostName: "10.0.0.5" }]);
  assert.deepEqual(
    hosts.map((h) => [h.host, h.port ?? null, h.source]),
    [
      ["box.example.com", null, "known-hosts"],
      ["ssh://nest.example.com:2222", 2222, "known-hosts"],
      ["ca.example.com", null, "known-hosts"],
    ],
  );
});
