/** Trusting a new SSH host trusts the key whose fingerprint was shown, not whichever comes with the next connection. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "melon-ssh-trust-"));
const known = join(dir, "known_hosts");
const key = (name: string) => {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(dir, name)]);
  return readFileSync(join(dir, `${name}.pub`), "utf8").trim();
};
const shown = key("shown");
const other = key("other");
// The scan sees the server's key; the connection after it meets what `present` holds, checked with OpenSSH's own lookup.
const script = (name: string, text: string) => writeFileSync(join(dir, name), `#!/bin/bash\n${text}`, { mode: 0o755 });
script("ssh-keyscan", `echo "# srv.example:2222 SSH-2.0-OpenSSH"; echo "[srv.example]:2222 ${shown}"\n`);
script(
  "ssh",
  `for a in "$@"; do [ "$a" = -G ] && { printf 'hostname srv.example\\nport 2222\\nuserknownhostsfile ${known} ${known}2\\nhashknownhosts %s\\n' "$(cat ${dir}/hash)"; exit 0; }; done
[[ "$*" == *accept-new* ]] && touch "${dir}/accepted-any"
have=$(ssh-keygen -F '[srv.example]:2222' -f ${known} 2>/dev/null | grep -v '^#' | cut -d' ' -f3)
[ -n "$have" ] || { echo "Host key verification failed." >&2; exit 255; }
[ "$have" = "$(cut -d' ' -f2 ${dir}/present)" ] || { echo "REMOTE HOST IDENTIFICATION HAS CHANGED! Host key verification failed." >&2; exit 255; }
echo "Linux x86_64"\n`,
);
process.env.MELON_SSH_BIN = join(dir, "ssh");
process.env.PATH = `${dir}:${process.env.PATH}`;
const { sshModule } = await import("../src/modules/ssh.js");
const h = sshModule({ bus: { emit() {} } } as never).handlers as unknown as Record<string, (p: unknown) => Promise<Record<string, unknown>>>;

for (const hash of ["no", "yes"])
  test(`the shown key is the one trusted (hashed names: ${hash})`, { skip: process.platform === "win32" }, async () => {
    writeFileSync(join(dir, "hash"), hash);
    const had = "github.com ssh-ed25519 AAAAexisting"; // with no line break after it
    for (const [present, ok] of [[shown, true], [other, false]] as const) {
      writeFileSync(known, had);
      writeFileSync(join(dir, "present"), present);
      const keys = (await h["ssh.hostKeys"]!({ host: "srv" })) as unknown as { fingerprint: string }[];
      assert.equal(keys.length, 1);
      const r = await h["ssh.trust"]!({ host: "srv" });
      assert.equal(r.ok, ok, String(r.error));
      if (!ok) assert.match(String(r.error), /CHANGED/);
      const file = readFileSync(known, "utf8");
      assert.ok(file.startsWith(`${had}\n`), "what was there stays, on its own line");
      assert.equal(file.includes("srv.example"), hash === "no");
      assert.ok(file.includes(shown.split(" ")[1]!) && !file.includes(other.split(" ")[1]!));
    }
    assert.ok(spawnSync("ls", [join(dir, "accepted-any")]).status !== 0, "ssh is never told to accept any key");
  });
