/** A damaged secret store is not an empty one: nothing may be saved over what's in it. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { allSecrets, deleteSecret, getSecret, secretsLocked, setSecret } from "../src/secrets-store.js";

const DAMAGE = ["", "{", '{"A_KEY":"abc', "null", "[]", '{"A_KEY":5}', "\0\0\0\0"];
const store = () => {
  const home = mkdtempSync(join(tmpdir(), "melon-dmg-"));
  setSecret(home, "A_KEY", "one");
  setSecret(home, "B_KEY", "two");
  return { home, file: join(home, "secrets.json") };
};

test("a damaged store is read from its copy, and the next save repairs it and loses nothing", () => {
  for (const bad of DAMAGE) {
    const { home, file } = store();
    writeFileSync(file, bad);
    assert.deepEqual(allSecrets(home), { A_KEY: "one", B_KEY: "two" }, JSON.stringify(bad));
    assert.equal(secretsLocked(home), false);
    setSecret(home, "C_KEY", "three");
    assert.deepEqual(allSecrets(home), { A_KEY: "one", B_KEY: "two", C_KEY: "three" });
    const kept = readdirSync(home).find((f) => f.startsWith("secrets.json.damaged-"));
    assert.equal(readFileSync(join(home, kept!), "utf8"), bad);
  }
});

test("with the copy gone too, nothing is written over the damaged file and it says what to do", () => {
  const { home, file } = store();
  writeFileSync(file, '{"A_KEY":"abc');
  rmSync(file + ".bak");
  assert.equal(getSecret(home, "A_KEY"), null);
  assert.equal(secretsLocked(home), true, "so no identity is made again");
  assert.throws(() => setSecret(home, "C_KEY", "three"), /can't be read.*nothing was changed/);
  assert.equal(readFileSync(file, "utf8"), '{"A_KEY":"abc');
  rmSync(file); // moved away: start over
  setSecret(home, "C_KEY", "three");
  assert.deepEqual(allSecrets(home), { C_KEY: "three" });
});

test("a deleted secret leaves the copy too", () => {
  const { home, file } = store();
  deleteSecret(home, "A_KEY");
  assert.doesNotMatch(readFileSync(file + ".bak", "utf8"), /A_KEY/);
});
