import assert from "node:assert/strict";
import { chmod, mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SpaceStore } from "../src/store/spaceStore.js";

test("the data folder is closed to other users of the computer", { skip: process.platform === "win32" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "melon-private-"));
  await chmod(home, 0o755);
  await new SpaceStore({ home, spacesDir: join(home, "spaces"), profilesDir: join(home, "profiles"), port: 0 }).init();
  assert.equal((await stat(home)).mode & 0o777, 0o700);
});
