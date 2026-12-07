/**
 * The Space editor's SSH setup steps (modules/ssh.ts) against a fake ssh: a host whose key is new, one that takes a
 * password (answered through the askpass helper), one that only takes keys, and a Windows server (no `uname`: it is
 * asked through cmd). Run with a clean environment: `env -i HOME=$HOME PATH=$PATH node --test --import tsx test/ssh-setup.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "melon-ssh-test-"));
const fake = join(dir, "ssh");
writeFileSync(
  fake,
  `#!/bin/bash
args=("$@"); host=""; cmd=""; accept=0; i=0
while [ $i -lt \${#args[@]} ]; do a=\${args[$i]}
  case "$a" in -o) i=$((i+1)); [[ "\${args[$i]}" == *accept-new* ]] && accept=1 ;; -p|-i|-J|-F|-l) i=$((i+1)) ;; -*) ;;
    *) if [ -z "$host" ]; then host=$a; else cmd="\${args[*]:$i}"; break; fi ;; esac; i=$((i+1)); done
case "$host" in
  newhost) [ -f "${dir}/trusted" ] || { [ $accept = 1 ] && touch "${dir}/trusted" || { echo "Host key verification failed." >&2; exit 255; }; } ;;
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
  const r = await h["ssh.trust"]!({ host: "newhost" });
  assert.equal(r.ok, true);
  assert.equal(r.platform, "Linux x86_64");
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
