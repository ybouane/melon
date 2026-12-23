/** What an untrusted HTML file's preview may read: its project's own assets, by real path, locally and over plain ssh. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pageAsset, remotePageAsset } from "../src/modules/page-assets.js";
import { q } from "../src/modules/remote-fs.js";

const home = realpathSync(mkdtempSync(join(tmpdir(), "melon-pa 'home-")));
const put = (p: string) => {
  mkdirSync(dirname(join(home, p)), { recursive: true });
  writeFileSync(join(home, p), p);
};
for (const p of [
  ".ssh/id_rsa",
  ".ssh/key.js",
  "photo.png",
  "work/index.html",
  "work/docs/page.html",
  "work/a.css",
  "work/img/p.PNG",
  "work/.env.js",
  "work/.git/x.js",
  "work/secret.txt",
  "work2/b.css",
  "Downloads/evil.html",
  "Downloads/evil.css",
])
  put(p);
symlinkSync(join(home, ".ssh/id_rsa"), join(home, "work/link.js"));
symlinkSync(join(home, ".ssh"), join(home, "work/keys"));
symlinkSync(join(home, "work/a.css"), join(home, "work/same.css"));

const CASES: Array<[root: string, page: string, file: string, ok: boolean]> = [
  ["work", "docs/page.html", "a.css", true],
  ["work", "index.html", "img/p.PNG", true],
  ["work", "index.html", "same.css", true],
  ["work", "index.html", "link.js", false],
  ["work", "index.html", "keys/key.js", false],
  ["work", "index.html", ".env.js", false],
  ["work", "index.html", ".git/x.js", false],
  ["work", "index.html", "secret.txt", false],
  ["work", "index.html", "../work2/b.css", false],
  ["work", "index.html", "../photo.png", false],
  ["work", "index.html", "missing.css", false],
  ["work", "../Downloads/evil.html", "a.css", false],
  ["work", "../Downloads/evil.html", "../Downloads/evil.css", true],
  // The home folder (or wider) as a Space is no project.
  [".", "Downloads/evil.html", "photo.png", false],
  [".", "Downloads/evil.html", "Downloads/evil.css", true],
  ["..", `${home.split("/").pop()}/Downloads/evil.html`, `${home.split("/").pop()}/photo.png`, false],
];

test("a previewed page gets its own project's assets and nothing else", async () => {
  for (const [root, page, file, ok] of CASES) {
    const r = join(home, root);
    const got = await pageAsset(r, join(r, page), join(r, file), home).then(
      () => true,
      () => false,
    );
    assert.equal(got, ok, `${root} ${page} ${file}`);
  }
});

test("the same over plain ssh", { skip: process.platform === "win32" }, () => {
  for (const [root, page, file, ok] of CASES) {
    let got = "";
    try {
      got = execFileSync(
        "sh",
        ["-c", `cd ${q(join(home, root))} && ${remotePageAsset(page, file, q)} && cat -- "$f"`],
        { env: { ...process.env, HOME: home }, encoding: "utf8", stdio: "pipe" },
      );
    } catch {
      /* refused */
    }
    assert.equal(got !== "", ok, `${root} ${page} ${file}`);
  }
});
