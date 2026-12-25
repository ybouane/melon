/** What only the person at this computer can do, whatever a paired device's scopes are. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { authorize, type Principal } from "../src/remote/authz.js";

const device: Principal = { kind: "device", deviceId: "d", sessionId: "s", scopes: ["*"] };

test("another browser's data and this computer's notes aren't served to devices", () => {
  const methods = ["spaces.importArc", "spaces.importChromiumRead", "spaces.importPasswordsCsv", "spaces.importOpenPasswords", "spaces.noteTree", "spaces.removeNotes", "notes.removeSpace"];
  for (const m of methods) {
    assert.throws(() => authorize(device, m), /only available to this machine/, m);
    authorize({ kind: "local", tool: null }, m);
  }
  authorize(device, "spaces.list");
  authorize(device, "notes.list");
});
