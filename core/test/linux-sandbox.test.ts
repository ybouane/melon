/** The AppImage's starter: without the sandbox only when that was chosen. Run with stand-ins for the system's programs. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../../packaging/linux/appimage/AppRun", import.meta.url));

function start(o: {
  restricted: boolean;
  dialog?: "on" | "without" | "quit";
  env?: Record<string, string>;
  home?: string;
}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "melon-apprun-")));
  const home = o.home ?? join(dir, "home");
  const bin = join(dir, "bin");
  const put = (file: string, body: string) => (writeFileSync(file, `#!/bin/sh\n${body}\n`), chmodSync(file, 0o755));
  mkdirSync(bin);
  mkdirSync(join(dir, "opt/melon"), { recursive: true });
  mkdirSync(home, { recursive: true });
  copyFileSync(script, join(dir, "AppRun"));
  put(join(dir, "opt/melon/chrome"), 'echo "started $*"');
  put(join(bin, "unshare"), "exit 0");
  put(join(bin, "notify-send"), "exit 0");
  put(join(bin, "pkexec"), "exit 1");
  if (o.dialog)
    put(
      join(bin, "zenity"),
      o.dialog === "on" ? "exit 0" : o.dialog === "without" ? 'echo "Run Without It"; exit 1' : "exit 1",
    );
  writeFileSync(join(dir, "userns"), o.restricted ? "1\n" : "0\n");
  const r = spawnSync("/bin/sh", [join(dir, "AppRun"), "https://example.com"], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      MELON_TEST_USERNS_FILE: join(dir, "userns"),
      ...(o.dialog ? { DISPLAY: ":0" } : {}),
      ...o.env,
    },
  });
  return { ...r, home };
}

test("AppImage: with the sandbox there, it just starts", () => {
  assert.equal(start({ restricted: false }).stdout, "started https://example.com\n");
});

test("AppImage: without it, nothing starts until someone chooses, and the choice is kept", () => {
  const silent = start({ restricted: true });
  assert.equal(silent.status, 1);
  assert.equal(silent.stdout, "");
  assert.match(silent.stderr, /--melon-install-sandbox-profile/);
  assert.equal(start({ restricted: true, dialog: "quit" }).stdout, "");
  assert.equal(start({ restricted: true, dialog: "on" }).stdout, "", "turning it on failed: still not without it");
  const chosen = start({ restricted: true, dialog: "without" });
  assert.equal(chosen.stdout, "started --no-sandbox https://example.com\n");
  assert.ok(existsSync(join(chosen.home, ".local/state/melon/appimage-allow-no-sandbox")));
  assert.match(start({ restricted: true, home: chosen.home }).stdout, /--no-sandbox/);
  assert.match(start({ restricted: true, env: { MELON_ALLOW_NO_SANDBOX: "1" } }).stdout, /--no-sandbox/);
});
