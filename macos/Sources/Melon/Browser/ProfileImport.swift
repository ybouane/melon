import Foundation
import SQLite3
import Security
import CommonCrypto
import CryptoKit

// Profile import (bookmarks / history / passwords) from Chrome, Arc, Brave, Edge (Chromium on-disk format)
// and Safari. Mirrors chrome/browser/importer semantics: bookmark-bar / other folder structure, visit
// counts + last-visit times for history, dedupe on re-import (the stores merge by URL).
//
// Everything here is pure / nonisolated so it can run off the main thread and be unit-tested against fixture
// files. Secrets: decrypted passwords only ever live in `ImportedLogin` (whose description is redacted) on the
// way to the engine import call; nothing here logs them.

// MARK: - Model

enum ImportSource: String, CaseIterable, Identifiable {
    case chrome, arc, dia, brave, edge, vivaldi, opera, chromium, firefox, safari
    var id: String { rawValue }

    var title: String {
        switch self {
        case .chrome: return "Google Chrome"
        case .arc: return "Arc"
        case .dia: return "Dia"
        case .brave: return "Brave"
        case .edge: return "Microsoft Edge"
        case .vivaldi: return "Vivaldi"
        case .opera: return "Opera"
        case .chromium: return "Chromium"
        case .firefox: return "Firefox"
        case .safari: return "Safari"
        }
    }

    /// The app, to find it installed and show its icon.
    var bundleId: String {
        switch self {
        case .chrome: return "com.google.Chrome"
        case .arc: return "company.thebrowser.Browser"
        case .dia: return "company.thebrowser.dia"
        case .brave: return "com.brave.Browser"
        case .edge: return "com.microsoft.edgemac"
        case .vivaldi: return "com.vivaldi.Vivaldi"
        case .opera: return "com.operasoftware.Opera"
        case .chromium: return "org.chromium.Chromium"
        case .firefox: return "org.mozilla.firefox"
        case .safari: return "com.apple.Safari"
        }
    }

    var isChromium: Bool { self != .safari && self != .firefox }

    /// `User Data` directory (relative to ~/Library/Application Support) for Chromium-format sources; Firefox's
    /// profiles directory for Firefox.
    var dataDirComponent: String? {
        switch self {
        case .chrome: return "Google/Chrome"
        case .arc: return "Arc/User Data"
        case .dia: return "Dia/User Data"
        case .brave: return "BraveSoftware/Brave-Browser"
        case .edge: return "Microsoft Edge"
        case .vivaldi: return "Vivaldi"
        case .opera: return "com.operasoftware.Opera"
        case .chromium: return "Chromium"
        case .firefox: return "Firefox"
        case .safari: return nil
        }
    }

    /// Keychain "<Browser> Safe Storage" item that wraps the Login Data encryption key.
    var safeStorage: (service: String, account: String)? {
        switch self {
        case .chrome: return ("Chrome Safe Storage", "Chrome")
        case .arc: return ("Arc Safe Storage", "Arc")
        case .dia: return ("Dia Safe Storage", "Dia")
        case .brave: return ("Brave Safe Storage", "Brave")
        case .edge: return ("Microsoft Edge Safe Storage", "Microsoft Edge")
        case .vivaldi: return ("Vivaldi Safe Storage", "Vivaldi")
        case .opera: return ("Opera Safe Storage", "Opera")
        case .chromium: return ("Chromium Safe Storage", "Chromium")
        case .firefox, .safari: return nil
        }
    }

    var supportsPasswords: Bool { isChromium }

    /// What can be brought over from this browser.
    func supports(_ kind: ImportKind) -> Bool {
        switch kind {
        case .bookmarks, .history: return true
        case .passwords, .cookies, .extensions: return isChromium
        case .tabs: return isChromium && self != .arc   // Arc's tabs come with its Spaces
        case .spaces: return self == .arc
        }
    }

    func dataDir(home: URL = ProfileImport.userHome) -> URL? {
        dataDirComponent.map { home.appendingPathComponent("Library/Application Support/\($0)", isDirectory: true) }
    }

    func isInstalled(home: URL = ProfileImport.userHome) -> Bool {
        if self == .safari { return true }   // can't probe ~/Library/Safari without Full Disk Access
        if self == .firefox {
            return dataDir(home: home).map { FileManager.default.fileExists(atPath: $0.appendingPathComponent("profiles.ini").path) } ?? false
        }
        return dataDir(home: home).map { FileManager.default.fileExists(atPath: $0.path) } ?? false
    }
}

