import assert from "node:assert/strict";
import { test } from "node:test";
import { BOOKMARKS_FILE_LIMITS as L, parseBookmarksFile } from "../src/modules/bookmarksFile.js";

const doc = (body: string) => `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n${body}\n</DL><p>\n`;
const rows = (text: string) => parseBookmarksFile(text).bookmarks.map((b) => [b.title, b.url, b.path]);

test("an export keeps its folders; the toolbar's contents sit at the top", () => {
  const text = doc(`
    <DT><H3 ADD_DATE="1" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
    <DL><p>
      <DT><A HREF="https://mail.example/" ICON="data:image/png;base64,AAAA" ICON_URI="https://tracker.example/i.png">Mail &amp; more</A>
      <DT><H3>Dev &lt;x&gt;</H3>
      <DL><p>
        <DT><A HREF='https://docs.example/a?b=1&amp;c=2'>Docs</A>
        <DD>A description
      </DL><p>
      <DT><A HREF="https://after.example/">After</A>
    </DL><p>
    <DT><H3>Empty</H3>
    <DT><A HREF=https://bare.example/>a > b</A>`);
  assert.deepEqual(rows(text), [
    ["Mail & more", "https://mail.example/", []],
    ["Docs", "https://docs.example/a?b=1&c=2", ["Dev <x>"]],
    ["After", "https://after.example/", []],
    ["a > b", "https://bare.example/", []],
  ]);
});

test("only web addresses come out, however they are written", () => {
  const bad = [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java&#x09;script:alert(1)", "&#106;avascript:alert(1)",
    "data:text/html,<script>1</script>", "file:///etc/passwd", "chrome://settings", "melon://settings", "about:blank",
    "vbscript:x", "ftp://x.example/", "//x.example/", "/relative", "http:x.example", "https://", "https://exa\u0000mple.com/", "",
  ];
  const text = doc(bad.map((u) => `<DT><A HREF="${u}">x</A>`).join("\n") + `\n<DT><A HREF="HTTPS://OK.example">ok</A>\n<DT><A>no address</A>`);
  const r = parseBookmarksFile(text);
  assert.deepEqual(r.bookmarks.map((b) => b.url), ["https://ok.example/"]);
  assert.equal(r.skipped, bad.length + 1);
});

test("markup in the file is only text: nothing in scripts or comments is taken as more than a link", () => {
  const text = doc(`<!-- <DT><A HREF="https://comment.example/">c</A> -->
    <script>alert(1)</script><img src="https://beacon.example/x" onerror="alert(1)">
    <DT><A HREF="https://a.example/" onclick="x>y">T<img src=x onerror=alert(1)>itle</A>`);
  assert.deepEqual(rows(text), [["Title", "https://a.example/", []]]);
});

test("item, depth, folder and length limits", () => {
  const many = doc(Array.from({ length: L.items + 5 }, (_, i) => `<DT><A HREF="https://x.example/${i}">${i}</A>`).join("\n"));
  const m = parseBookmarksFile(many);
  assert.equal(m.bookmarks.length, L.items);
  assert.equal(m.truncated, true);

  const deep = "<DT><H3>f</H3><DL>".repeat(5_000) + '<DT><A HREF="https://deep.example/">d</A>' + "</DL>".repeat(5_000) + '<DT><A HREF="https://top.example/">t</A>';
  const d = parseBookmarksFile(doc(deep)).bookmarks;
  assert.equal(d[0]!.path.length, L.depth);
  assert.deepEqual(d[1]!.path, []);

  const folders = doc(Array.from({ length: L.folders + 10 }, (_, i) => `<DT><H3>f${i}</H3><DL><DT><A HREF="https://x.example/${i}">x</A></DL>`).join(""));
  assert.equal(new Set(parseBookmarksFile(folders).bookmarks.map((b) => b.path.join("/"))).size, L.folders + 1);

  const long = parseBookmarksFile(doc(`<DT><H3>${"n".repeat(10_000)}</H3><DL><DT><A HREF="https://x.example/">${"t".repeat(100_000)}</A><DT><A HREF="https://x.example/${"a".repeat(20_000)}">u</A></DL>`));
  assert.equal(long.bookmarks.length, 1);
  assert.equal(long.bookmarks[0]!.title.length, L.title);
  assert.equal(long.bookmarks[0]!.path[0]!.length, L.folderName);
  assert.equal(long.skipped, 1);

  assert.throws(() => parseBookmarksFile("a".repeat(L.chars + 1)), /too big/);
});

test("titles lose control and direction-override characters", () => {
  assert.equal(parseBookmarksFile(doc('<DT><A HREF="https://x.example/">a\u202eb\u001fc&#10;d&#x0;&#xD800;</A>')).bookmarks[0]!.title, "a b c d&#x0;&#xD800;");
});

test("malformed input is refused or read as far as it goes, quickly", () => {
  for (const junk of ["", "   ", "<", "<<<<<<", "<A HREF=", '<A HREF="https://x.example/', "<!--", "{", "{}", '{"roots":1}', '{"roots":{"bookmark_bar":{"children":[null,1,"x",{}]}}}', "\u0000\u0001\u0002", "<DL></DL></DL></DL>"])
    assert.throws(() => parseBookmarksFile(junk), Error, JSON.stringify(junk));
  const started = Date.now();
  for (const huge of ["<".repeat(2_000_000), "<a " + " ".repeat(2_000_000) + ">", "<a " + "x ".repeat(1_000_000) + ">", "<DL>".repeat(500_000), "&".repeat(2_000_000), "<a =\"".repeat(400_000)])
    assert.throws(() => parseBookmarksFile(huge));
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(rows('<A HREF="https://x.example/">unclosed'), [["unclosed", "https://x.example/", []]]);
});

test("a Chromium Bookmarks file: the bar at the top, the other roots as folders, deep nesting without recursion", () => {
  const url = (name: string, u: string) => ({ type: "url", name, url: u });
  const text = JSON.stringify({
    roots: {
      bookmark_bar: { type: "folder", children: [url("Mail", "https://mail.example/"), { type: "folder", name: "Dev", children: [url("Docs", "https://docs.example/")] }, url("Bad", "javascript:1")] },
      other: { type: "folder", children: [url("Misc", "http://misc.example/")] },
    },
  });
  assert.deepEqual(rows(text), [
    ["Mail", "https://mail.example/", []],
    ["Docs", "https://docs.example/", ["Dev"]],
    ["Misc", "http://misc.example/", ["Other Bookmarks"]],
  ]);
  let node = '{"type":"url","name":"d","url":"https://deep.example/"}';
  for (let i = 0; i < 3_000; i++) node = `{"type":"folder","name":"f","children":[${node}]}`;
  assert.equal(parseBookmarksFile(`{"roots":{"bookmark_bar":{"type":"folder","children":[${node}]}}}`).bookmarks[0]!.path.length, L.depth);
});
