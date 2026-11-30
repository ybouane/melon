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
        // Another Mac saw it later under another title: that title wins; an older one never does.
        XCTAssertEqual(h.merge([LinkEntry(url: "https://a/", title: "A — long", faviconURL: nil, date: 300, visitCount: 1)]).updated, 1)
        XCTAssertEqual(h.items[0].title, "A — long")
        XCTAssertEqual(h.merge([LinkEntry(url: "https://a/", title: "A old", faviconURL: nil, date: 250, visitCount: 1)]).updated, 0)
    }

    // MARK: Firefox, extensions, Arc
    func testFirefoxProfilesAndPlaces() throws {
        let ff = tmp.appendingPathComponent("Library/Application Support/Firefox", isDirectory: true)
        let prof = ff.appendingPathComponent("Profiles/abc.default-release", isDirectory: true)
        try FileManager.default.createDirectory(at: prof, withIntermediateDirectories: true)
        try "[Profile0]\nName=default-release\nIsRelative=1\nPath=Profiles/abc.default-release\n\n[Install123]\nDefault=Profiles/abc.default-release\n"
            .write(to: ff.appendingPathComponent("profiles.ini"), atomically: true, encoding: .utf8)
        let db = prof.appendingPathComponent("places.sqlite")
        exec(db, [
            "CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, hidden INTEGER, last_visit_date INTEGER)",
            "CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, position INTEGER, title TEXT, dateAdded INTEGER, guid TEXT)",
            "INSERT INTO moz_places VALUES (1, 'https://a.example/', 'A', 3, 0, 1700000000000000), (2, 'https://b.example/', 'B', 0, 0, NULL), (3, 'place:x', NULL, 1, 0, 1)",
            "INSERT INTO moz_bookmarks VALUES (1, 2, NULL, 0, 0, '', 0, 'root________'), (2, 2, NULL, 1, 0, 'toolbar', 0, 'toolbar_____'),"
                + " (3, 2, NULL, 2, 0, 'Dev', 0, 'f1'), (4, 1, 1, 3, 0, 'Site A', 1600000000000000, 'b1'), (5, 1, 2, 2, 1, '', 0, 'b2')",
        ])
        XCTAssertEqual(ProfileImport.profiles(for: .firefox, home: tmp).map(\.id), ["Profiles/abc.default-release"])
        let p = ProfileImport.collect(source: .firefox, profile: ImportProfile(id: "Profiles/abc.default-release", name: "x"),
                                      kinds: [.bookmarks, .history, .passwords], home: tmp)
        XCTAssertEqual(p.bookmarks.map(\.folder), ["Bookmarks Bar", "Bookmarks Bar/Dev"])
        XCTAssertEqual(p.bookmarks.first { $0.url == "https://a.example/" }?.title, "Site A")
        XCTAssertEqual(p.history.map(\.url), ["https://a.example/"])
        XCTAssertEqual(p.history.first?.lastVisit ?? 0, 1_700_000_000, accuracy: 0.001)
        XCTAssertNotNil(p.errors[.passwords])
    }

    func testChromiumExtensionsSkipBuiltInsAndDisabled() throws {
        let prof = tmp.appendingPathComponent("prof", isDirectory: true)
        try FileManager.default.createDirectory(at: prof, withIntermediateDirectories: true)
        let a = String(repeating: "a", count: 32), b = String(repeating: "b", count: 32), c = String(repeating: "c", count: 32)
        let prefs: [String: Any] = ["extensions": ["settings": [
            a: ["from_webstore": true, "location": 1, "manifest": ["name": "Alpha"]],
            b: ["from_webstore": true, "location": 1, "disable_reasons": [1], "manifest": ["name": "Off"]],
            c: ["from_webstore": false, "location": 4, "manifest": ["name": "Unpacked"]],
            "ghbmnnjooekpmoecnnnilnnbdlolhkhi": ["from_webstore": true, "location": 6, "manifest": ["name": "Docs Offline"]],
        ]]]
        try JSONSerialization.data(withJSONObject: prefs).write(to: prof.appendingPathComponent("Secure Preferences"))
        XCTAssertEqual(ProfileImport.chromiumExtensions(profileDir: prof), [ImportedExtension(id: a, name: "Alpha")])
    }

    func testArcSidebar() throws {
        let json = #"""
        {"sidebar":{"containers":[{"global":{}},{"topAppsContainerIDs":[{"default":true},"top"],
          "spaces":["s1",{"id":"s1","title":"Work","customInfo":{"iconType":{"emoji_v2":"💼"},
            "windowTheme":{"primaryColorPalette":{"midTone":{"red":1,"green":0.5,"blue":0}}}},
            "containerIDs":["unpinned","u1","pinned","p1"]}],
          "items":["top",{"id":"top","childrenIds":["f"],"data":{"itemContainer":{}}},
            "f",{"id":"f","childrenIds":[],"data":{"tab":{"savedURL":"https://fav.example/","savedTitle":"Fav"}}},
            "p1",{"id":"p1","childrenIds":["t1","l1"],"data":{"itemContainer":{}}},
            "t1",{"id":"t1","title":"Renamed","childrenIds":[],"data":{"tab":{"savedURL":"https://one.example/","savedTitle":"One"}}},
            "l1",{"id":"l1","title":"Docs","childrenIds":["t2","x","l2"],"data":{"list":{}}},
            "t2",{"id":"t2","childrenIds":[],"data":{"tab":{"savedURL":"https://two.example/","savedTitle":"Two"}}},
            "l2",{"id":"l2","title":"Deep","childrenIds":["t4"],"data":{"list":{}}},
            "t4",{"id":"t4","childrenIds":[],"data":{"tab":{"savedURL":"https://four.example/","savedTitle":"Four"}}},
            "x",{"id":"x","childrenIds":[],"data":{"tab":{"savedURL":"chrome://settings","savedTitle":"S"}}},
            "u1",{"id":"u1","childrenIds":["t3"],"data":{"itemContainer":{}}},
            "t3",{"id":"t3","childrenIds":[],"data":{"tab":{"savedURL":"https://three.example/","savedTitle":"Three"}}}]}]}}
        """#
        let arc = try ProfileImport.parseArcSidebar(Data(json.utf8))
        XCTAssertEqual(arc.spaces.count, 1)
        let s = arc.spaces[0]
        XCTAssertEqual(s.title, "Work"); XCTAssertEqual(s.emoji, "💼"); XCTAssertEqual(s.colorHex, "FF8000")
        // The pinned section keeps its order and nesting, and a renamed tab keeps its name.
        guard s.pinned.count == 2, case .tab(let one) = s.pinned[0], case .folder(let docs) = s.pinned[1] else {
            return XCTFail("pinned section: \(s.pinned)")
        }
        XCTAssertEqual(one.title, "Renamed"); XCTAssertEqual(one.customTitle, "Renamed")
        XCTAssertEqual(docs.name, "Docs")
        guard docs.items.count == 2, case .tab(let two) = docs.items[0], case .folder(let deep) = docs.items[1] else {
            return XCTFail("folder: \(docs.items)")
        }
        XCTAssertEqual(two.url, "https://two.example/"); XCTAssertNil(two.customTitle)
        XCTAssertEqual(deep.name, "Deep"); XCTAssertEqual(deep.items.flatMap(\.tabs).map(\.url), ["https://four.example/"])
        XCTAssertEqual(s.pinnedTabs.map(\.url), ["https://one.example/", "https://two.example/", "https://four.example/"])
        XCTAssertEqual(s.open.map(\.url), ["https://three.example/"])
        XCTAssertEqual(arc.favorites.map(\.url), ["https://fav.example/"])
        XCTAssertEqual(ProfileImport.stableUUID("arc", "s1"), ProfileImport.stableUUID("arc", "s1"))
        XCTAssertNotEqual(ProfileImport.stableUUID("arc", "s1"), ProfileImport.stableUUID("arc", "s2"))
    }

    /// Arc's real layout: Favorites live in the top-apps containers (one per profile), each Space's pinned container holds
    /// its pinned tabs, folders and splits, and the unpinned one Today. Only the top-apps tabs are Favorites.
    func testArcFavoritesPinnedAndTodayAcrossSpaces() throws {
        func tab(_ id: String, _ parent: String) -> String {
            #""\#(id)",{"id":"\#(id)","parentID":"\#(parent)","childrenIds":[],"data":{"tab":{"savedURL":"https://\#(id.lowercased()).test/","savedTitle":"\#(id)"}}}"#
        }
        func box(_ id: String, _ kids: [String], _ data: String = #"{"itemContainer":{}}"#) -> String {
            #""\#(id)",{"id":"\#(id)","title":"\#(id)","childrenIds":[\#(kids.map { "\"\($0)\"" }.joined(separator: ","))],"data":\#(data)}"#
        }
        let custom = #"{"custom":{"_0":{"directoryBasename":"Profile 1","machineID":"M"}}}"#
        let items = [
            box("TOPD", ["F1", "F2"]), tab("F1", "TOPD"), tab("F2", "TOPD"),
            box("TOPC", ["F3"]), tab("F3", "TOPC"),
            box("PA", ["P1", "P2", "L1", "SP1"]), tab("P1", "PA"), tab("P2", "PA"),
            box("L1", ["P3"], #"{"list":{}}"#), tab("P3", "L1"),
            box("SP1", ["P4", "P5"], #"{"splitView":{}}"#), tab("P4", "SP1"), tab("P5", "SP1"),
            box("UA", ["T1", "T2", "SP2"]), tab("T1", "UA"), tab("T2", "UA"),
            box("SP2", ["T3"], #"{"splitView":{}}"#), tab("T3", "SP2"),
            box("PB", ["P6"]), tab("P6", "PB"), box("UB", ["T4"]), tab("T4", "UB"),
        ].joined(separator: ",")
        let json = #"""
        {"sidebar":{"containers":[{"global":{}},{"topAppsContainerIDs":[{"default":{}},"TOPD",\#(custom),"TOPC"],
          "spaces":["SA",{"id":"SA","title":"Alpha","profile":{"default":{}},"containerIDs":["pinned","PA","unpinned","UA"]},
                    "SB",{"id":"SB","title":"Beta","profile":\#(custom),"containerIDs":["pinned","PB","unpinned","UB"]}],
          "items":[\#(items)]}]}}
        """#
        let arc = try ProfileImport.parseArcSidebar(Data(json.utf8))
        XCTAssertEqual(arc.spaces.map(\.title), ["Alpha", "Beta"])
        let (a, b) = (arc.spaces[0], arc.spaces[1])
        XCTAssertEqual(arc.favorites(for: a).map(\.id), ["F1", "F2"])
        XCTAssertEqual(arc.favorites(for: b).map(\.id), ["F3"])
        XCTAssertEqual(a.pinnedTabs.map(\.id), ["P1", "P2", "P3", "P4", "P5"])
        XCTAssertEqual(a.open.map(\.id), ["T1", "T2", "T3"])
        XCTAssertEqual(b.pinnedTabs.map(\.id), ["P6"])
        XCTAssertEqual(b.open.map(\.id), ["T4"])
        let favorites = Set(arc.allFavorites.map(\.id)), pinned = Set(arc.spaces.flatMap(\.pinnedTabs).map(\.id))
        XCTAssertTrue(favorites.isDisjoint(with: pinned))
    }

    func testAllProfilesInOnePass() throws {
        let userData = tmp.appendingPathComponent("Library/Application Support/Google/Chrome")
        func bookmarks(_ url: String) -> Data {
            Data(#"{"roots":{"bookmark_bar":{"type":"folder","children":[{"type":"url","name":"x","url":"\#(url)"}]}}}"#.utf8)
        }
        for (dir, url) in [("Default", "https://a.example/"), ("Profile 1", "https://b.example/")] {
            let d = userData.appendingPathComponent(dir)
            try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
            try bookmarks(url).write(to: d.appendingPathComponent("Bookmarks"))
        }
        let profiles = ProfileImport.profiles(for: .chrome, home: tmp)
        XCTAssertEqual(profiles.map(\.id), ["Default", "Profile 1"])
        let p = ProfileImport.collect(source: .chrome, profiles: profiles, kinds: [.bookmarks, .history], home: tmp)
        XCTAssertEqual(p.bookmarks.map(\.url), ["https://a.example/", "https://b.example/"])
        XCTAssertEqual(p.bookmarks.map(\.path), [["Default", "Bookmarks Bar"], ["Profile 1", "Bookmarks Bar"]])
        // Neither profile has a History file, so that kind fails once for the whole import.
        XCTAssertEqual(p.errors[.history], .notFound("History"))
        XCTAssertNil(p.errors[.bookmarks])
        XCTAssertEqual(ProfileImport.preview(source: .chrome, profiles: profiles, home: tmp).counts[.bookmarks], 2)
    }

    /// A session log: two windows (one a popup), a pinned tab, a moved tab, a closed tab and a tab whose current page
    /// is an earlier navigation, encoded the way Chrome writes it.
    func testChromeSessionTabs() throws {
        var d = Data("SNSS".utf8) + le32(3)
        func cmd(_ id: UInt8, _ body: Data) { d += le16(UInt16(body.count + 1)) + Data([id]) + body }
        func str(_ s: String) -> Data { let b = Data(s.utf8); return le32(Int32(b.count)) + b + Data(count: (4 - b.count % 4) % 4) }
        func str16(_ s: String) -> Data {
            let u = Array(s.utf16); var b = le32(Int32(u.count))
            for c in u { b += le16(c) }
            return b + Data(count: (4 - (u.count * 2) % 4) % 4)
        }
        func nav(_ tab: Int32, _ i: Int32, _ url: String, _ title: String) {
            let body = le32(tab) + le32(i) + str(url) + str16(title)
            cmd(6, le32(Int32(body.count)) + body)
        }
        cmd(9, le32(1) + le32(0)); cmd(9, le32(2) + le32(1))   // window 1 normal, window 2 a popup
        for (t, i) in [(10, 1), (11, 0), (12, 2), (13, 3)] as [(Int32, Int32)] { cmd(0, le32(1) + le32(t)); cmd(2, le32(t) + le32(i)) }
        cmd(0, le32(2) + le32(20))
        nav(10, 0, "https://b.example/", "B"); cmd(7, le32(10) + le32(0))
        nav(11, 0, "https://a.example/", "A"); cmd(7, le32(11) + le32(0))
        nav(12, 0, "https://first.example/", "First"); nav(12, 1, "https://later.example/", "Later"); cmd(7, le32(12) + le32(0))
        nav(13, 0, "https://gone.example/", "Gone"); cmd(16, le32(13) + Data(count: 12))
        nav(20, 0, "https://popup.example/", "Popup")
        cmd(12, le32(12) + Data([1, 0, 0, 0]))
        let tabs = try ChromeSessions.parse(d)
        XCTAssertEqual(tabs.map(\.url), ["https://first.example/", "https://a.example/", "https://b.example/"])
        XCTAssertEqual(tabs.map(\.pinned), [true, false, false])
        XCTAssertEqual(tabs.map(\.title), ["First", "A", "B"])
    }

    private func le32(_ v: Int32) -> Data { withUnsafeBytes(of: v.littleEndian) { Data($0) } }
    private func le16(_ v: UInt16) -> Data { withUnsafeBytes(of: v.littleEndian) { Data($0) } }

    func testArcTabsAreNotAlsoBookmarks() {
        var p = ImportPayload(requested: [.bookmarks, .spaces])
        p.bookmarks = ["https://pinned.example/", "https://fav.example/", "https://only-bookmark.example/"]
            .map { ImportedBookmark(url: $0, title: $0, path: ["Bookmarks Bar"], dateAdded: nil) }
        var space = ArcSidebar.Space(id: "s", title: "Home")
        space.pinned = [.folder(.init(id: "f", name: "F", items: [.tab(.init(id: "t1", url: "https://pinned.example/", title: "Pinned"))]))]
        p.arc = ArcSidebar(spaces: [space], favorites: [.init(id: "t2", url: "https://fav.example/", title: "Fav")])
        ProfileImport.dropArcTabBookmarks(&p)
        XCTAssertEqual(p.bookmarks.map(\.url), ["https://only-bookmark.example/"])
    }
}