enum ImportKind: String, CaseIterable, Identifiable {
    case tabs, spaces, bookmarks, history, passwords, cookies, extensions
    var id: String { rawValue }
    var title: String {
        switch self {
        case .tabs: return t("Open Tabs")
        case .spaces: return t("Spaces & Tabs")
        case .cookies: return t("Sign-ins")
        case .bookmarks: return t("Bookmarks")
        case .history: return t("History")
        case .passwords: return t("Passwords")
        case .extensions: return t("Extensions")
        }
    }
    var icon: String {
        switch self {
        case .tabs: return "macwindow.on.rectangle"
        case .bookmarks: return "bookmark.fill"
        case .history: return "clock.fill"
        case .passwords: return "key.fill"
        case .cookies: return "person.crop.circle.badge.checkmark"
        case .extensions: return "puzzlepiece.extension.fill"
        case .spaces: return "square.stack.3d.up.fill"
        }
    }
}

struct ImportProfile: Identifiable, Hashable {
    var id: String       // Chromium profile directory ("Default", "Profile 1"); "" for Safari
    var name: String     // display name
}

struct ImportedBookmark: Equatable {
    var url: String
    var title: String
    /// Its folders, from the browser's root: ["Bookmarks Bar", "Dev"], ["Other Bookmarks"].
    var path: [String]
    var dateAdded: Double?   // epoch seconds

    /// The path as one string, for display and tests ("Bookmarks Bar/Dev").
    var folder: String { path.joined(separator: "/") }
}

struct ImportedHistory: Equatable {
    var url: String
    var title: String
    var visitCount: Int
    var lastVisit: Double    // epoch seconds
}

struct ImportedLogin: CustomStringConvertible, CustomDebugStringConvertible {
    var origin: String
    var username: String
    var password: String
    var blocked: Bool = false
    var description: String { "ImportedLogin(origin: \(origin), <redacted>)" }
    var debugDescription: String { description }

    /// The dictionary shape the engine's `importPasswords` expects (see PasswordMigration).
    var engineEntry: [String: String] {
        blocked ? ["origin": origin, "blocked": "1"]
                : ["origin": origin, "username": username, "password": password]
    }
}

/// A cookie from a Chromium `Cookies` database, decrypted, as its row stores it (times in microseconds since 1601).
/// Like `ImportedLogin`, its description never shows the value.
struct ImportedCookie: Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    var name: String
    var value: String
    var domain: String
    var path: String
    var creation: Int64
    var expires: Int64
    var lastAccess: Int64
    var lastUpdate: Int64
    var secure: Bool
    var httpOnly: Bool
    var sameSite: Int
    var priority: Int
    var sourceScheme: Int
    var sourcePort: Int
    var sourceType: Int
    var topFrameSiteKey: String = ""
    var hasCrossSiteAncestor: Bool = false
    var description: String { "ImportedCookie(\(domain) \(name), <redacted>)" }
    var debugDescription: String { description }

    /// The dictionary shape the engine's `importCookies` expects.
    var engineEntry: [String: Any] {
        ["name": name, "value": value, "domain": domain, "path": path,
         "creation": NSNumber(value: creation), "expires": NSNumber(value: expires),
         "lastAccess": NSNumber(value: lastAccess), "lastUpdate": NSNumber(value: lastUpdate),
         "secure": secure ? 1 : 0, "httpOnly": httpOnly ? 1 : 0, "sameSite": sameSite, "priority": priority,
         "sourceScheme": sourceScheme, "sourcePort": sourcePort, "sourceType": sourceType,
         "topFrameSiteKey": topFrameSiteKey, "hasCrossSiteAncestor": hasCrossSiteAncestor ? 1 : 0]
    }
}

enum ImportError: LocalizedError, Equatable {
    case notFound(String)
    case permissionDenied(String)    // macOS TCC (Safari needs Full Disk Access)
    case keychainDenied              // user declined / dismissed the Keychain prompt
    case keychainMissing(String)
    case unreadable(String)

    var errorDescription: String? {
        switch self {
        case .notFound(let w): return t("{w} wasn't found.", ["w": w])
        case .permissionDenied: return t("macOS blocked access. Grant Melon Full Disk Access in System Settings > Privacy & Security > Full Disk Access, then try again.")
        case .keychainDenied: return t("Keychain access was declined, so passwords couldn't be decrypted. Run the import again and choose Allow when macOS asks.")
        case .keychainMissing(let s): return t("No \"{s}\" item was found in your Keychain.", ["s": s])
        case .unreadable(let m): return m
        }
    }

    var isPermissionDenied: Bool { if case .permissionDenied = self { return true }; return false }
}

struct ImportPayload {
    /// What belongs to one profile of the source browser: kept apart so each can go into its own Melon profile
    /// (Arc's Spaces are tied to its profiles).
    struct ProfileData {
        var logins: [ImportedLogin] = []
        var cookies: [ImportedCookie] = []
        var extensions: [ImportedExtension] = []
        var history: [ImportedHistory] = []
    }
    var bookmarks: [ImportedBookmark] = []
    var tabs: [ImportedTab] = []
    var history: [ImportedHistory] = []
    var logins: [ImportedLogin] = []
    var cookies: [ImportedCookie] = []
    var extensions: [ImportedExtension] = []
    /// The same logins, cookies and extensions by source profile directory ("Default", "Profile 1").
    var perProfile: [String: ProfileData] = [:]
    var arc: ArcSidebar?
    var errors: [ImportKind: ImportError] = [:]
    var requested: Set<ImportKind> = []
}

