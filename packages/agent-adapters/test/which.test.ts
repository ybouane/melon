import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { executableName, which } from "../src/util.js";

async function program(dir: string, file: string): Promise<string> {
  const path = join(dir, file);
  await writeFile(path, "");
  await chmod(path, 0o755);
  return path;
}

test("which finds the platform's executable, and on Windows never a .cmd shim", async () => {
  const shims = await mkdtemp(join(tmpdir(), "melon-which-"));
  const real = await mkdtemp(join(tmpdir(), "melon-which-"));
  await program(shims, "claude.cmd");
  const plain = await program(shims, "claude");
  const exe = await program(real, "claude.exe");
  assert.equal(await which("claude", `${shims}:${real}`, "linux"), plain);
  assert.equal(await which("claude", `${shims};${real}`, "win32"), exe);
  assert.equal(await which("claude", shims, "win32"), null);
  assert.equal(executableName("codex", "win32"), "codex.exe");
  assert.equal(executableName("codex", "darwin"), "codex");
});
