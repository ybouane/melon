/**
 * The Space editor's SSH setup steps (modules/ssh.ts) against a fake ssh: a host whose key is new, one that takes a
 * password (answered through the askpass helper), one that only takes keys, and a Windows server (no `uname`: it is
 * asked through cmd). Run with a clean environment: `env -i HOME=$HOME PATH=$PATH node --test --import tsx test/ssh-setup.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "melon-ssh-test-"));
const fake = join(dir, "ssh");
const knownHosts = join(dir, "known_hosts");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "hostkey")]);
const hostLine = `newhost ${readFileSync(join(dir, "hostkey.pub"), "utf8").trim().split(" ").slice(0, 2).join(" ")}`;
const fingerprint = execFileSync("ssh-keygen", ["-l", "-f", join(dir, "hostkey.pub")], { encoding: "utf8" }).split(" ")[1]!;
writeFileSync(
  fake,
  `#!/bin/bash
args=("$@"); host=""; cmd=""; accept=0; learn=""; i=0
[ "$1" = "-G" ] && { echo "userknownhostsfile ${knownHosts}"; exit 0; }
while [ $i -lt \${#args[@]} ]; do a=\${args[$i]}
  case "$a" in -o) i=$((i+1)); o=\${args[$i]}; [[ "$o" == *accept-new* ]] && accept=1; [[ "$o" == UserKnownHostsFile=* ]] && learn=\${o#*=} ;; -p|-i|-J|-F|-l) i=$((i+1)) ;; -*) ;;
    *) if [ -z "$host" ]; then host=$a; else cmd="\${args[*]:$i}"; break; fi ;; esac; i=$((i+1)); done
case "$host" in
  newhost)
    if [ -n "$learn" ] && [ $accept = 1 ]; then echo '${hostLine}' >> "$learn"
    elif ! grep -q newhost "${knownHosts}" 2>/dev/null; then echo "Host key verification failed." >&2; exit 255; fi ;;
  pwhost) pw=""; [ -n "$SSH_ASKPASS" ] && pw=$("$SSH_ASKPASS" "demo@pwhost's password: "); [ "$pw" = secret ] || { echo "demo@pwhost: Permission denied (publickey,password)." >&2; exit 255; } ;;
  keyonly) echo "demo@keyonly: Permission denied (publickey)." >&2; exit 255 ;;
  winhost) case "$cmd" in "uname -sm") echo "'uname' is not recognized as an internal or external command," >&2; exit 1 ;; cmd*) echo 'Windows_NT ARM64"'; exit 0 ;; esac ;;
esac
[ "$cmd" = "uname -sm" ] && echo "Linux x86_64"
exit 0
`,
);
chmodSync(fake, 0o755);
process.env.MELON_SSH_BIN = fake;

const { sshModule } = await import("../src/modules/ssh.js");
const events: string[] = [];
const h = sshModule({ bus: { emit: (e: string) => events.push(e) } } as never).handlers as Record<string, (p: unknown) => Promise<Record<string, unknown>>>;

test("a new host key is reported, then trusted", async () => {
  assert.equal((await h["ssh.check"]!({ host: "newhost" })).kind, "host-key-unknown");
  // Only the key whose fingerprint was shown is trusted.
  assert.equal((await h["ssh.trust"]!({ host: "newhost" })).ok, false);
  assert.equal((await h["ssh.trust"]!({ host: "newhost", fingerprints: ["SHA256:another"] })).ok, false);
  assert.equal(existsSync(knownHosts), false);
  const r = await h["ssh.trust"]!({ host: "newhost", fingerprints: [fingerprint] });
  assert.equal(r.ok, true);
  assert.equal(r.platform, "Linux x86_64");
  assert.equal(readFileSync(knownHosts, "utf8"), `${hostLine}\n`);
});

test("a password host signs in through the askpass helper; a wrong one is refused", async () => {
  const c = await h["ssh.check"]!({ host: "pwhost" });
  assert.equal(c.kind, "ssh-auth");
  assert.equal(c.passwordAllowed, true);
  const bad = await h["ssh.signIn"]!({ host: "pwhost", password: "nope" });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "That password wasn't accepted.");
  const ok = await h["ssh.signIn"]!({ host: "pwhost", password: "secret" });
  assert.equal(ok.ok, true);
  assert.equal(ok.signedIn, true);
  assert.equal((await h["ssh.signOut"]!({ host: "pwhost" })).ok, true);
});

test("a key-only host says a password won't help", async () => {
  const c = await h["ssh.check"]!({ host: "keyonly" });
  assert.equal(c.kind, "ssh-auth");
  assert.equal(c.passwordAllowed, false);
});

test("a Windows server is connected, asked through cmd", async () => {
  const c = await h["ssh.check"]!({ host: "winhost" });
  assert.equal(c.ok, true);
  assert.equal(c.platform, "Windows ARM64");
});
