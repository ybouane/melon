import assert from "node:assert/strict";
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSqlite } from "../src/remote/db.js";
import { decryptLinux, decryptWindows, findBrowsers, knownBrowsers, parseBookmarks, readChromium, type ChromiumBrowser } from "../src/modules/chromiumImport.js";

const webkit = (ms: number) => String((ms + 11_644_473_600_000) * 1000);

test("bookmarks: the bar is the toolbar, folders keep their path, non-web links are left out", () => {
  const b = parseBookmarks(
    JSON.stringify({
      roots: {
        bookmark_bar: { type: "folder", children: [{ type: "url", name: "Mail", url: "https://mail.example/", date_added: webkit(1_700_000_000_000) }, { type: "folder", name: "Dev", children: [{ type: "url", name: "Docs", url: "https://docs.example/" }] }] },
        other: { type: "folder", children: [{ type: "url", name: "Settings", url: "chrome://settings" }, { type: "url", name: "Misc", url: "http://misc.example/" }] },
      },
    }),
  );
  assert.deepEqual(b.map((x) => [x.title, x.path, x.inToolbar]), [["Mail", [], true], ["Docs", ["Dev"], true], ["Misc", [], false]]);
  assert.equal(b[0]!.added, 1_700_000_000_000);
});

test("Linux v10/v11 and Windows v10 logins decrypt; v20 is not readable", () => {
  const k = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const c = createCipheriv("aes-128-cbc", k, Buffer.alloc(16, 0x20));
  const blob = Buffer.concat([Buffer.from("v10"), c.update("hunter2", "utf8"), c.final()]);
  assert.equal(decryptLinux(blob, { v10: k }), "hunter2");
  assert.equal(decryptLinux(Buffer.concat([Buffer.from("v11"), blob.subarray(3)]), { v10: k }), null, "v11 with no keyring key");
  const key = Buffer.alloc(32, 7);
  const nonce = Buffer.alloc(12, 3);
  const g = createCipheriv("aes-256-gcm", key, nonce);
  const ct = Buffer.concat([g.update("s3cret", "utf8"), g.final()]);
  assert.equal(decryptWindows(Buffer.concat([Buffer.from("v10"), nonce, ct, g.getAuthTag()]), key), "s3cret");
  assert.equal(decryptWindows(Buffer.concat([Buffer.from("v20"), nonce, ct, g.getAuthTag()]), key), null);
});

test("profiles are found from Local State and snap/flatpak folders, and a profile is read end to end", () => {
  const home = mkdtempSync(join(tmpdir(), "melon-chrome-"));
  try {
    const dir = join(home, "snap", "chromium", "common", "chromium");
    mkdirSync(join(dir, "Default"), { recursive: true });
    mkdirSync(join(dir, "Profile 1"), { recursive: true });
    writeFileSync(join(dir, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Person 1" }, "Profile 1": { name: "Work" }, Gone: { name: "x" } } } }));
    mkdirSync(join(home, ".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser", "Default"), { recursive: true });
    writeFileSync(join(home, ".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser", "Default", "Preferences"), "{}");
    const found = findBrowsers({ home, platform: "linux" });
    assert.deepEqual(found.map((f) => [f.id, f.profiles.map((p) => p.name)]), [["chromium", ["Person 1", "Work"]], ["brave", ["Default"]]]);

    const p = join(dir, "Default");
    writeFileSync(join(p, "Bookmarks"), JSON.stringify({ roots: { bookmark_bar: { type: "folder", children: [{ type: "url", name: "A", url: "https://a.example/" }] } } }));
    const h = openSqlite(join(p, "History"));
    h.exec("CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER)");
    h.prepare("INSERT INTO urls (url, title, visit_count, typed_count, last_visit_time, hidden) VALUES (?,?,?,?,?,?)").run("https://a.example/", "A", 3, 1, webkit(1_700_000_000_000), 0);
    h.prepare("INSERT INTO urls (url, title, visit_count, typed_count, last_visit_time, hidden) VALUES (?,?,?,?,?,?)").run("chrome://flags", "Flags", 1, 0, webkit(1_700_000_000_000), 0);
    h.close();
    const l = openSqlite(join(p, "Login Data"));
    l.exec("CREATE TABLE logins (origin_url TEXT, action_url TEXT, username_element TEXT, username_value TEXT, password_element TEXT, password_value BLOB, signon_realm TEXT, blacklisted_by_user INTEGER)");
    const k = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
    const c = createCipheriv("aes-128-cbc", k, Buffer.alloc(16, 0x20));
    const enc = Buffer.concat([Buffer.from("v10"), c.update("pw1", "utf8"), c.final()]);
    l.prepare("INSERT INTO logins VALUES (?,?,?,?,?,?,?,?)").run("https://a.example/login", "https://a.example/go", "u", "ann", "p", enc, "https://a.example/", 0);
    l.prepare("INSERT INTO logins VALUES (?,?,?,?,?,?,?,?)").run("https://b.example/", "", "u", "bob", "p", Buffer.concat([Buffer.from("v20"), Buffer.alloc(40)]), "https://b.example/", 0);
    l.close();

    const b = knownBrowsers({ home, platform: "linux" }).find((x) => x.id === "chromium" && x.dir === dir) as ChromiumBrowser;
    const r = readChromium(b, "Default", ["favorites", "history", "passwords"]);
    assert.equal(r.bookmarks?.length, 1);
    assert.deepEqual(r.history?.map((x) => [x.url, x.visits, x.typed, x.last]), [["https://a.example/", 3, 1, 1_700_000_000_000]], "chrome:// pages are left out");
    assert.deepEqual(r.passwords?.map((x) => [x.origin, x.username, x.password]), [["https://a.example/login", "ann", "pw1"]]);
    assert.equal(r.passwordsSkipped?.count, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
