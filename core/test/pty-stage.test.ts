import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isAllowed } from "../src/capabilities.js";

test("only the pages that offer Run in Terminal may stage a command, and only a terminal may take it", () => {
  for (const tool of ["files", "agents"]) assert.equal(isAllowed(tool, "pty.stageCommand"), true, tool);
  for (const tool of ["editor", "git", "notes", "docs", "logs", "search", "screenshot", "unknown"])
    assert.equal(isAllowed(tool, "pty.stageCommand"), false, tool);
  assert.equal(isAllowed("terminal", "pty.takeCommand"), true);
  for (const tool of ["files", "agents", "preview"]) assert.equal(isAllowed(tool, "pty.takeCommand"), false, tool);
});
