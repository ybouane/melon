import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapClaudeMessage } from "../src/claude.js";
import { mapCodexItem } from "../src/codex.js";
import { attachedImagePaths, readImages, splitResultImages } from "../src/util.js";

test("Claude tool results keep their text and hand images over separately", () => {
  const evs = mapClaudeMessage({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a screenshot" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] }] },
  });
  assert.deepEqual(evs, [{ t: "tool_result", id: "t1", result: "a screenshot", isError: undefined, images: [{ mime: "image/png", data: "AAAA" }] }]);
});

test("Claude thinking streams as thinking_delta", () => {
  const evs = mapClaudeMessage({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } } });
  assert.deepEqual(evs, [{ t: "thinking_delta", text: "hmm" }]);
});

test("Codex image views and generated images carry the image path", () => {
  assert.deepEqual(mapCodexItem({ type: "imageView", id: "i", path: "/tmp/s.png" }, "completed"), [
    { t: "tool_result", id: "i", result: "", images: [{ mime: "image/png", path: "/tmp/s.png" }] },
  ]);
  const gen = mapCodexItem({ type: "imageGeneration", id: "g", status: "completed", savedPath: "/x/out.webp" }, "completed");
  assert.deepEqual(gen[0], { t: "tool_result", id: "g", result: "/x/out.webp", images: [{ mime: "image/webp", path: "/x/out.webp" }] });
  const dyn = mapCodexItem({ type: "dynamicToolCall", id: "d", success: true, contentItems: [{ type: "inputText", text: "ok" }, { type: "inputImage", imageUrl: "data:image/jpeg;base64,QUJD" }] }, "completed");
  assert.deepEqual(dyn[0], { t: "tool_result", id: "d", result: "ok", isError: false, images: [{ mime: "image/jpeg", data: "QUJD" }] });
});

test("attached images resolve against the run folder; missing files are skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "melon-img-"));
  writeFileSync(join(dir, "a.png"), Buffer.from([1, 2, 3]));
  const paths = attachedImagePaths("look\n\n[Attached image: a.png]\n[Attached image: gone.jpg]\n[Attached image: notes.txt]", dir);
  assert.deepEqual(paths, [join(dir, "a.png"), join(dir, "gone.jpg")]);
  assert.deepEqual(readImages(paths), [{ mime: "image/png", data: "AQID" }]);
  assert.deepEqual(splitResultImages("plain"), { result: "plain", images: [] });
});
