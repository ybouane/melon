import { test } from "node:test";
import assert from "node:assert/strict";
import { absoluteAttachments } from "../src/modules/agents.js";

test("attachments named from the Space folder reach the agent as absolute paths", () => {
  const text = "look\n\n[Attached image: .melon/attachments/1-a.png]\n[Attached file: .melon/attachments/2-b.txt]\n[Attached image: /abs/c.png]\n[Attached image: ~/d.png]";
  assert.equal(absoluteAttachments(text, "/Users/me"),
    "look\n\n[Attached image: /Users/me/.melon/attachments/1-a.png]\n[Attached file: /Users/me/.melon/attachments/2-b.txt]\n[Attached image: /abs/c.png]\n[Attached image: ~/d.png]");
  assert.equal(absoluteAttachments(text, "~/app"), text, "a host-relative Space folder is left as is");
  assert.equal(absoluteAttachments("say [Attached image: x.png] inline", "/r"), "say [Attached image: x.png] inline", "only whole lines");
});
