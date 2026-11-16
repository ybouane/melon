import XCTest
import SQLite3
import CommonCrypto
import CryptoKit
@testable import Melon

/// Arc Spaces (themes, icons, profiles) and Chromium cookies, on small fixtures shaped like the real files.
final class ArcImportTests: XCTestCase {
    var tmp: URL!

    override func setUpWithError() throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("melon-arc-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }
    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tmp)
        unsetenv("MELON_IMPORT_HOME"); unsetenv("MELON_IMPORT_SAFE_STORAGE")
    }

    // MARK: Themes

    private func json(_ s: String) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any] ?? [:]
    }

    /// One color, opaque (full intensity): Flat, with Arc's grain and tone.
    func testSingleColorGrainyFlat() throws {
        let t = ProfileImport.arcTheme(json(#"""
        {"background":{"single":{"_0":{"contentOverBackgroundAppearance":"dark","isVibrant":true,
          "style":{"color":{"_0":{"blendedSingleColor":{"_0":{"translucencyStyle":"light",
            "modifiers":{"overlay":"grain","intensityFactor":1,"noiseFactor":0.7},
            "color":{"red":0.1,"green":0.1,"blue":0.1,"alpha":1,"colorSpace":"extendedSRGB"}}}}}}}}},
         "primaryColorPalette":{"midTone":{"red":0.59,"green":0.59,"blue":0.59}}}
        """#), dark: true)
        let theme = try XCTUnwrap(t)
        XCTAssertEqual(theme.accent, "1A1A1A")   // the color picked, not Arc's lighter mid tone
        XCTAssertNil(theme.accent2)
        XCTAssertEqual(theme.background.raw, "flat dark noise=0.70 see=0.50")
    }

    /// A vibrant theme at low intensity shows the desktop through: Glass, as see-through as the intensity leaves it.
    func testVibrantLowIntensityIsGlass() throws {
        let t = ProfileImport.arcTheme(json(#"""
        {"background":{"single":{"_0":{"contentOverBackgroundAppearance":"light","isVibrant":true,
          "style":{"color":{"_0":{"blendedSingleColor":{"_0":{
            "modifiers":{"overlay":"grain","intensityFactor":0.25,"noiseFactor":0.6},
            "color":{"red":-0.27,"green":0.57,"blue":-0.14,"alpha":1}}}}}}}}}}
        """#), dark: true)
        let theme = try XCTUnwrap(t)
        XCTAssertEqual(theme.accent, "009100")   // extended-sRGB channels clamp into range
        XCTAssertEqual(theme.background.style, .glass)
        XCTAssertEqual(theme.background.tone, .light)
        XCTAssertEqual(theme.background.seeThrough, 0.75, accuracy: 0.001)
    }

    /// A gradient that differs by appearance: the system's appearance picks one; both colors come over.
    func testAppearanceBasedGradient() throws {
        let wt = json(#"""
        {"background":{"appearanceBased":{
          "dark":{"contentOverBackgroundAppearance":"dark","isVibrant":false,"style":{"color":{"_0":{"blendedGradient":{"_0":{
            "baseColors":[{"red":0,"green":0,"blue":0.5},{"red":0.4,"green":0,"blue":0.5}],
            "modifiers":{"intensityFactor":0.8,"overlay":"grain","noiseFactor":0}}}}}}},
          "light":{"contentOverBackgroundAppearance":"light","isVibrant":false,"style":{"color":{"_0":{"blendedGradient":{"_0":{
            "baseColors":[{"red":0.8,"green":0.8,"blue":1},{"red":1,"green":0.9,"blue":0.9}],
            "modifiers":{"intensityFactor":0.5,"overlay":"grain","noiseFactor":0.2}}}}}}}}}}
        """#)
        let dark = try XCTUnwrap(ProfileImport.arcTheme(wt, dark: true))
        XCTAssertEqual(dark.accent, "000080"); XCTAssertEqual(dark.accent2, "660080")
        XCTAssertEqual(dark.background.raw, "flat dark noise=0.00 see=0.50")
        let light = try XCTUnwrap(ProfileImport.arcTheme(wt, dark: false))
        XCTAssertEqual(light.accent, "CCCCFF"); XCTAssertEqual(light.accent2, "FFE6E6")
        XCTAssertEqual(light.background.raw, "flat light noise=0.20 see=0.50")
        XCTAssertNil(ProfileImport.arcTheme(["primaryColorPalette": [:]], dark: true))
    }

    // MARK: Sidebar

    /// Every Space comes over, empty ones too; an Arc icon is kept by name; profiles are read for each Space.
    func testSpacesIconsAndProfiles() throws {
        let other = #"{"custom":{"_0":{"directoryBasename":"Profile 1","machineID":"M1"}}}"#
        let away = #"{"custom":{"_0":{"directoryBasename":"Profile 7","machineID":"M2"}}}"#
        let data = Data(#"""
        {"sidebar":{"containers":[{"global":{}},{"topAppsContainerIDs":[{"default":true},"TD",\#(other),"T1"],
          "spaces":["A",{"id":"A","title":"Work","profile":{"default":true},"customInfo":{"iconType":{"icon":"flash"}},"containerIDs":["pinned","PA","unpinned","UA"]},
                    "B",{"id":"B","title":"Empty","profile":{"default":true},"customInfo":{},"containerIDs":["pinned","PB","unpinned","UB"]},
                    "C",{"id":"C","title":"Rec","profile":\#(other),"customInfo":{"iconType":{"emoji_v2":"🎥","emoji":127909}},"containerIDs":["pinned","PC","unpinned","UC"]},
                    "D",{"id":"D","title":"Elsewhere","profile":\#(away),"customInfo":{"iconType":{"emoji":11036}},"containerIDs":[]}],
          "items":["TD",{"id":"TD","childrenIds":[],"data":{"itemContainer":{}}},"T1",{"id":"T1","childrenIds":["f"],"data":{"itemContainer":{}}},
            "f",{"id":"f","childrenIds":[],"data":{"tab":{"savedURL":"https://fav.test/","savedTitle":"F"}}},
            "PA",{"id":"PA","childrenIds":["t"],"data":{"itemContainer":{}}},"t",{"id":"t","childrenIds":[],"data":{"tab":{"savedURL":"https://t.test/","savedTitle":"T"}}},
            "UA",{"id":"UA","childrenIds":[],"data":{"itemContainer":{}}},"PB",{"id":"PB","childrenIds":[],"data":{"itemContainer":{}}},
            "UB",{"id":"UB","childrenIds":[],"data":{"itemContainer":{}}},"PC",{"id":"PC","childrenIds":[],"data":{"itemContainer":{}}},
            "UC",{"id":"UC","childrenIds":[],"data":{"itemContainer":{}}}]}]}}
        """#.utf8)
        let arc = try ProfileImport.parseArcSidebar(data)
        XCTAssertEqual(arc.spaces.map(\.title), ["Work", "Empty", "Rec", "Elsewhere"])
        XCTAssertEqual(arc.spaces[0].iconName, "flash"); XCTAssertNil(arc.spaces[0].emoji)
        XCTAssertTrue(arc.spaces[1].isEmpty)
        XCTAssertEqual(arc.spaces[2].emoji, "🎥")
        XCTAssertEqual(arc.spaces.map(\.profileDir), ["Default", "Default", "Profile 1", "Profile 7"])
        XCTAssertEqual(arc.favorites(for: arc.spaces[2]).map(\.url), ["https://fav.test/"])

        let def = ImportProfile(id: "Default", name: "Me"), rec = ImportProfile(id: "Profile 1", name: "Recording")
        // A Space of a profile that isn't on this Mac goes with Default.
        XCTAssertEqual(ProfileImport.arcSpaces(arc, chosen: [def, rec], all: [def, rec]).map(\.title), ["Work", "Empty", "Rec", "Elsewhere"])
        XCTAssertEqual(ProfileImport.arcSpaces(arc, chosen: [rec], all: [def, rec]).map(\.title), ["Rec"])
        XCTAssertEqual(ProfileImport.arcSpaces(arc, chosen: [def], all: [def, rec]).map(\.title), ["Work", "Empty", "Elsewhere"])
    }

    func testArcIconEmojiFallback() {
        XCTAssertEqual(ArcSpaceIcons.emoji(for: "flash"), "⚡️")
        XCTAssertEqual(ArcSpaceIcons.emoji(for: "planet-outline"), "🪐")
        XCTAssertEqual(ArcSpaceIcons.emoji(for: "airplane-sharp"), "✈️")
        XCTAssertEqual(ArcSpaceIcons.emoji(for: "cloud-done-outline"), "☁️")
        XCTAssertEqual(ArcSpaceIcons.emoji(for: "people-circle"), "👥")
        XCTAssertEqual(ArcSpaceIcons.emoji(for: "logo-github"), "🐙")
        XCTAssertNil(ArcSpaceIcons.emoji(for: "no-such-icon"))
    }

    // MARK: Cookies

    private func encrypt(_ plain: Data, key: Data) -> Data {
        let iv = [UInt8](repeating: 0x20, count: 16)
        let src = [UInt8](plain)
        var out = [UInt8](repeating: 0, count: src.count + 16)
        var moved = 0
        let st = key.withUnsafeBytes { k in
            CCCrypt(CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                    k.baseAddress, key.count, iv, src, src.count, &out, out.count, &moved)
        }
        XCTAssertEqual(st, CCCryptorStatus(kCCSuccess))
        return Data("v10".utf8) + Data(out.prefix(moved))
    }

    /// micros since 1601 for a date.
    private func webkit(_ d: Date) -> Int64 { Int64((d.timeIntervalSince1970 + ProfileImport.epochDeltaWebKit) * 1_000_000) }

    /// A Cookies database as Chromium writes it (schema of version 24), with `rows` of (host, name, plain value,
    /// encrypt?, expires, secure, httpOnly, sameSite, topFrameSiteKey).
    private func makeCookies(_ db: URL, version: Int, key: Data,
                             _ rows: [(host: String, name: String, value: String, encrypted: Bool, expires: Date?, secure: Bool, httpOnly: Bool, sameSite: Int, top: String)]) {
        var h: OpaquePointer?
        XCTAssertEqual(sqlite3_open(db.path, &h), SQLITE_OK)
        for s in ["CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)",
                  "INSERT INTO meta VALUES('version','\(version)')",
                  """
                  CREATE TABLE cookies(creation_utc INTEGER NOT NULL,host_key TEXT NOT NULL,top_frame_site_key TEXT NOT NULL,name TEXT NOT NULL,
                  value TEXT NOT NULL,encrypted_value BLOB NOT NULL,path TEXT NOT NULL,expires_utc INTEGER NOT NULL,is_secure INTEGER NOT NULL,
                  is_httponly INTEGER NOT NULL,last_access_utc INTEGER NOT NULL,has_expires INTEGER NOT NULL,is_persistent INTEGER NOT NULL,
                  priority INTEGER NOT NULL,samesite INTEGER NOT NULL,source_scheme INTEGER NOT NULL,source_port INTEGER NOT NULL,
                  last_update_utc INTEGER NOT NULL,source_type INTEGER NOT NULL,has_cross_site_ancestor INTEGER NOT NULL)
                  """] {
            XCTAssertEqual(sqlite3_exec(h, s, nil, nil, nil), SQLITE_OK, s)
        }
        let created = webkit(Date(timeIntervalSince1970: 1_700_000_000))
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for r in rows {
            var st: OpaquePointer?
            XCTAssertEqual(sqlite3_prepare_v2(h, "INSERT INTO cookies VALUES(?,?,?,?,?,?,'/',?,?,?,?,?,1,1,?,2,443,?,1,0)", -1, &st, nil), SQLITE_OK)
            var plain = Data(r.value.utf8)
            if version >= 24 { plain = Data(SHA256.hash(data: Data(r.host.utf8))) + plain }
            let blob = r.encrypted ? encrypt(plain, key: key) : Data()
            sqlite3_bind_int64(st, 1, created)
            sqlite3_bind_text(st, 2, r.host, -1, transient)
            sqlite3_bind_text(st, 3, r.top, -1, transient)
            sqlite3_bind_text(st, 4, r.name, -1, transient)
            sqlite3_bind_text(st, 5, r.encrypted ? "" : r.value, -1, transient)
            _ = blob.withUnsafeBytes { sqlite3_bind_blob(st, 6, $0.baseAddress, Int32(blob.count), transient) }
            sqlite3_bind_int64(st, 7, r.expires.map(webkit) ?? 0)
            sqlite3_bind_int(st, 8, r.secure ? 1 : 0)
            sqlite3_bind_int(st, 9, r.httpOnly ? 1 : 0)
            sqlite3_bind_int64(st, 10, created)
            sqlite3_bind_int(st, 11, r.expires == nil ? 0 : 1)
            sqlite3_bind_int(st, 12, Int32(r.sameSite))
            sqlite3_bind_int64(st, 13, created)
            XCTAssertEqual(sqlite3_step(st), SQLITE_DONE)
            sqlite3_finalize(st)
        }
        sqlite3_close(h)
    }

    func testCookiesDecryptDropDomainHashAndExpired() throws {
        let key = ProfileImport.chromiumKey(fromSafeStoragePassword: Data("fixture-safe-storage".utf8))!
        let db = tmp.appendingPathComponent("Cookies")
        let later = Date().addingTimeInterval(86_400 * 30), earlier = Date().addingTimeInterval(-86_400)
        makeCookies(db, version: 24, key: key, [
            (".site.test", "session", "abc=123;ü", true, later, true, true, 1, ""),
            ("app.test", "plain", "visible", false, nil, false, false, -1, ""),
            (".old.test", "gone", "x", true, earlier, true, false, 0, ""),
            ("embed.test", "chip", "p", true, later, true, false, 0, "https://top.test"),
        ])
        let r = try ProfileImport.parseChromiumCookies(db: db, key: key)
        XCTAssertEqual(r.undecryptable, 0)
        XCTAssertEqual(r.cookies.map(\.name), ["session", "plain", "chip"])
        let s = r.cookies[0]
        XCTAssertEqual(s.value, "abc=123;ü"); XCTAssertEqual(s.domain, ".site.test"); XCTAssertEqual(s.path, "/")
        XCTAssertTrue(s.secure); XCTAssertTrue(s.httpOnly); XCTAssertEqual(s.sameSite, 1)
        XCTAssertEqual(s.sourceScheme, 2); XCTAssertEqual(s.sourcePort, 443); XCTAssertEqual(s.sourceType, 1)
        XCTAssertEqual(s.expires, webkit(later))
        XCTAssertEqual(r.cookies[1].value, "visible"); XCTAssertEqual(r.cookies[1].sameSite, -1)
        XCTAssertEqual(r.cookies[2].topFrameSiteKey, "https://top.test")
        XCTAssertEqual(s.engineEntry["value"] as? String, "abc=123;ü")
        XCTAssertEqual((s.engineEntry["expires"] as? NSNumber)?.int64Value, webkit(later))
        XCTAssertFalse("\(s)".contains("abc"))   // redacted
        // A wrong key decrypts nothing.
        let wrong = ProfileImport.chromiumKey(fromSafeStoragePassword: Data("other".utf8))!
        let w = try ProfileImport.parseChromiumCookies(db: db, key: wrong)
        XCTAssertEqual(w.cookies.map(\.name), ["plain"])
        XCTAssertEqual(w.undecryptable, 2)
    }

    /// Before version 24 the encrypted value is the cookie's value alone.
    func testCookiesBeforeVersion24() throws {
        let key = ProfileImport.chromiumKey(fromSafeStoragePassword: Data("fixture".utf8))!
        let db = tmp.appendingPathComponent("Cookies")
        makeCookies(db, version: 23, key: key, [("a.test", "n", "v", true, nil, false, false, 0, "")])
        XCTAssertEqual(try ProfileImport.parseChromiumCookies(db: db, key: key).cookies.map(\.value), ["v"])
    }

    /// Each Arc profile's cookies and passwords stay apart in the payload (so each can land in its own Melon profile),
    /// and the Keychain secret comes from MELON_IMPORT_SAFE_STORAGE for a fake home.
    func testCollectKeepsProfilesApart() throws {
        let secret = "fixture-arc-safe-storage"
        let key = ProfileImport.chromiumKey(fromSafeStoragePassword: Data(secret.utf8))!
        let userData = tmp.appendingPathComponent("Library/Application Support/Arc/User Data")
        for (dir, host) in [("Default", "home.test"), ("Profile 1", "rec.test")] {
            let d = userData.appendingPathComponent(dir)
            try FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
            makeCookies(d.appendingPathComponent("Cookies"), version: 24, key: key,
                        [(host, "sid", "s-\(dir)", true, Date().addingTimeInterval(3600), true, true, 0, "")])
            try Data("{}".utf8).write(to: d.appendingPathComponent("Bookmarks"))
        }
        setenv("MELON_IMPORT_HOME", tmp.path, 1)
        setenv("MELON_IMPORT_SAFE_STORAGE", secret, 1)
        let profiles = ProfileImport.profiles(for: .arc, home: tmp)
        XCTAssertEqual(profiles.map(\.id), ["Default", "Profile 1"])
        let p = ProfileImport.collect(source: .arc, profiles: profiles, kinds: [.cookies], home: tmp)
        XCTAssertNil(p.errors[.cookies])
        XCTAssertEqual(p.cookies.map(\.domain), ["home.test", "rec.test"])
        XCTAssertEqual(p.perProfile["Default"]?.cookies.map(\.value), ["s-Default"])
        XCTAssertEqual(p.perProfile["Profile 1"]?.cookies.map(\.value), ["s-Profile 1"])
        XCTAssertEqual(ProfileImport.preview(source: .arc, profiles: profiles, home: tmp).counts[.cookies], 2)
    }
}
