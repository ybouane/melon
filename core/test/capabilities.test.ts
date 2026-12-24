/**
 * Each tool may call what it uses and nothing else. Reads the panes: a call a pane makes that its tool may not is a broken
 * button, found here instead of by someone pressing it.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { eventAllowed, isAllowed } from "../src/capabilities.js";

const src = resolve(dirname(fileURLToPath(import.meta.url)), "../../apps/browser-chrome/src");
const PANES: Record<string, string[]> = {
  terminal: ["panes/TerminalPane.tsx"],
  editor: ["panes/EditorPane.tsx"],
  files: ["panes/FilesPane.tsx"],
  git: ["panes/GitPane.tsx"],
  agents: ["panes/AgentsPane.tsx"],
  notes: ["panes/NotesPane.tsx"],
  tasks: ["panes/TasksPane.tsx"],
  search: ["panes/SearchPane.tsx"],
  activity: ["panes/ActivityPane.tsx"],
  screenshot: ["panes/ScreenshotPane.tsx"],
  videostudio: ["panes/VideoStudioPane.tsx"],
};

/** The modules a file loads, itself included. */
function modules(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const text = readFileSync(entry, "utf8");
  for (const [, spec] of text.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g)) {
    const base = resolve(dirname(entry), spec!.replace(/\.js$/, ""));
    const file = [".tsx", ".ts", "/index.ts", "/index.tsx"].map((x) => base + x).find((f) => existsSync(f));
    if (file) modules(file, seen);
  }
  return seen;
}

/** In the store every page loads, but called only from the shell's own page, which may call anything. */
const SHELL_ONLY = new Set(["spaces.create"]);
const NAME =
  /"((?:fs|git|agents|pty|lsp|notes|tasks|search|secrets|ssh|spaces|profiles|activity|terminal|models|remote|cloud)\.[A-Za-z]+)"/g;

for (const [tool, files] of Object.entries(PANES))
  test(`${tool}: every call its pane makes is allowed`, () => {
    const missing = new Set<string>();
    for (const f of files) {
      assert.ok(existsSync(join(src, f)), f);
      for (const m of modules(join(src, f)))
        for (const line of readFileSync(m, "utf8").split("\n")) {
          if (/useCoreEvent|\.on\(/.test(line)) continue;
          if (!/call|rpc/i.test(line) && !/^\s*"/.test(line)) continue;
          for (const [, name] of line.matchAll(NAME))
            if (!SHELL_ONLY.has(name!) && !isAllowed(tool, name!)) missing.add(`${name} (${m.slice(src.length + 1)})`);
        }
    }
    assert.deepEqual([...missing], []);
  });

test("no tool may do what it has no use for", () => {
  for (const [tool, method] of [
    ["notes", "pty.create"],
    ["notes", "secrets.list"],
    ["search", "fs.write"],
    ["git", "agents.launch"],
    ["terminal", "fs.write"],
    ["tasks", "spaces.saveLayout"],
    ["editor", "git.push"],
    ["agents", "git.discard"],
    ["screenshot", "fs.read"],
    ["terminal", "ssh.hosts"],
    ["notes", "activity.snapshot"],
    ["files", "pty.create"],
    ["tasks", "agents.threads"],
    ["agents", "agents.wait"],
    ["editor", "lsp.anythingElse"],
    ["app", "fs.read"],
  ] as const)
    assert.equal(isAllowed(tool, method), false, `${tool} → ${method}`);
  for (const tool of Object.keys(PANES)) {
    assert.equal(isAllowed(tool, "spaces.delete"), false, tool);
    assert.equal(eventAllowed(tool, "agentMcp.request"), false, tool);
  }
  assert.ok(eventAllowed("activity", "activity.updated"));
});
