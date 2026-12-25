/** A damaged secret store is read from its copy and set aside, never silently replaced by an empty one. */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { deleteSecret, getSecret, listSecretNames, setSecret } from "../src/secrets-store.js";

const homes: string[] = [];
const home = async () => homes[homes.push(await mkdtemp(join(tmpdir(), "melon-secrets-"))) - 1]!;
after(() => Promise.all(homes.map((h) => rm(h, { recursive: true, force: true }))));

test("a damaged store is read from its copy, then kept aside when saved again", async () => {
  const h = await home();
  setSecret(h, "A", "one");
  setSecret(h, "B", "two");
  await writeFile(join(h, "secrets.json"), "{\"A\": \"trunc");
  assert.equal(getSecret(h, "A"), "one");
  assert.deepEqual(listSecretNames(h), ["A", "B"]);
  setSecret(h, "C", "three");
  assert.deepEqual(listSecretNames(h), ["A", "B", "C"]);
  const aside = (await readdir(h)).find((f) => f.startsWith("secrets.json.damaged-"));
  assert.equal(await readFile(join(h, aside!), "utf8"), "{\"A\": \"trunc");
});

test("a deleted secret leaves the copy too", async () => {
  const h = await home();
  setSecret(h, "A", "one");
  deleteSecret(h, "A");
  assert.ok(!(await readFile(join(h, "secrets.json.bak"), "utf8")).includes('"A"'));
});

test("with no copy, the damaged file is still not lost", async () => {
  const h = await home();
  await writeFile(join(h, "secrets.json"), "garbage");
  setSecret(h, "A", "one");
  const aside = (await readdir(h)).find((f) => f.startsWith("secrets.json.damaged-"));
  assert.equal(await readFile(join(h, aside!), "utf8"), "garbage");
  assert.equal(getSecret(h, "A"), "one");
});
