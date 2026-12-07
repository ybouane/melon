import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArcSidebar } from "../src/modules/arcImport.js";

const here = fileURLToPath(new URL(".", import.meta.url));

test("Arc's sidebar: Spaces with icon and colors, pinned tree (folders nested, splits flattened), open tabs, Favorites", () => {
  const a = parseArcSidebar(readFileSync(join(here, "fixtures", "arc-sidebar.json"), "utf8"));
  assert.deepEqual(a.spaces.map((s) => [s.title, s.emoji, s.iconName, s.color, s.accent, s.accent2]), [
    ["Work", "🚀", undefined, "3366CC", "3366CC", "E64D80"],
    ["Personal", undefined, "planet-outline", "4DB366", undefined, undefined],
  ]);
  const work = a.spaces[0]!;
  assert.equal(work.pinned.length, 4, "a tab, a folder and the split's two tabs");
  const docs = work.pinned[1]!;
  assert.ok("folder" in docs && docs.folder.name === "Docs");
  assert.ok("folder" in docs && "folder" in docs.folder.items[1]! && docs.folder.items[1].folder.name === "Specs");
  assert.ok("folder" in docs && "tab" in docs.folder.items[0]! && docs.folder.items[0].tab.customTitle === "Team wiki");
  assert.deepEqual(work.open.map((t) => t.url), ["https://news.ycombinator.com/"], "arc:// pages are left out");
  assert.deepEqual(a.favorites.map((t) => t.title), ["Mail"]);
});