// MARK: - Importer

enum ProfileImport {
    static let epochDeltaWebKit: Double = 11_644_473_600   // 1601-01-01 -> 1970-01-01 (seconds)
    static let epochDeltaCocoa: Double = 978_307_200       // 2001-01-01 -> 1970-01-01

    /// Where the other browsers' data is looked for: the person's home, or (tests) the fake home in MELON_IMPORT_HOME.
    static var userHome: URL {
        if let h = ProcessInfo.processInfo.environment["MELON_IMPORT_HOME"], !h.isEmpty { return URL(fileURLWithPath: h, isDirectory: true) }
        return FileManager.default.homeDirectoryForCurrentUser
    }

    // MARK: Discovery

    /// Profiles of a Chromium-format source (Local State's info_cache, falling back to scanning directories).
    static func chromiumProfiles(userData: URL) -> [ImportProfile] {
        let fm = FileManager.default
        var names: [String: String] = [:]
        if let d = try? Data(contentsOf: userData.appendingPathComponent("Local State")),
           let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
           let cache = (j["profile"] as? [String: Any])?["info_cache"] as? [String: Any] {
            for (dir, v) in cache { names[dir] = ((v as? [String: Any])?["name"] as? String) ?? dir }
        }
        let dirs = (try? fm.contentsOfDirectory(atPath: userData.path)) ?? []
        var out: [ImportProfile] = []
        for dir in dirs where dir == "Default" || dir.hasPrefix("Profile ") {
            let base = userData.appendingPathComponent(dir)
            let hasData = ["Bookmarks", "History", "Login Data"].contains { fm.fileExists(atPath: base.appendingPathComponent($0).path) }
            guard hasData else { continue }
            out.append(ImportProfile(id: dir, name: names[dir] ?? dir))
        }
        // Local State may list profiles whose dirs we couldn't enumerate; keep only ones that exist.
        return out.sorted { $0.id == "Default" ? true : ($1.id == "Default" ? false : $0.id.localizedStandardCompare($1.id) == .orderedAscending) }
    }

    static func profiles(for source: ImportSource, home: URL = ProfileImport.userHome) -> [ImportProfile] {
        if source == .safari { return [ImportProfile(id: "", name: "Safari")] }
        guard let dir = source.dataDir(home: home) else { return [] }
        if source == .firefox { return firefoxProfiles(dir) }
        let found = chromiumProfiles(userData: dir)
        // Opera keeps its one profile in the root of its data directory.
        if found.isEmpty, ["Bookmarks", "History"].contains(where: { FileManager.default.fileExists(atPath: dir.appendingPathComponent($0).path) }) {
            return [ImportProfile(id: "", name: "Default")]
        }
        return found
    }

    // MARK: Chromium bookmarks

    static func webKitToUnix(_ micros: Double) -> Double? { micros > 0 ? micros / 1_000_000 - epochDeltaWebKit : nil }

    private static func importable(_ url: String) -> Bool {
        guard let u = URL(string: url), let s = u.scheme?.lowercased() else { return false }
        return !["javascript", "chrome", "about", "data", "place", "edge", "brave", "arc", "chrome-extension"].contains(s)
    }

    static func parseChromiumBookmarks(_ data: Data) throws -> [ImportedBookmark] {
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let roots = json["roots"] as? [String: Any] else { throw ImportError.unreadable(t("Bookmarks file has an unexpected format.")) }
        let rootNames: [(key: String, title: String)] = [
            ("bookmark_bar", "Bookmarks Bar"), ("other", "Other Bookmarks"), ("synced", "Mobile Bookmarks"),
        ]
        var out: [ImportedBookmark] = []
        func walk(_ node: [String: Any], path: [String]) {
            switch node["type"] as? String {
            case "url":
                guard let url = node["url"] as? String, importable(url) else { return }
                let added = (node["date_added"] as? String).flatMap(Double.init).flatMap(webKitToUnix)
                out.append(ImportedBookmark(url: url, title: (node["name"] as? String) ?? url, path: path, dateAdded: added))
            case "folder":
                for c in (node["children"] as? [[String: Any]]) ?? [] {
                    let childPath = (c["type"] as? String) == "folder" ? path + [(c["name"] as? String) ?? t("Folder")] : path
                    walk(c, path: childPath)
                }
            default: break
            }
        }
        for (key, title) in rootNames {
            if let r = roots[key] as? [String: Any] { walk(r, path: [title]) }
        }
        return out
    }

    // MARK: Chromium history

