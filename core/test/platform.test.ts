import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultHome, defaultShell, isInside, shellName, userHome, wirePath, zipCommands, isNamedPipe, isEntry } from "../src/platform.js";

test("platform: the data folder follows each system's convention", () => {
  assert.equal(defaultHome("darwin", {}, "/Users/a"), "/Users/a/Library/Application Support/Melon");
  assert.equal(defaultHome("win32", { APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "C:\\Users\\a"), "C:\\Users\\a\\AppData\\Roaming\\Melon");
  assert.equal(defaultHome("win32", {}, "C:\\Users\\a"), "C:\\Users\\a\\AppData\\Roaming\\Melon");
  assert.equal(defaultHome("linux", {}, "/home/a"), "/home/a/.local/share/melon");
  assert.equal(defaultHome("linux", { XDG_DATA_HOME: "/data" }, "/home/a"), "/data/melon");
  assert.equal(defaultHome("linux", { XDG_DATA_HOME: "relative" }, "/home/a"), "/home/a/.local/share/melon");
});

test("platform: a new terminal gets a shell that exists on that system", () => {
  assert.equal(defaultShell("darwin", {}), "/bin/zsh");
  assert.equal(defaultShell("linux", {}), "/bin/bash");
  assert.equal(defaultShell("linux", { SHELL: "/usr/bin/fish" }), "/usr/bin/fish");
  assert.equal(defaultShell("win32", {}), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(defaultShell("win32", {}, () => true), "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  // Git Bash and friends set SHELL to a POSIX path Windows can't start; only MELON_SHELL overrides there.
  assert.match(defaultShell("win32", { SHELL: "/usr/bin/bash" }), /powershell\.exe$/);
  assert.equal(defaultShell("win32", { MELON_SHELL: "cmd.exe" }), "cmd.exe");
  assert.equal(shellName("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), "pwsh");
  assert.equal(shellName("/bin/zsh"), "zsh");
  assert.equal(userHome("win32", { USERPROFILE: "C:\\Users\\a" }, "C:\\x"), "C:\\Users\\a");
  assert.equal(userHome("linux", {}, "/home/a"), "/home/a");
});

test("platform: containment and wire paths", () => {
  assert.equal(isInside("/r", "/r", "linux"), true);
  assert.equal(isInside("/r", "/r/a/b", "linux"), true);
  assert.equal(isInside("/r", "/r/..a", "linux"), true);
  assert.equal(isInside("/r", "/rx", "linux"), false);
  assert.equal(isInside("/r", "/r/../x", "linux"), false);
  assert.equal(isInside("C:\\r", "C:\\r\\a.md", "win32"), true);
  assert.equal(isInside("C:\\r", "c:\\R\\a.md", "win32"), true);
  assert.equal(isInside("C:\\r", "C:\\rx\\a.md", "win32"), false);
  assert.equal(isInside("C:\\r", "D:\\r\\a.md", "win32"), false);
  assert.equal(wirePath("src\\a.ts", "win32"), "src/a.ts");
  assert.equal(wirePath("a\\b", "linux"), "a\\b");
});

test("platform: zip commands", () => {
  const unix = zipCommands("/t/a.zip", ["/p/one", "/q/two"], "darwin");
  assert.deepEqual(
    unix.map((c) => [c.command, c.args, c.cwd]),
    [
      ["zip", ["-r", "-q", "/t/a.zip", "one"], "/p"],
      ["zip", ["-r", "-q", "/t/a.zip", "two"], "/q"],
    ],
  );
  const win = zipCommands("C:\\t\\a.zip", ["C:\\p\\one", "C:\\q\\two"], "win32", {});
  assert.equal(win.length, 1);
  assert.equal(win[0]!.command, "C:\\Windows\\System32\\tar.exe");
  assert.deepEqual(win[0]!.args, ["--format", "zip", "-cf", "C:\\t\\a.zip", "-C", "C:\\p", "one", "-C", "C:\\q", "two"]);
});

test("a Windows named pipe is told apart from a socket file", () => {
  assert.equal(isNamedPipe("\\\\.\\pipe\\melon-1a2b"), true);
  assert.equal(isNamedPipe("/tmp/melon.sock"), false);
  assert.equal(isNamedPipe("C:\\Users\\me\\melon.sock"), false);
});

test("the program Node was started with is recognised, whatever its path looks like", () => {
  assert.equal(isEntry("file:///C:/melon/app/dist/index.js", "C:\\melon\\app\\dist\\index.js", "win32"), true);
  assert.equal(isEntry("file:///opt/my%20melon/index.js", "/opt/my melon/index.js", "linux"), true);
  assert.equal(isEntry("file:///opt/melon/index.js", "/opt/melon/cli.js", "linux"), false);
  assert.equal(isEntry("file:///opt/melon/index.js", undefined, "linux"), false);
});
