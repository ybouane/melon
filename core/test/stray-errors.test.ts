/** An error nothing handled: what goes on, and what ends. In a process of its own, as it is about the process. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const run = (keepGoing: boolean, body: string) =>
  spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { surviveStrayErrors } from ${JSON.stringify(new URL("../src/stray-errors.ts", import.meta.url).href)};
     surviveStrayErrors({ keepGoing: () => ${keepGoing}, max: 3 });
     ${body}
     setTimeout(() => { console.log("still here"); process.exit(0); }, 150);`,
    ],
    { encoding: "utf8", cwd: fileURLToPath(new URL("..", import.meta.url)) },
  );

test("the desktop's Core goes on after one bug, a server ends to be started clean", () => {
  const bug = `setTimeout(() => { throw new TypeError("bug") }, 1);`;
  assert.match(run(true, bug).stdout, /still here/);
  const server = run(false, bug);
  assert.equal(server.status, 1);
  assert.match(server.stderr, /TypeError: bug/);
});

test("a system error and a rejected promise end neither", () => {
  assert.match(
    run(
      false,
      `setTimeout(() => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }) }, 1); Promise.reject(new Error("x"));`,
    ).stdout,
    /still here/,
  );
});

test("errors that keep coming end it", () => {
  const r = run(true, `for (let i = 0; i < 6; i++) setTimeout(() => { throw new Error("again") }, i + 1);`);
  assert.equal(r.status, 1);
});