    static func parseChromiumHistory(db: URL) throws -> [ImportedHistory] {
        var out: [ImportedHistory] = []
        try SQLiteReader.query(db, "SELECT url, title, visit_count, last_visit_time FROM urls WHERE hidden = 0 ORDER BY last_visit_time DESC") { r in
            guard let url = r.text(0), url.hasPrefix("http://") || url.hasPrefix("https://"),
                  let when = webKitToUnix(r.double(3)) else { return }
            let title = r.text(1) ?? ""
            out.append(ImportedHistory(url: url, title: title.isEmpty ? url : title, visitCount: max(1, Int(r.int(2))), lastVisit: when))
        }
        return out
    }

    // MARK: Chromium passwords

    /// PBKDF2-SHA1(password, "saltysalt", 1003, 16) — the macOS Chromium "Safe Storage" AES key.
    static func chromiumKey(fromSafeStoragePassword password: Data) -> Data? {
        let salt = Array("saltysalt".utf8)
        var key = [UInt8](repeating: 0, count: 16)
        let pw = password.map { Int8(bitPattern: $0) }
        let status = CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), pw, pw.count, salt, salt.count,
                                          CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA1), 1003, &key, key.count)
        return status == kCCSuccess ? Data(key) : nil
    }

    /// AES-128-CBC, IV = 16 spaces, "v10" prefix, PKCS7. A value with no "v10" prefix is treated as plaintext.
    static func decryptChromiumValue(_ blob: Data, key: Data) -> String? {
        decryptChromiumBytes(blob, key: key).flatMap { String(data: $0, encoding: .utf8) }
    }

    /// The decrypted bytes of a "v10" value (plaintext returned as is).
    static func decryptChromiumBytes(_ blob: Data, key: Data) -> Data? {
        if blob.isEmpty { return Data() }
        guard blob.starts(with: Array("v10".utf8)) else { return blob }
        let body = blob.dropFirst(3)
        var out = [UInt8](repeating: 0, count: body.count + kCCBlockSizeAES128)
        var moved = 0
        let iv = [UInt8](repeating: 0x20, count: 16)
        let status = key.withUnsafeBytes { k in
            body.withUnsafeBytes { b in
                CCCrypt(CCOperation(kCCDecrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                        k.baseAddress, key.count, iv, b.baseAddress, body.count, &out, out.count, &moved)
            }
        }
        guard status == kCCSuccess else { return nil }
        return Data(out.prefix(moved))
    }

    /// scheme://host[:port] of an http(s) URL, else nil (android:// and friends can't be imported).
    static func loginOrigin(_ urlString: String) -> String? {
        guard let c = URLComponents(string: urlString), let scheme = c.scheme?.lowercased(),
              scheme == "http" || scheme == "https", let host = c.host?.lowercased(), !host.isEmpty else { return nil }
        return "\(scheme)://\(host)" + (c.port.map { ":\($0)" } ?? "")
    }

    /// Read + decrypt a Chromium `Login Data` file. `key` is the derived AES key.
    static func parseChromiumLogins(db: URL, key: Data) throws -> (logins: [ImportedLogin], undecryptable: Int) {
        var cols = Set<String>()
        try SQLiteReader.query(db, "PRAGMA table_info(logins)") { cols.insert($0.text(1) ?? "") }
        let blockedCol = cols.contains("blacklisted_by_user") ? "blacklisted_by_user" : (cols.contains("blocked_by_user") ? "blocked_by_user" : "0")
        var out: [ImportedLogin] = []
        var bad = 0
        try SQLiteReader.query(db, "SELECT origin_url, username_value, password_value, \(blockedCol) FROM logins") { r in
            guard let origin = r.text(0).flatMap(loginOrigin) else { return }
            if r.int(3) != 0 { out.append(ImportedLogin(origin: origin, username: "", password: "", blocked: true)); return }
            guard let pw = decryptChromiumValue(r.blob(2), key: key) else { bad += 1; return }
            if pw.isEmpty { return }
            out.append(ImportedLogin(origin: origin, username: r.text(1) ?? "", password: pw))
        }
        return (out, bad)
    }

    // MARK: Chromium cookies

    /// Read + decrypt a Chromium `Cookies` file, leaving out expired cookies. From database version 24 on, Chromium
    /// encrypts SHA-256 of the cookie's domain ahead of its value; that prefix is checked and dropped.
    static func parseChromiumCookies(db: URL, key: Data, now: Date = Date()) throws -> (cookies: [ImportedCookie], undecryptable: Int) {
        var version = 0
        try? SQLiteReader.query(db, "SELECT value FROM meta WHERE key = 'version'") { version = Int($0.text(0) ?? "") ?? 0 }
        var cols = Set<String>()
        try SQLiteReader.query(db, "PRAGMA table_info(cookies)") { cols.insert($0.text(1) ?? "") }
        guard cols.contains("host_key"), cols.contains("encrypted_value") else { throw ImportError.unreadable("The cookies file has an unexpected format.") }
        func col(_ name: String, _ fallback: String) -> String { cols.contains(name) ? name : fallback }
        let sql = "SELECT host_key, name, value, encrypted_value, path, creation_utc, expires_utc, "
            + [col("last_access_utc", "0"), col("last_update_utc", "0"), col("is_secure", "0"), col("is_httponly", "0"),
               col("samesite", "-1"), col("priority", "1"), col("source_scheme", "0"), col("source_port", "-1"),
               col("source_type", "0"), col("top_frame_site_key", "''"), col("has_cross_site_ancestor", "0"),
               col("has_expires", "1")].joined(separator: ", ")
            + " FROM cookies"
        let nowMicros = Int64((now.timeIntervalSince1970 + epochDeltaWebKit) * 1_000_000)
        var out: [ImportedCookie] = []
        var bad = 0
        try SQLiteReader.query(db, sql) { r in
            guard let host = r.text(0), !host.isEmpty, let name = r.text(1) else { return }
            let expires = r.int(6)
            if r.int(18) != 0, expires > 0, expires < nowMicros { return }   // expired
            var value = r.text(2) ?? ""
            let enc = r.blob(3)
            if !enc.isEmpty {
                guard var plain = decryptChromiumBytes(enc, key: key) else { bad += 1; return }
                if version >= 24, plain.count >= 32, plain.prefix(32) == Data(SHA256.hash(data: Data(host.utf8))) {
                    plain = plain.dropFirst(32)
                }
                guard let v = String(data: plain, encoding: .utf8) else { bad += 1; return }
                value = v
            }
            out.append(ImportedCookie(name: name, value: value, domain: host, path: r.text(4) ?? "/",
                                      creation: r.int(5), expires: expires, lastAccess: r.int(7), lastUpdate: r.int(8),
                                      secure: r.int(9) != 0, httpOnly: r.int(10) != 0, sameSite: Int(r.int(11)),
                                      priority: Int(r.int(12)), sourceScheme: Int(r.int(13)), sourcePort: Int(r.int(14)),
                                      sourceType: Int(r.int(15)), topFrameSiteKey: r.text(16) ?? "",
                                      hasCrossSiteAncestor: r.int(17) != 0))
        }
        return (out, bad)
    }

    /// The Safe Storage secret: from the Keychain, or, for an import from a fake home (tests), from
    /// MELON_IMPORT_SAFE_STORAGE so no Keychain is touched.
    static func safeStorageSecret(_ ss: (service: String, account: String)) throws -> Data {
        let env = ProcessInfo.processInfo.environment
        if env["MELON_IMPORT_HOME"]?.isEmpty == false, let fake = env["MELON_IMPORT_SAFE_STORAGE"], !fake.isEmpty {
            return Data(fake.utf8)
        }
        return try safeStoragePassword(service: ss.service, account: ss.account)
    }

    /// Reads the browser's Safe Storage secret. macOS shows its OWN approval prompt to the user the first time;
    /// we never interact with it — a decline surfaces as `.keychainDenied`.
    static func safeStoragePassword(service: String, account: String) throws -> Data {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        switch status {
        case errSecSuccess:
            if let d = out as? Data { return d }
            throw ImportError.keychainMissing(service)
        case errSecItemNotFound: throw ImportError.keychainMissing(service)
        default: throw ImportError.keychainDenied   // errSecUserCanceled / errSecAuthFailed / interaction not allowed
        }
    }

    // MARK: Safari

    static func parseSafariBookmarks(_ data: Data) throws -> [ImportedBookmark] {
        guard let root = try PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any] else {
            throw ImportError.unreadable(t("Bookmarks.plist has an unexpected format."))
        }
        var out: [ImportedBookmark] = []
        func walk(_ node: [String: Any], path: [String]) {
            switch node["WebBookmarkType"] as? String {
            case "WebBookmarkTypeLeaf":
                guard let url = node["URLString"] as? String, importable(url) else { return }
                let title = ((node["URIDictionary"] as? [String: Any])?["title"] as? String) ?? url
                out.append(ImportedBookmark(url: url, title: title.isEmpty ? url : title, path: path, dateAdded: nil))
            case "WebBookmarkTypeList":
                for c in (node["Children"] as? [[String: Any]]) ?? [] {
                    if (c["WebBookmarkType"] as? String) == "WebBookmarkTypeList" {
                        let title = (c["Title"] as? String) ?? ""
                        if path.isEmpty {   // top level: map Safari's special lists onto Chrome's roots
                            switch title {
                            case "BookmarksBar": walk(c, path: ["Bookmarks Bar"])
                            case "BookmarksMenu": walk(c, path: ["Other Bookmarks"])
                            case "com.apple.ReadingList": break   // Reading List isn't bookmarks
                            default: walk(c, path: ["Other Bookmarks", title])
                            }
                        } else { walk(c, path: path + [title]) }
                    } else { walk(c, path: path.isEmpty ? ["Other Bookmarks"] : path) }
                }
            default: break
            }
        }
        walk(root, path: [])
        return out
    }

    static func parseSafariHistory(db: URL) throws -> [ImportedHistory] {
        var out: [ImportedHistory] = []
        let sql = """
        SELECT i.url, i.visit_count, MAX(v.visit_time),
               (SELECT v2.title FROM history_visits v2 WHERE v2.history_item = i.id ORDER BY v2.visit_time DESC LIMIT 1)
        FROM history_items i JOIN history_visits v ON v.history_item = i.id
        GROUP BY i.id ORDER BY MAX(v.visit_time) DESC
        """
        try SQLiteReader.query(db, sql) { r in
            guard let url = r.text(0), url.hasPrefix("http://") || url.hasPrefix("https://") else { return }
            let title = r.text(3) ?? ""
            out.append(ImportedHistory(url: url, title: title.isEmpty ? url : title, visitCount: max(1, Int(r.int(1))),
                                       lastVisit: r.double(2) + epochDeltaCocoa))
        }
        return out
    }

    // MARK: Orchestration (blocking — call off the main thread)

    /// The browser's Keychain-unlocked password key, asked for once per import however many profiles it reads.
    final class KeyCache { var key: Data?; var error: ImportError? }

    /// Several profiles of one browser in one pass. Bookmarks keep each profile's folders under the profile's name;
    /// open tabs follow one another, profile by profile; history, passwords and extensions are merged (the stores dedupe by URL, logins and extensions here). A kind
    /// only fails when no profile could be read for it.
    static func collect(source: ImportSource, profiles: [ImportProfile], kinds: Set<ImportKind>,
                        home: URL = ProfileImport.userHome,
                        progress: (String) -> Void = { _ in }) -> ImportPayload {
        guard profiles.count > 1 else {
            guard let only = profiles.first else { return ImportPayload(requested: kinds) }
            return collect(source: source, profile: only, kinds: kinds, home: home, progress: progress)
        }
        var out = ImportPayload(requested: kinds)
        let cache = KeyCache()
        var seenLogins = Set<String>(), seenExtensions = Set<String>(), seenCookies = Set<String>()
        var read = Set<ImportKind>()
        var firstError: [ImportKind: ImportError] = [:]
        for (i, profile) in profiles.enumerated() {
            // Arc's Spaces belong to the app, not a profile: read them once.
            let wanted = i == 0 ? kinds : kinds.subtracting([.spaces])
            let p = collect(source: source, profile: profile, kinds: wanted, home: home, keyCache: cache) { msg in
                progress(t("{name} ({i} of {count}): {msg}", ["name": profile.name, "i": i + 1, "count": profiles.count, "msg": msg]))
            }
            out.bookmarks += p.bookmarks.map { var b = $0; b.path = [profile.name] + b.path; return b }
            out.tabs += p.tabs
            out.history += p.history
            for l in p.logins where seenLogins.insert("\(l.origin)\u{0}\(l.username)\u{0}\(l.blocked)").inserted { out.logins.append(l) }
            for c in p.cookies where seenCookies.insert("\(c.domain)\u{0}\(c.name)\u{0}\(c.path)\u{0}\(c.topFrameSiteKey)").inserted { out.cookies.append(c) }
            for e in p.extensions where seenExtensions.insert(e.id).inserted { out.extensions.append(e) }
            out.perProfile.merge(p.perProfile) { a, _ in a }
            if let arc = p.arc { out.arc = arc }
            for k in p.requested {
                if let e = p.errors[k] { if firstError[k] == nil { firstError[k] = e } } else { read.insert(k) }
            }
        }
        for (k, e) in firstError where !read.contains(k) { out.errors[k] = e }
        dropArcTabBookmarks(&out)
        return out
    }

    /// Arc keeps old bookmarks (often of the very sites pinned in its sidebar). When its Spaces come over, a bookmark
    /// already brought in as a tab is left out, so the sidebar doesn't list it twice.
    static func dropArcTabBookmarks(_ p: inout ImportPayload) {
        guard let arc = p.arc else { return }
        let urls = Set((arc.allFavorites + arc.spaces.flatMap(\.allTabs)).map(\.url))
        p.bookmarks.removeAll { urls.contains($0.url) }
    }

    static func collect(source: ImportSource, profile: ImportProfile, kinds: Set<ImportKind>,
                        home: URL = ProfileImport.userHome, keyCache: KeyCache = KeyCache(),
                        progress: (String) -> Void = { _ in }) -> ImportPayload {
        var p = ImportPayload(requested: kinds)
        if source == .safari {
            let dir = home.appendingPathComponent("Library/Safari", isDirectory: true)
            if kinds.contains(.bookmarks) {
                progress(t("Reading Safari bookmarks…"))
                do { p.bookmarks = try parseSafariBookmarks(readFile(dir.appendingPathComponent("Bookmarks.plist"), what: t("Safari bookmarks"))) }
                catch let e as ImportError { p.errors[.bookmarks] = e }
                catch { p.errors[.bookmarks] = .unreadable(error.localizedDescription) }
            }
            if kinds.contains(.history) {
                progress(t("Reading Safari history…"))
                do { p.history = try withSnapshot(of: dir.appendingPathComponent("History.db"), what: t("Safari history")) { try parseSafariHistory(db: $0) } }
                catch let e as ImportError { p.errors[.history] = e }
                catch { p.errors[.history] = .unreadable(error.localizedDescription) }
            }
            if kinds.contains(.passwords) { p.errors[.passwords] = .unreadable(t("Safari passwords live in iCloud Keychain and can't be imported directly. Export them from the Passwords app as CSV instead.")) }
            return p
        }

        guard let userData = source.dataDir(home: home) else { return p }
        if source == .firefox { return collectFirefox(profileDir: userData.appendingPathComponent(profile.id, isDirectory: true), kinds: kinds, progress: progress) }
        let base = profile.id.isEmpty ? userData : userData.appendingPathComponent(profile.id, isDirectory: true)
        if kinds.contains(.bookmarks) {
            progress(t("Reading bookmarks…"))
            do { p.bookmarks = try parseChromiumBookmarks(readFile(base.appendingPathComponent("Bookmarks"), what: t("Bookmarks"))) }
            catch let e as ImportError { p.errors[.bookmarks] = e }
            catch { p.errors[.bookmarks] = .unreadable(error.localizedDescription) }
        }
        if kinds.contains(.tabs) {
            progress(t("Reading open tabs…"))
            if let f = ChromeSessions.latestSessionFile(profileDir: base) {
                do { p.tabs = try ChromeSessions.parse(readFile(f, what: t("Open tabs"))) }
                catch let e as ImportError { p.errors[.tabs] = e }
                catch { p.errors[.tabs] = .unreadable(error.localizedDescription) }
            }
        }
        if kinds.contains(.history) {
            progress(t("Reading history…"))
            do { p.history = try withSnapshot(of: base.appendingPathComponent("History"), what: t("History")) { try parseChromiumHistory(db: $0) } }
            catch let e as ImportError { p.errors[.history] = e }
            catch { p.errors[.history] = .unreadable(error.localizedDescription) }
        }
        /// The browser's decryption key: asked of the Keychain once, then shared by passwords and cookies.
        func key(_ ss: (service: String, account: String)) throws -> Data {
            if let k = keyCache.key { return k }
            if let e = keyCache.error { throw e }
            progress(t("Waiting for Keychain access to \"{service}\"…", ["service": ss.service]))
            do {
                let secret = try safeStorageSecret(ss)
                guard let k = chromiumKey(fromSafeStoragePassword: secret) else { throw ImportError.unreadable(t("Couldn't derive the decryption key.")) }
                keyCache.key = k
                return k
            } catch let e as ImportError {
                keyCache.error = e   // declined once: don't ask again for the next profile or kind
                throw e
            }
        }
        if kinds.contains(.passwords), let ss = source.safeStorage {
            do {
                let key = try key(ss)
                progress(t("Decrypting passwords…"))
                var bad = 0
                var seen = Set<String>()
                for name in ["Login Data", "Login Data For Account"] {
                    let f = base.appendingPathComponent(name)
                    guard FileManager.default.fileExists(atPath: f.path) else { continue }
                    let r = try withSnapshot(of: f, what: name) { try parseChromiumLogins(db: $0, key: key) }
                    bad += r.undecryptable
                    for l in r.logins where seen.insert("\(l.origin)\u{0}\(l.username)\u{0}\(l.blocked)").inserted { p.logins.append(l) }
                }
                if bad > 0 && p.logins.isEmpty { p.errors[.passwords] = .unreadable(t("{bad} saved password(s) couldn't be decrypted.", ["bad": bad])) }
            } catch let e as ImportError { p.errors[.passwords] = e }
            catch { p.errors[.passwords] = .unreadable(error.localizedDescription) }
        }
        if kinds.contains(.cookies), let ss = source.safeStorage {
            do {
                let fm = FileManager.default
                guard let file = ["Cookies", "Network/Cookies"].map({ base.appendingPathComponent($0) })
                    .first(where: { fm.fileExists(atPath: $0.path) }) else { throw ImportError.notFound("Cookies") }
                let key = try key(ss)
                progress(t("Decrypting cookies…"))
                let r = try withSnapshot(of: file, what: t("Cookies")) { try parseChromiumCookies(db: $0, key: key) }
                p.cookies = r.cookies
                NSLog("%@", "[Melon] import: \(r.cookies.count) cookie(s) read from \(source.rawValue) profile \(profile.id), \(r.undecryptable) undecryptable")
                if r.undecryptable > 0 && r.cookies.isEmpty { p.errors[.cookies] = .unreadable(t("{undecryptable} cookie(s) couldn't be decrypted.", ["undecryptable": r.undecryptable])) }
            } catch let e as ImportError { p.errors[.cookies] = e }
            catch { p.errors[.cookies] = .unreadable(error.localizedDescription) }
        }
        if kinds.contains(.extensions) {
            progress(t("Reading extensions…"))
            p.extensions = chromiumExtensions(profileDir: base)
        }
        p.perProfile[profile.id] = ImportPayload.ProfileData(logins: p.logins, cookies: p.cookies, extensions: p.extensions,
                                                                 history: p.history)
        if kinds.contains(.spaces), source == .arc {
            progress(t("Reading Arc Spaces…"))
            do { p.arc = try parseArcSidebar(readFile(userData.deletingLastPathComponent().appendingPathComponent("StorableSidebar.json"), what: t("Arc's sidebar")), dark: systemIsDark) }
            catch let e as ImportError { p.errors[.spaces] = e }
            catch { p.errors[.spaces] = .unreadable(error.localizedDescription) }
        }
        fillUntitled(&p, historyDB: base.appendingPathComponent("History"))
        dropArcTabBookmarks(&p)
        return p
    }

    // MARK: File access helpers

    /// Read a file, mapping TCC denials (EPERM / EACCES / Cocoa 257) to `.permissionDenied`, ENOENT to `.notFound`.
    static func readFile(_ url: URL, what: String) throws -> Data {
        do { return try Data(contentsOf: url) } catch { throw mapFileError(error, url: url, what: what) }
    }

    static func mapFileError(_ error: Error, url: URL, what: String) -> ImportError {
        let ns = error as NSError
        let underlying = (ns.userInfo[NSUnderlyingErrorKey] as? NSError)
        let posix = ns.domain == NSPOSIXErrorDomain ? Int32(ns.code) : Int32(underlying?.code ?? 0)
        if ns.domain == NSCocoaErrorDomain, ns.code == NSFileReadNoSuchFileError || ns.code == NSFileNoSuchFileError { return .notFound(what) }
        if posix == ENOENT { return .notFound(what) }
        if posix == EPERM || posix == EACCES || (ns.domain == NSCocoaErrorDomain && ns.code == NSFileReadNoPermissionError) {
            return .permissionDenied(url.path)
        }
        return .unreadable(t("{what} couldn't be read: {error}", ["what": what, "error": error.localizedDescription]))
    }

    /// Copy a SQLite file (+ -wal/-shm) into a temp dir so we can read a database the source browser has locked.
    static func withSnapshot<T>(of db: URL, what: String, _ body: (URL) throws -> T) throws -> T {
        let fm = FileManager.default
        let tmp = fm.temporaryDirectory.appendingPathComponent("melon-import-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tmp) }
        let dst = tmp.appendingPathComponent("db.sqlite")
        do { try fm.copyItem(at: db, to: dst) } catch { throw mapFileError(error, url: db, what: what) }
        for ext in ["-wal", "-shm"] {
            let side = URL(fileURLWithPath: db.path + ext)
            if fm.fileExists(atPath: side.path) { try? fm.copyItem(at: side, to: URL(fileURLWithPath: dst.path + ext)) }
        }
        do { return try body(dst) } catch let e as ImportError { throw e }
        catch { throw ImportError.unreadable(t("{what} couldn't be read: {error}", ["what": what, "error": error.localizedDescription])) }
    }
}

