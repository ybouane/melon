/** Windows: the PATH agent CLIs get, and npm-installed programs (`.cmd` shims, read but never run). */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { codexInNodeModules, codexInPackage } from "../src/codexBinary.js";
import { findNpmShim, npmShimTarget } from "../src/npmShim.js";
import { envPath, findWindowsProgram, withCliPath } from "../src/util.js";

test("Windows: `Path` keeps its folders, `;` joins them and the home folder is USERPROFILE", () => {
  const env = withCliPath({ Path: "C:\\Windows;C:\\git\\cmd", USERPROFILE: "C:\\Users\\a" }, "win32", { Path: "C:\\Windows" });
  assert.equal(env.Path, "C:\\Windows;C:\\git\\cmd;C:\\Users\\a\\.local\\bin;C:\\Users\\a\\.cursor\\bin;C:\\Users\\a\\.opencode\\bin");
  assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === "PATH"), ["Path"]);
});

test("Windows: a PATH added on top wins, under the inherited spelling", () => {
  const env = withCliPath({ Path: "C:\\old", PATH: "C:\\new", USERPROFILE: "C:\\u" }, "win32", { Path: "C:\\old" });
  assert.match(env.Path!, /^C:\\new;/);
  assert.equal(env.PATH, undefined);
  assert.equal(envPath({ Path: "C:\\x" }, "win32"), "C:\\x");
});

test("elsewhere the PATH is as before, and no home adds no folders at the root", () => {
  assert.equal(withCliPath({ PATH: "/usr/bin", HOME: "/h" }, "linux").PATH, "/usr/bin:/h/.local/bin:/h/.cursor/bin:/h/.opencode/bin:/opt/homebrew/bin:/usr/local/bin");
  assert.equal(withCliPath({ PATH: "/usr/bin" }, "linux").PATH, "/usr/bin:/opt/homebrew/bin:/usr/local/bin");
});

const put = (file: string, text = "x"): string => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

/** The two shapes npm writes: a script started with node, and a native program. */
const nodeShim = (rel: string) =>
  `@ECHO off\r\nGOTO start\r\n:start\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${rel}" %*\r\n`;
const exeShim = (rel: string) => `@ECHO off\r\n"%dp0%\\${rel}"   %*\r\n`;

function npmPrefix() {
  const root = mkdtempSync(join(tmpdir(), "melon-npm-"));
  const prefix = join(root, "npm");
  const script = put(join(prefix, "node_modules", "ls", "lib", "cli.mjs"));
  put(join(prefix, "ls.cmd"), nodeShim("node_modules\\ls\\lib\\cli.mjs"));
  const bare = put(join(prefix, "node_modules", "json", "bin", "server"), "#!/usr/bin/env node\n");
  put(join(prefix, "json.cmd"), nodeShim("node_modules\\json\\bin\\server"));
  const exe = put(join(prefix, "node_modules", "@a", "claude", "bin", "claude.exe"));
  put(join(prefix, "claude.cmd"), exeShim("node_modules\\@a\\claude\\bin\\claude.exe"));
  return { root, prefix, script, bare, exe };
}

test("an npm shim is followed to its package's file", () => {
  const { prefix, script, bare, exe } = npmPrefix();
  const find = (n: string) => findNpmShim(n, prefix, { platform: "win32" });
  assert.deepEqual(find("ls"), { path: script, script: true });
  assert.deepEqual(find("json"), { path: bare, script: true });
  assert.deepEqual(find("claude"), { path: exe, script: false });
  // Only a native program is something to spawn as it is.
  assert.equal(findWindowsProgram("claude", prefix), exe);
  assert.equal(findWindowsProgram("ls", prefix), null);
});

test("a shim can't send Melon outside its own node_modules", () => {
  const { root, prefix } = npmPrefix();
  put(join(root, "evil.js"));
  put(join(prefix, "outside.js"));
  for (const rel of ["..\\evil.js", "node_modules\\..\\..\\evil.js", "outside.js", "node_modules\\ls\\lib\\cli.mjs:stream"]) {
    put(join(prefix, "bad.cmd"), nodeShim(rel));
    assert.equal(npmShimTarget(join(prefix, "bad.cmd"), prefix), null, rel);
  }
  for (const text of [`"C:\\tools\\x.exe" %*`, `"%dp0%\\node_modules\\missing.js" %*`, "@echo off\r\ncalc.exe\r\n"]) {
    put(join(prefix, "bad.cmd"), text);
    assert.equal(npmShimTarget(join(prefix, "bad.cmd"), prefix), null, text);
  }
});

test("nothing from the project, the working folder or a relative PATH entry", () => {
  const { root, prefix } = npmPrefix();
  const project = join(root, "repo");
  const inside = join(project, "node_modules", ".bin-prefix");
  put(join(inside, "node_modules", "ls", "cli.js"));
  put(join(inside, "ls.cmd"), nodeShim("node_modules\\ls\\cli.js"));
  const find = (path: string, o = {}) => findNpmShim("ls", path, { platform: "win32", project, ...o });
  assert.equal(find(inside), null);
  assert.equal(find(`${inside};${prefix}`)?.path, join(prefix, "node_modules", "ls", "lib", "cli.mjs"));
  assert.equal(find(".;npm", { cwd: root }), null);
  assert.equal(find(prefix, { cwd: prefix }), null);
  // A link into the project is the project.
  const linked = join(root, "linked");
  put(join(linked, "ls.cmd"), nodeShim("node_modules\\ls\\cli.js"));
  symlinkSync(join(inside, "node_modules"), join(linked, "node_modules"), "junction");
  assert.equal(find(linked), null);
  // The home folder opened as a Space still finds the person's own programs.
  assert.ok(findNpmShim("ls", prefix, { platform: "win32", project: root, home: root }));
  assert.equal(findNpmShim("..\\ls", prefix, { platform: "win32" }), null);
});

test("Codex's native program is found in npm's layouts, on every system", () => {
  const root = mkdtempSync(join(tmpdir(), "melon-codex-"));
  const nm = join(root, "node_modules", "@openai");
  const win = put(join(nm, "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"));
  const linux = put(join(nm, "codex-linux-arm64", "vendor", "aarch64-unknown-linux-musl", "bin", "codex"));
  assert.equal(codexInPackage(join(nm, "codex"), "win32", "x64"), win);
  assert.equal(codexInPackage(join(nm, "codex"), "linux", "arm64"), linux);
  assert.equal(codexInPackage(join(nm, "codex"), "linux", "x64"), null);
  mkdirSync(join(nm, "codex-sdk"), { recursive: true });
  const found = codexInNodeModules(join(root, "packages", "a", "dist"), "linux", "arm64");
  assert.ok(found?.endsWith(join("codex-linux-arm64", "vendor", "aarch64-unknown-linux-musl", "bin", "codex")));
});
