import XCTest
import SQLite3
import CommonCrypto
@testable import Melon

final class ProfileImportTests: XCTestCase {
    var tmp: URL!

    override func setUpWithError() throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("melon-import-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }
    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: tmp) }

    // MARK: helpers
    func exec(_ db: URL, _ statements: [String]) {
        var h: OpaquePointer?
        XCTAssertEqual(sqlite3_open(db.path, &h), SQLITE_OK)
        for s in statements { XCTAssertEqual(sqlite3_exec(h, s, nil, nil, nil), SQLITE_OK, s) }
        sqlite3_close(h)
    }

    func encrypt(_ plain: String, key: Data) -> Data {
        let iv = [UInt8](repeating: 0x20, count: 16)
        let src = Array(plain.utf8)
        var out = [UInt8](repeating: 0, count: src.count + 16)
        var moved = 0
        let st = key.withUnsafeBytes { k in
            CCCrypt(CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                    k.baseAddress, key.count, iv, src, src.count, &out, out.count, &moved)
        }
        XCTAssertEqual(st, CCCryptorStatus(kCCSuccess))
        return Data("v10".utf8) + Data(out.prefix(moved))
    }

    // MARK: Chromium bookmarks
    func testChromiumBookmarksFolderStructure() throws {
        let json = """
        {"roots":{
          "bookmark_bar":{"type":"folder","name":"Bookmarks bar","children":[
            {"type":"url","name":"A","url":"https://a.example/","date_added":"13300000000000000"},
            {"type":"folder","name":"Dev","children":[
              {"type":"url","name":"B","url":"https://b.example/"},
              {"type":"folder","name":"Deep","children":[{"type":"url","name":"C","url":"http://c.example/"}]}]},
            {"type":"url","name":"js","url":"javascript:alert(1)"}]},
          "other":{"type":"folder","name":"Other bookmarks","children":[{"type":"url","name":"D","url":"https://d.example/"}]},
          "synced":{"type":"folder","name":"Mobile","children":[]}}}
        """
        let r = try ProfileImport.parseChromiumBookmarks(Data(json.utf8))
        XCTAssertEqual(r.map(\.url), ["https://a.example/", "https://b.example/", "http://c.example/", "https://d.example/"])
        XCTAssertEqual(r.map(\.folder), ["Bookmarks Bar", "Bookmarks Bar/Dev", "Bookmarks Bar/Dev/Deep", "Other Bookmarks"])
        XCTAssertEqual(r[0].dateAdded!, 13_300_000_000 - 11_644_473_600, accuracy: 0.001)
        XCTAssertNil(r[1].dateAdded)
    }

    func testChromiumBookmarksRejectsGarbage() {
        XCTAssertThrowsError(try ProfileImport.parseChromiumBookmarks(Data("{}".utf8)))
    }

    // MARK: Chromium history
    func testChromiumHistory() throws {
        let db = tmp.appendingPathComponent("History")
        exec(db, [
            "CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER DEFAULT 0)",
            "INSERT INTO urls(url,title,visit_count,typed_count,last_visit_time,hidden) VALUES('https://x.example/','X',5,0,13300000000000000,0)",
            "INSERT INTO urls(url,title,visit_count,typed_count,last_visit_time,hidden) VALUES('https://y.example/','',1,0,13300000100000000,0)",
            "INSERT INTO urls(url,title,visit_count,typed_count,last_visit_time,hidden) VALUES('chrome://settings/','S',1,0,13300000200000000,0)",
            "INSERT INTO urls(url,title,visit_count,typed_count,last_visit_time,hidden) VALUES('https://h.example/','H',1,0,13300000300000000,1)",
        ])
        let r = try ProfileImport.withSnapshot(of: db, what: "History") { try ProfileImport.parseChromiumHistory(db: $0) }
        XCTAssertEqual(r.map(\.url), ["https://y.example/", "https://x.example/"])
        XCTAssertEqual(r[1].visitCount, 5)
        XCTAssertEqual(r[0].title, "https://y.example/")   // empty title falls back to the URL
        XCTAssertEqual(r[1].lastVisit, 13_300_000_000 - 11_644_473_600, accuracy: 0.001)
    }

    // MARK: Chromium passwords
    func testKeyDerivationKnownVector() {
        // PBKDF2-HMAC-SHA1("peanuts", "saltysalt", 1003, 16), cross-checked against Python hashlib.
        let key = ProfileImport.chromiumKey(fromSafeStoragePassword: Data("peanuts".utf8))!
        XCTAssertEqual(key.map { String(format: "%02x", $0) }.joined(), "d9a09d499b4e1b7461f28e67972c6dbd")
    }

    func testLoginsDecryptAndBlocked() throws {
        let key = ProfileImport.chromiumKey(fromSafeStoragePassword: Data("hunter-safe-storage".utf8))!
        let db = tmp.appendingPathComponent("Login Data")
        exec(db, ["CREATE TABLE logins(origin_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)"])
        var h: OpaquePointer?; sqlite3_open(db.path, &h)
        func insert(_ origin: String, _ user: String, _ blob: Data, _ blocked: Int32) {
            var s: OpaquePointer?
            sqlite3_prepare_v2(h, "INSERT INTO logins VALUES(?,?,?,?)", -1, &s, nil)
            sqlite3_bind_text(s, 1, origin, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            sqlite3_bind_text(s, 2, user, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            _ = blob.withUnsafeBytes { sqlite3_bind_blob(s, 3, $0.baseAddress, Int32(blob.count), unsafeBitCast(-1, to: sqlite3_destructor_type.self)) }
            sqlite3_bind_int(s, 4, blocked)
            XCTAssertEqual(sqlite3_step(s), SQLITE_DONE); sqlite3_finalize(s)
        }
        insert("https://site.example/login?x=1", "alice", encrypt("s3cret-pässword", key: key), 0)
        insert("https://never.example/", "", Data(), 1)
        insert("android://abc@com.app/", "bob", encrypt("pw", key: key), 0)
        insert("https://bad.example/", "carol", Data("v10garbagegarbagegarbage!".utf8), 0)
        sqlite3_close(h)

        let r = try ProfileImport.parseChromiumLogins(db: db, key: key)
        XCTAssertEqual(r.logins.count, 2)
        XCTAssertEqual(r.logins[0].origin, "https://site.example")
        XCTAssertEqual(r.logins[0].username, "alice")
        XCTAssertEqual(r.logins[0].password, "s3cret-pässword")
        XCTAssertEqual(r.logins[0].engineEntry, ["origin": "https://site.example", "username": "alice", "password": "s3cret-pässword"])
        XCTAssertTrue(r.logins[1].blocked)
        XCTAssertEqual(r.logins[1].engineEntry, ["origin": "https://never.example", "blocked": "1"])
        XCTAssertEqual(r.undecryptable, 1)
        XCTAssertFalse("\(r.logins[0])".contains("s3cret"))   // redacted
    }

    func testLoginOrigin() {
        XCTAssertEqual(ProfileImport.loginOrigin("https://Example.com:8443/a?b"), "https://example.com:8443")
        XCTAssertNil(ProfileImport.loginOrigin("android://x@y/"))
    }

    // MARK: Profiles
    func testProfileDiscovery() throws {
        let fm = FileManager.default
        for d in ["Default", "Profile 2", "Crashpad"] { try fm.createDirectory(at: tmp.appendingPathComponent(d), withIntermediateDirectories: true) }
        fm.createFile(atPath: tmp.appendingPathComponent("Default/Bookmarks").path, contents: Data("{}".utf8))
        fm.createFile(atPath: tmp.appendingPathComponent("Profile 2/History").path, contents: Data())
        try Data(#"{"profile":{"info_cache":{"Default":{"name":"Person 1"},"Profile 2":{"name":"Work"}}}}"#.utf8)
            .write(to: tmp.appendingPathComponent("Local State"))
        let p = ProfileImport.chromiumProfiles(userData: tmp)
        XCTAssertEqual(p.map(\.id), ["Default", "Profile 2"])
        XCTAssertEqual(p.map(\.name), ["Person 1", "Work"])
    }

    // MARK: Safari
    func testSafariBookmarksPlist() throws {
        let plist: [String: Any] = [
            "WebBookmarkType": "WebBookmarkTypeList", "Title": "",
            "Children": [
                ["WebBookmarkType": "WebBookmarkTypeProxy", "Title": "History"],
                ["WebBookmarkType": "WebBookmarkTypeList", "Title": "BookmarksBar", "Children": [
                    ["WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "https://bar.example/", "URIDictionary": ["title": "Bar"]],
                    ["WebBookmarkType": "WebBookmarkTypeList", "Title": "Sub", "Children": [
                        ["WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "https://sub.example/", "URIDictionary": ["title": "Sub item"]]]]]],
                ["WebBookmarkType": "WebBookmarkTypeList", "Title": "BookmarksMenu", "Children": [
                    ["WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "https://menu.example/", "URIDictionary": ["title": "Menu"]]]],
                ["WebBookmarkType": "WebBookmarkTypeList", "Title": "com.apple.ReadingList", "Children": [
                    ["WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "https://read.example/", "URIDictionary": ["title": "Read"]]]],
                ["WebBookmarkType": "WebBookmarkTypeList", "Title": "Custom", "Children": [
                    ["WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "https://custom.example/", "URIDictionary": ["title": "C"]]]],
            ],
        ]
        for fmt in [PropertyListSerialization.PropertyListFormat.binary, .xml] {
            let data = try PropertyListSerialization.data(fromPropertyList: plist, format: fmt, options: 0)
            let r = try ProfileImport.parseSafariBookmarks(data)
            XCTAssertEqual(r.map(\.url), ["https://bar.example/", "https://sub.example/", "https://menu.example/", "https://custom.example/"])
            XCTAssertEqual(r.map(\.folder), ["Bookmarks Bar", "Bookmarks Bar/Sub", "Other Bookmarks", "Other Bookmarks/Custom"])
            XCTAssertEqual(r[0].title, "Bar")
        }
    }

    func testSafariHistoryDB() throws {
        let db = tmp.appendingPathComponent("History.db")
        exec(db, [
            "CREATE TABLE history_items(id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER)",
            "CREATE TABLE history_visits(id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, title TEXT)",
            "INSERT INTO history_items VALUES(1,'https://s.example/',7)",
            "INSERT INTO history_items VALUES(2,'file:///tmp/x',1)",
            "INSERT INTO history_visits VALUES(1,1,700000000.0,'Old')",
            "INSERT INTO history_visits VALUES(2,1,700000500.0,'New')",
            "INSERT INTO history_visits VALUES(3,2,700000900.0,'File')",
        ])
        let r = try ProfileImport.parseSafariHistory(db: db)
        XCTAssertEqual(r.count, 1)
        XCTAssertEqual(r[0].title, "New")
        XCTAssertEqual(r[0].visitCount, 7)
        XCTAssertEqual(r[0].lastVisit, 700_000_500 + 978_307_200, accuracy: 0.001)
    }

    // MARK: End to end (fake HOME) and error mapping
    func testCollectChromiumFromFakeHome() throws {
        let base = tmp.appendingPathComponent("Library/Application Support/Google/Chrome/Default", isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        try Data(#"{"roots":{"bookmark_bar":{"type":"folder","name":"b","children":[{"type":"url","name":"A","url":"https://a.example/"}]}}}"#.utf8)
            .write(to: base.appendingPathComponent("Bookmarks"))
        let p = ProfileImport.collect(source: .chrome, profile: ImportProfile(id: "Default", name: "x"), kinds: [.bookmarks, .history], home: tmp)
        XCTAssertEqual(p.bookmarks.count, 1)
        XCTAssertEqual(p.errors[.history], .notFound("History"))
        XCTAssertNil(p.errors[.bookmarks])
    }

    func testPermissionDeniedMapping() throws {
        let f = tmp.appendingPathComponent("locked.db")
        FileManager.default.createFile(atPath: f.path, contents: Data("x".utf8))
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: f.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: f.path) }
        XCTAssertThrowsError(try ProfileImport.readFile(f, what: "x")) { e in
            XCTAssertTrue((e as? ImportError)?.isPermissionDenied == true)
        }
    }

    // MARK: Store merge (dedupe on re-import)
    @MainActor func testStoreMergeDedupes() {
        setenv("MELON_APP_SUPPORT", tmp.appendingPathComponent("support").path, 1)
        let h = HistoryStore()
        let a = [LinkEntry(url: "https://a/", title: "A", faviconURL: nil, date: 100, visitCount: 3)]
        XCTAssertEqual(h.merge(a).added, 1)
        let again = h.merge([LinkEntry(url: "https://a/", title: "A", faviconURL: nil, date: 200, visitCount: 2)])
        XCTAssertEqual(again.added, 0); XCTAssertEqual(again.updated, 1)
        XCTAssertEqual(h.items[0].date, 200); XCTAssertEqual(h.items[0].visitCount, 3)
        XCTAssertEqual(h.merge(a).updated, 0)
        let b = BookmarksStore()
        XCTAssertEqual(b.merge([LinkEntry(url: "https://b/", title: "B", faviconURL: nil, date: 1)]).added, 1)
        XCTAssertEqual(b.merge([LinkEntry(url: "https://b/", title: "B", faviconURL: nil, date: 1)]).duplicates, 1)
    }
}
