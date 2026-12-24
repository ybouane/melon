/** Windows: the process list and the Codex lock holders that say a session is open elsewhere. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedTsserver } from "../src/programs.js";
import { claudeHolders } from "../src/agents/monitor/claude.js";
import { appOf, listProcesses, parseWindowsList, powershellPath, startedAs, windowsHolders, type Exec } from "../src/agents/monitor/proc.js";

// pid, ppid, .NET local ticks, FILETIME, name
const LIST = [
  "\uFEFF100\t4\t639019000000000000\t134100000000000000\texplorer.exe",
  "200\t100\t639019000100000000\t134100000100000000\tWindowsTerminal.exe",
  "300\t200\t639019000200000000\t134100000200000000\tpwsh.exe",
  "400\t300\t639019000300000000\t134100000300000000\tclaude.exe",
  "500\t900\t639019000400000000\t134100000400000000\tclaude.exe",
  "900\t4\t639019000500000000\t134100000500000000\tCode.exe",
  "",
].join("\r\n");

test("the list comes from Windows PowerShell by its full path, with nothing put into the script", async () => {
  const calls: string[][] = [];
  const exec: Exec = async (bin, args) => (calls.push([bin, ...args]), { code: 0, stdout: LIST });
  const table = await listProcesses(exec, "win32");
  assert.equal(table.size, 6);
  assert.match(calls[0]![0]!, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.equal(powershellPath({ SystemRoot: "D:\\W" }), "D:\\W\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
});

test("a start time matches as ticks or FILETIME, within a second, and a reused pid does not", () => {
  const p = parseWindowsList(LIST).get(400)!;
  assert.ok(startedAs(p, "639019000300000000"));
  assert.ok(startedAs(p, "639019000300000007"));
  assert.ok(startedAs(p, "134100000300000000"));
  assert.ok(!startedAs(p, "639019000900000000"));
  assert.ok(!startedAs(p, "Mon Nov 23 21:47:33 2026"));
});

test("a Claude session held by another program is told, with the app it runs in (.exe and all)", () => {
  const table = parseWindowsList(LIST);
  const held = claudeHolders([{ pid: 400, sessionId: "s", procStart: "639019000300000000" }], table, new Set(), 1);
  assert.equal(held.get("s")?.holder.label, "Claude Code · Terminal");
  assert.equal(held.get("s")?.holder.confidence, "certain");
  // 500's recorded parent started after it: that pid belongs to somebody else now.
  assert.equal(appOf(500, table, 1), undefined);
});

test("lock holders: the paths go in through the environment, and only asked paths come back", async () => {
  const lock = "C:\\u\\.codex\\thread-writer-locks\\a'; calc; '.lock";
  let seen: { args: string[]; env?: NodeJS.ProcessEnv } | undefined;
  const exec: Exec = async (_bin, args, env) => ((seen = { args, env }), { code: 0, stdout: `42\t${lock}\r\n43\tC:\\other\r\n` });
  assert.deepEqual([...(await windowsHolders([lock], exec))], [[lock, [42]]]);
  assert.ok(!seen!.args.join(" ").includes("calc"));
  assert.equal(seen!.env?.MELON_HELD_FILES, lock);
  assert.match(seen!.args.join(" "), /RmGetList/);
  assert.doesNotMatch(seen!.args.join(" "), /RmShutdown|Stop-Process/);
});

test("TypeScript for a Windows language server is the one installed with it, never the project's", () => {
  const modules = mkdtempSync(join(tmpdir(), "melon-ts-"));
  const script = join(modules, "node_modules", "typescript-language-server", "lib", "cli.mjs");
  assert.equal(installedTsserver(script), null);
  const lib = join(modules, "node_modules", "typescript", "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "tsserver.js"), "");
  assert.equal(installedTsserver(script), join(lib, "tsserver.js"));
  rmSync(modules, { recursive: true, force: true });
});
