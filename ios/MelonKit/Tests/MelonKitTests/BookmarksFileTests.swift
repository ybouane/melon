import XCTest
@testable import MelonKit

final class BookmarksFileTests: XCTestCase {
    private func doc(_ body: String) -> Data {
        Data("<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n\(body)\n</DL><p>\n".utf8)
    }
    private func rows(_ data: Data) throws -> [String] {
        try BookmarksFile.parse(data).bookmarks.map { "\($0.title) | \($0.url) | \($0.path.joined(separator: "/"))" }
    }

    func testFoldersKeptAndToolbarAtTop() throws {
        let d = doc("""
        <DT><H3 ADD_DATE="1" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
        <DL><p>
          <DT><A HREF="https://mail.example/" ICON="data:image/png;base64,AAAA">Mail &amp; more</A>
          <DT><H3>Dev &lt;x&gt;</H3>
          <DL><p>
            <DT><A HREF='https://docs.example/a?b=1&amp;c=2'>Docs</A>
            <DD>A description
          </DL><p>
          <DT><A HREF="https://after.example/">After</A>
        </DL><p>
        <DT><A HREF=https://bare.example/>a > b</A>
        """)
        XCTAssertEqual(try rows(d), [
            "Mail & more | https://mail.example/ | ",
            "Docs | https://docs.example/a?b=1&c=2 | Dev <x>",
            "After | https://after.example/ | ",
            "a > b | https://bare.example/ | ",
        ])
    }

    func testOnlyWebAddresses() throws {
        let bad = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java&#x09;script:alert(1)", "&#106;avascript:alert(1)",
                   "data:text/html,<script>1</script>", "file:///etc/passwd", "chrome://settings", "melon://settings", "about:blank",
                   "ftp://x.example/", "//x.example/", "/relative", "http:x.example", "https://", ""]
        let d = doc(bad.map { "<DT><A HREF=\"\($0)\">x</A>" }.joined(separator: "\n") + "\n<DT><A HREF=\"HTTPS://ok.example/\">ok</A>\n<DT><A>none</A>")
        let r = try BookmarksFile.parse(d)
        XCTAssertEqual(r.bookmarks.map(\.url), ["HTTPS://ok.example/"])
        XCTAssertEqual(r.skipped, bad.count + 1)
    }

    func testLimits() throws {
        let many = doc((0..<(BookmarksFile.maxItems + 5)).map { "<DT><A HREF=\"https://x.example/\($0)\">\($0)</A>" }.joined())
        let m = try BookmarksFile.parse(many)
        XCTAssertEqual(m.bookmarks.count, BookmarksFile.maxItems)
        XCTAssertTrue(m.truncated)

        let deep = String(repeating: "<DT><H3>f</H3><DL>", count: 5_000) + "<DT><A HREF=\"https://deep.example/\">d</A>"
            + String(repeating: "</DL>", count: 5_000) + "<DT><A HREF=\"https://top.example/\">t</A>"
        let d = try BookmarksFile.parse(doc(deep)).bookmarks
        XCTAssertEqual(d[0].path.count, BookmarksFile.maxDepth)
        XCTAssertEqual(d[1].path, [])

        let long = try BookmarksFile.parse(doc("<DT><H3>\(String(repeating: "n", count: 10_000))</H3><DL><DT><A HREF=\"https://x.example/\">\(String(repeating: "t", count: 100_000))</A><DT><A HREF=\"https://x.example/\(String(repeating: "a", count: 100_000))\">u</A></DL>"))
        XCTAssertEqual(long.bookmarks.count, 1)
        XCTAssertEqual(long.bookmarks[0].title.count, BookmarksFile.maxTitle)
        XCTAssertEqual(long.bookmarks[0].path[0].count, BookmarksFile.maxFolderName)
        XCTAssertEqual(long.skipped, 1)

        XCTAssertThrowsError(try BookmarksFile.parse(Data(count: BookmarksFile.maxBytes + 1))) { XCTAssertEqual($0 as? BookmarksFile.Failure, .tooBig) }
    }

    func testMalformedInput() {
        var junk = ["", "<", "<<<<<<", "<A HREF=", "<A HREF=\"https://x.example/", "<!--", "<!-", "</", "{", "{}", "{\"roots\":1}",
                    "{\"roots\":{\"bookmark_bar\":{\"children\":[null,1,\"x\",{}]}}}", "&#;", "<DL></DL></DL>",
                    String(repeating: "<", count: 1_000_000), String(repeating: "<DL>", count: 200_000),
                    "<a " + String(repeating: "= ", count: 200_000) + ">",
                    String(repeating: "{\"a\":", count: 5_000) + "1" + String(repeating: "}", count: 5_000)].map { Data($0.utf8) }
        junk.append(Data([0xFF, 0xFE, 0x00, 0x3C, 0x61, 0x80]))
        for d in junk { XCTAssertThrowsError(try BookmarksFile.parse(d)) }
    }

    func testChromiumJSON() throws {
        let json = """
        {"roots":{"bookmark_bar":{"type":"folder","children":[
          {"type":"url","name":"Mail","url":"https://mail.example/"},
          {"type":"folder","name":"Dev","children":[{"type":"url","name":"Docs","url":"https://docs.example/"}]},
          {"type":"url","name":"Bad","url":"javascript:1"}]},
         "other":{"type":"folder","children":[{"type":"url","name":"Misc","url":"http://misc.example/"}]}}}
        """
        XCTAssertEqual(try rows(Data(json.utf8)), [
            "Mail | https://mail.example/ | ",
            "Docs | https://docs.example/ | Dev",
            "Misc | http://misc.example/ | Other Bookmarks",
        ])
    }

    func testReadRefusesWhatIsNotARegularFile() {
        XCTAssertThrowsError(try BookmarksFile.read(URL(fileURLWithPath: "/dev/zero")))
        XCTAssertThrowsError(try BookmarksFile.read(FileManager.default.temporaryDirectory))
    }
}
