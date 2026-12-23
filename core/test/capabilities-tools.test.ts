/** Each tool reaches only what its pane calls. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowed } from "../src/capabilities.js";

test("tools don't reach what their pane never calls", () => {
  const denied: Record<string, string[]> = {
    editor: ["fs.delete", "git.commit", "pty.create", "secrets.get", "trust.set"],
    files: ["git.commit", "git.checkout", "pty.create"],
    git: ["fs.read", "fs.write"],
    agents: ["secrets.get", "mcp.connect", "fs.write", "fs.delete", "git.checkout"],
    preview: ["fs.read", "pty.create"],
    docs: ["fs.write", "search.files"],
    logs: ["fs.read"],
    search: ["fs.read", "fs.write"],
    notes: ["fs.write", "search.files"],
    activity: ["agents.sendMessage", "agents.start"],
  };
  for (const [tool, methods] of Object.entries(denied))
    for (const m of methods) assert.equal(isAllowed(tool, m), false, `${tool} ${m}`);
  for (const [tool, m] of [["terminal", "pty.attach"], ["editor", "fs.write"], ["git", "trust.set"], ["agents", "trust.status"], ["files", "fs.delete"]] as const)
    assert.equal(isAllowed(tool, m), true, `${tool} ${m}`);
});