// MARK: - Minimal read-only SQLite wrapper

struct SQLiteRow {
    let stmt: OpaquePointer
    func text(_ i: Int32) -> String? { sqlite3_column_text(stmt, i).map { String(cString: $0) } }
    func int(_ i: Int32) -> Int64 { sqlite3_column_int64(stmt, i) }
    func double(_ i: Int32) -> Double { sqlite3_column_double(stmt, i) }
    func blob(_ i: Int32) -> Data {
        let n = Int(sqlite3_column_bytes(stmt, i))
        guard n > 0, let p = sqlite3_column_blob(stmt, i) else { return Data() }
        return Data(bytes: p, count: n)
    }
}

enum SQLiteReader {
    struct Failure: LocalizedError { var message: String; var errorDescription: String? { message } }

    static func query(_ db: URL, _ sql: String, row: (SQLiteRow) -> Void) throws {
        var handle: OpaquePointer?
        guard sqlite3_open_v2(db.path, &handle, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let h = handle else {
            let m = handle.map { String(cString: sqlite3_errmsg($0)) } ?? t("open failed")
            sqlite3_close(handle)
            throw Failure(message: m)
        }
        defer { sqlite3_close(h) }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(h, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt else {
            throw Failure(message: String(cString: sqlite3_errmsg(h)))
        }
        defer { sqlite3_finalize(s) }
        while sqlite3_step(s) == SQLITE_ROW { row(SQLiteRow(stmt: s)) }
    }
}
