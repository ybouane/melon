import CryptoKit
import Foundation
import SQLite3

// More of what moves over from another browser: Firefox's bookmarks and history, a Chromium profile's Web Store
// extensions, Arc's Spaces with their pinned and open tabs, and quick counts for the import screen. Pure and
// nonisolated, like ProfileImport.

struct ImportedExtension: Equatable, Identifiable {
    var id: String       // Web Store id
    var name: String
}

/// Arc's sidebar: its Spaces (a pinned section of tabs and folders, nested as in Arc, then the open "Today" tabs) and
/// the Favorites, which Arc shares across the Spaces of a profile.
struct ArcSidebar: Equatable {
    struct Tab: Equatable {
        var id: String
        var url: String
        var title: String
        /// The name the person gave the tab in Arc, when they renamed it.
        var customTitle: String? = nil
    }
    struct Folder: Equatable { var id: String; var name: String; var items: [Item] }
    indirect enum Item: Equatable {
        case tab(Tab)
        case folder(Folder)

        /// Every tab in this item, through its folders, in order.
        var tabs: [Tab] {
            switch self {
            case .tab(let t): return [t]
            case .folder(let f): return f.items.flatMap(\.tabs)
            }
        }
    }
    struct Space: Equatable {
        var id: String
        var title: String
        var emoji: String?
        /// One of Arc's own icons instead of an emoji: an Ionicons name ("flash", "planet-outline").
        var iconName: String?
        var colorHex: String?
        /// The Space's theme as a Melon background: its colors, tone, grain and translucency.
        var theme: ArcTheme?
        /// Which Arc profile the Space uses ("default", or the profile's directory), whose Favorites it shows.
        var profile = "default"
        /// The profile's directory under Arc's User Data ("Default", "Profile 1").
        var profileDir: String { profile == "default" ? "Default" : String(profile.split(separator: "@").first ?? "Default") }
        var pinned: [Item] = []
        var open: [Tab] = []
        var isEmpty: Bool { pinned.isEmpty && open.isEmpty }
        var pinnedTabs: [Tab] { pinned.flatMap(\.tabs) }
        var allTabs: [Tab] { pinnedTabs + open }
    }
    var spaces: [Space] = []
    /// The default profile's Favorites.
    var favorites: [Tab] = []
    /// Other profiles' Favorites, by profile.
    var otherFavorites: [String: [Tab]] = [:]
    var allFavorites: [Tab] { favorites + otherFavorites.values.flatMap { $0 } }
    var tabCount: Int { allFavorites.count + spaces.reduce(0) { $0 + $1.allTabs.count } }

    /// The Favorites a Space shows: its profile's.
    func favorites(for space: Space) -> [Tab] { space.profile == "default" ? favorites : otherFavorites[space.profile] ?? [] }

    /// Rewrites every tab, wherever it sits.
    mutating func mapTabs(_ f: (inout Tab) -> Void) {
        func items(_ list: inout [Item]) {
            for i in list.indices {
                switch list[i] {
                case .tab(var t): f(&t); list[i] = .tab(t)
                case .folder(var fo): items(&fo.items); list[i] = .folder(fo)
                }
            }
        }
        for i in favorites.indices { f(&favorites[i]) }
        for k in otherFavorites.keys { for i in otherFavorites[k]!.indices { f(&otherFavorites[k]![i]) } }
        for s in spaces.indices {
            items(&spaces[s].pinned)
            for i in spaces[s].open.indices { f(&spaces[s].open[i]) }
        }
    }
}

/// An Arc Space theme in Melon's terms: the Space's color (and gradient's second color) and its background.
struct ArcTheme: Equatable {
    var accent: String?
    var accent2: String?
    var background: SpaceBackground
}

/// What a browser profile holds, for the import screen. nil = not counted (unsupported, or unreadable without access).
struct ImportPreview: Equatable {
    var counts: [ImportKind: Int] = [:]
    var extensionNames: [String] = []
}

extension ProfileImport {
    // MARK: Firefox

    /// Profiles listed in Firefox's profiles.ini, the default (the one the newest install uses) first.
    static func firefoxProfiles(_ dir: URL) -> [ImportProfile] {
        guard let ini = try? String(contentsOf: dir.appendingPathComponent("profiles.ini"), encoding: .utf8) else { return [] }
        var sections: [[String: String]] = []
        var cur: [String: String]?
        for raw in ini.components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("[") {
                if let c = cur { sections.append(c) }
                cur = ["__section": String(line.dropFirst().dropLast())]
            } else if let eq = line.firstIndex(of: "="), cur != nil {
                cur?[String(line[..<eq])] = String(line[line.index(after: eq)...])
            }
        }
        if let c = cur { sections.append(c) }
        let installDefault = sections.first { $0["__section"]?.hasPrefix("Install") == true }?["Default"]
        var out: [ImportProfile] = []
        for s in sections where s["__section"]?.hasPrefix("Profile") == true {
            guard let path = s["Path"] else { continue }
            // Relative paths sit under the Firefox directory; absolute ones are outside it.
            let rel = s["IsRelative"] != "0"
            let id = rel ? path : (path.hasPrefix(dir.path) ? String(path.dropFirst(dir.path.count + 1)) : path)
            guard FileManager.default.fileExists(atPath: dir.appendingPathComponent(id).appendingPathComponent("places.sqlite").path) else { continue }
            out.append(ImportProfile(id: id, name: s["Name"] ?? id))
        }
        let preferred = installDefault ?? sections.first { $0["Default"] == "1" && $0["__section"]?.hasPrefix("Profile") == true }?["Path"]
        return out.sorted { a, _ in a.id == preferred }
    }

    static func collectFirefox(profileDir: URL, kinds: Set<ImportKind>, progress: (String) -> Void) -> ImportPayload {
        var p = ImportPayload(requested: kinds)
        let places = profileDir.appendingPathComponent("places.sqlite")
        if kinds.contains(.bookmarks) {
            progress(L10n.t("Reading Firefox bookmarks…"))
            do { p.bookmarks = try withSnapshot(of: places, what: L10n.t("Firefox bookmarks")) { try parseFirefoxBookmarks(db: $0) } }
            catch let e as ImportError { p.errors[.bookmarks] = e }
            catch { p.errors[.bookmarks] = .unreadable(error.localizedDescription) }
        }
        if kinds.contains(.history) {
            progress(L10n.t("Reading Firefox history…"))
            do { p.history = try withSnapshot(of: places, what: L10n.t("Firefox history")) { try parseFirefoxHistory(db: $0) } }
            catch let e as ImportError { p.errors[.history] = e }
            catch { p.errors[.history] = .unreadable(error.localizedDescription) }
        }
        if kinds.contains(.passwords) {
            p.errors[.passwords] = .unreadable(L10n.t("Firefox encrypts passwords with its own key store. Export them from Firefox (Passwords ▸ Export) instead."))
        }
        return p
    }

    static func parseFirefoxBookmarks(db: URL) throws -> [ImportedBookmark] {
        struct Node { var parent: Int64; var type: Int64; var title: String; var url: String?; var added: Double?; var guid: String }
        var nodes: [Int64: Node] = [:]
        var order: [Int64] = []
        let sql = """
        SELECT b.id, b.parent, b.type, IFNULL(b.title, ''), p.url, b.dateAdded, b.guid
        FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = b.fk ORDER BY b.parent, b.position
        """
        try SQLiteReader.query(db, sql) { r in
            let id = r.int(0)
            nodes[id] = Node(parent: r.int(1), type: r.int(2), title: r.text(3) ?? "", url: r.text(4),
                             added: r.double(5) > 0 ? r.double(5) / 1_000_000 : nil, guid: r.text(6) ?? "")
            order.append(id)
        }
        let roots = ["toolbar_____": "Bookmarks Bar", "menu________": "Other Bookmarks", "unfiled_____": "Other Bookmarks",
                     "mobile______": "Mobile Bookmarks"]
        func folderPath(_ id: Int64) -> [String]? {
            var parts: [String] = []
            var cur: Int64? = id
            while let c = cur, let n = nodes[c] {
                if let root = roots[n.guid] { return [root] + parts.reversed() }
                if n.guid == "root________" { return nil }
                parts.append(n.title.isEmpty ? L10n.t("Folder") : n.title)
                cur = n.parent
            }
            return nil
        }
        var out: [ImportedBookmark] = []
        for id in order {
            guard let n = nodes[id], n.type == 1, let url = n.url, url.hasPrefix("http://") || url.hasPrefix("https://"),
                  let path = folderPath(n.parent) else { continue }
            out.append(ImportedBookmark(url: url, title: n.title.isEmpty ? url : n.title, path: path, dateAdded: n.added))
        }
        return out
    }

    static func parseFirefoxHistory(db: URL) throws -> [ImportedHistory] {
        var out: [ImportedHistory] = []
        try SQLiteReader.query(db, "SELECT url, IFNULL(title, ''), visit_count, last_visit_date FROM moz_places WHERE visit_count > 0 AND hidden = 0 AND last_visit_date IS NOT NULL ORDER BY last_visit_date DESC") { r in
            guard let url = r.text(0), url.hasPrefix("http://") || url.hasPrefix("https://") else { return }
            let title = r.text(1) ?? ""
            out.append(ImportedHistory(url: url, title: title.isEmpty ? url : title, visitCount: max(1, Int(r.int(2))),
                                       lastVisit: r.double(3) / 1_000_000))
        }
        return out
    }

    // MARK: Extensions

    /// Extensions Chrome puts in every profile; nothing the person chose.
    private static let builtInExtensions: Set<String> = [
        "ghbmnnjooekpmoecnnnilnnbdlolhkhi", "nmmhkkegccagdldgiimedpiccmgmieda", "pjkljhegncpnkpknbcohdijeoejaedia",
        "apdfllckaahabafndbhieahigkjlhalf", "blpcfgokakmgnkcojhhkbfbldkacnbeo", "aohghmighlieiainnegkcijnfilokake",
        "felcaaldnbdncclmgdcncolpebgiejap", "aapocclcgogkmnckokdopfmhonfmgoek",
    ]

    /// The enabled Web Store extensions of a Chromium profile (what the person installed, not Chrome's own).
    static func chromiumExtensions(profileDir: URL) -> [ImportedExtension] {
        var settings: [String: Any] = [:]
        for name in ["Preferences", "Secure Preferences"] {
            guard let d = try? Data(contentsOf: profileDir.appendingPathComponent(name)),
                  let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                  let s = (j["extensions"] as? [String: Any])?["settings"] as? [String: Any] else { continue }
            settings.merge(s) { a, _ in a }
        }
        var out: [ImportedExtension] = []
        for (id, raw) in settings {
            guard let v = raw as? [String: Any], id.count == 32, !builtInExtensions.contains(id),
                  v["from_webstore"] as? Bool == true, [1, 6].contains(v["location"] as? Int ?? 0),
                  v["was_installed_by_default"] as? Bool != true, v["was_installed_by_oem"] as? Bool != true else { continue }
            // Disabled: a state of 0 (older Chrome) or any disable reason.
            if v["state"] as? Int == 0 { continue }
            if let r = v["disable_reasons"] as? [Any], !r.isEmpty { continue }
            if let r = v["disable_reasons"] as? Int, r != 0 { continue }
            let manifest = v["manifest"] as? [String: Any]
            if manifest?["app"] != nil || manifest?["theme"] != nil { continue }   // hosted apps and themes aren't extensions
            let name = extensionName(manifest?["name"] as? String, id: id, profileDir: profileDir, manifest: manifest)
            out.append(ImportedExtension(id: id, name: name))
        }
        return out.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    /// The manifest name, resolving a `__MSG_key__` placeholder from the extension's default locale.
    private static func extensionName(_ raw: String?, id: String, profileDir: URL, manifest: [String: Any]?) -> String {
        guard let raw, !raw.isEmpty else { return id }
        guard raw.hasPrefix("__MSG_"), raw.hasSuffix("__") else { return raw }
        let key = String(raw.dropFirst(6).dropLast(2)).lowercased()
        let locale = (manifest?["default_locale"] as? String) ?? "en"
        let fm = FileManager.default
        let extDir = profileDir.appendingPathComponent("Extensions").appendingPathComponent(id)
        guard let version = (try? fm.contentsOfDirectory(atPath: extDir.path))?.sorted().last else { return id }
        for loc in [locale, "en", "en_US"] {
            let f = extDir.appendingPathComponent(version).appendingPathComponent("_locales/\(loc)/messages.json")
            guard let d = try? Data(contentsOf: f), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { continue }
            if let m = j.first(where: { $0.key.lowercased() == key })?.value as? [String: Any], let msg = m["message"] as? String, !msg.isEmpty {
                return msg
            }
        }
        return id
    }

    // MARK: Arc

    /// Arc's StorableSidebar.json: spaces list their pinned and unpinned containers; items form a tree of tabs,
    /// folders ("list") and splits. Folders keep their nesting; a split's tabs take its place in order.
    static func parseArcSidebar(_ data: Data, dark: Bool = true) throws -> ArcSidebar {
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let containers = (json["sidebar"] as? [String: Any])?["containers"] as? [Any],
              let main = containers.compactMap({ $0 as? [String: Any] }).first(where: { $0["spaces"] != nil }) else {
            throw ImportError.unreadable(L10n.t("Arc's sidebar file has an unexpected format."))
        }
        var items: [String: [String: Any]] = [:]
        for case let it as [String: Any] in (main["items"] as? [Any]) ?? [] {
            if let id = it["id"] as? String { items[id] = it }
        }
        func nonEmpty(_ s: Any?) -> String? { (s as? String).flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } }
        func tab(_ it: [String: Any]) -> ArcSidebar.Tab? {
            guard let t = (it["data"] as? [String: Any])?["tab"] as? [String: Any], let url = t["savedURL"] as? String,
                  url.hasPrefix("http://") || url.hasPrefix("https://"), let id = it["id"] as? String else { return nil }
            let custom = nonEmpty(it["title"])
            return ArcSidebar.Tab(id: id, url: url, title: custom ?? nonEmpty(t["savedTitle"]) ?? url, customTitle: custom)
        }
        func children(_ id: String) -> [[String: Any]] {
            ((items[id]?["childrenIds"] as? [String]) ?? []).compactMap { items[$0] }
        }
        /// An item as tabs and folders: a tab is itself, a folder keeps its tree, a split (or anything else) gives its tabs.
        func convert(_ it: [String: Any]) -> [ArcSidebar.Item] {
            if let t = tab(it) { return [.tab(t)] }
            guard let id = it["id"] as? String else { return [] }
            let inner = children(id).flatMap(convert)
            if (it["data"] as? [String: Any])?["list"] != nil {
                return [.folder(.init(id: id, name: nonEmpty(it["title"]) ?? L10n.t("Folder"), items: inner))]
            }
            return inner
        }
        func profileKey(_ p: Any?) -> String {
            guard let d = p as? [String: Any], d["default"] == nil,
                  let c = (d["custom"] as? [String: Any])?["_0"] as? [String: Any] else { return "default" }
            return [c["directoryBasename"] as? String, c["machineID"] as? String].compactMap { $0 }.joined(separator: "@")
        }
        var out = ArcSidebar()
        for case let s as [String: Any] in (main["spaces"] as? [Any]) ?? [] {
            guard let id = s["id"] as? String else { continue }
            var space = ArcSidebar.Space(id: id, title: nonEmpty(s["title"]) ?? L10n.t("Space"))
            space.profile = profileKey(s["profile"])
            let info = s["customInfo"] as? [String: Any]
            let icon = info?["iconType"] as? [String: Any]
            if let e = icon?["emoji_v2"] as? String, !e.isEmpty { space.emoji = e }
            else if let n = icon?["icon"] as? String, !n.isEmpty { space.iconName = n }
            else if let n = icon?["emoji"] as? Int, let u = Unicode.Scalar(n), u.properties.isEmoji, n > 0xFF { space.emoji = String(Character(u)) }
            let windowTheme = info?["windowTheme"] as? [String: Any]
            if let c = (windowTheme?["primaryColorPalette"] as? [String: Any])?["midTone"] as? [String: Any] {
                space.colorHex = arcHex(c)
            }
            space.theme = arcTheme(windowTheme, dark: dark)
            // containerIDs alternates a kind and an id: ["unpinned", id, "pinned", id].
            let ids = (s["containerIDs"] as? [Any]) ?? []
            var byKind: [String: String] = [:]
            var i = 0
            while i + 1 < ids.count {
                if let k = ids[i] as? String, let v = ids[i + 1] as? String { byKind[k] = v }
                i += 2
            }
            if let pid = byKind["pinned"] { space.pinned = children(pid).flatMap(convert) }
            // Today: open tabs only; a folder there (rare) gives its tabs.
            if let uid = byKind["unpinned"] { space.open = children(uid).flatMap(convert).flatMap(\.tabs) }
            out.spaces.append(space)
        }
        // Favorites: each profile's top-apps container.
        let top = (main["topAppsContainerIDs"] as? [Any]) ?? []
        var i = 0
        while i + 1 < top.count {
            if let k = top[i] as? [String: Any], let cid = top[i + 1] as? String {
                let tabs = children(cid).flatMap(convert).flatMap(\.tabs)
                let key = profileKey(k)
                if key == "default" { out.favorites = tabs } else if !tabs.isEmpty { out.otherFavorites[key] = tabs }
            }
            i += 2
        }
        return out
    }

    /// "RRGGBB" for one of Arc's colors ({red, green, blue} in extended sRGB, so a channel can leave 0…1).
    static func arcHex(_ c: [String: Any]) -> String {
        func ch(_ k: String) -> Int { Int((min(max((c[k] as? Double) ?? 0, 0), 1) * 255).rounded()) }
        return String(format: "%02X%02X%02X", ch("red"), ch("green"), ch("blue"))
    }

    /// A Space's look from Arc's `windowTheme.background`: either one theme (`single`) or one for each system appearance
    /// (`appearanceBased`, where `dark` picks which), holding a single color or a gradient of up to three, plus:
    /// `contentOverBackgroundAppearance` (light or dark text, so Melon's tone), `modifiers.noiseFactor` (the grain),
    /// and, with `isVibrant`, `modifiers.intensityFactor`, how much of the color covers the see-through window (Arc
    /// shows the desktop through a low-intensity theme). nil when there's no background to read.
    static func arcTheme(_ windowTheme: [String: Any]?, dark: Bool) -> ArcTheme? {
        guard let bg = windowTheme?["background"] as? [String: Any] else { return nil }
        var variant: [String: Any]?
        if let single = (bg["single"] as? [String: Any])?["_0"] as? [String: Any] {
            variant = single
        } else if let both = bg["appearanceBased"] as? [String: Any] {
            variant = (both[dark ? "dark" : "light"] ?? both[dark ? "light" : "dark"]) as? [String: Any]
        }
        guard let variant, let color = ((variant["style"] as? [String: Any])?["color"] as? [String: Any])?["_0"] as? [String: Any] else { return nil }
        let blend: [String: Any]
        var colors: [[String: Any]] = []
        if let one = (color["blendedSingleColor"] as? [String: Any])?["_0"] as? [String: Any] {
            blend = one
            if let c = one["color"] as? [String: Any] { colors = [c] }
        } else if let grad = (color["blendedGradient"] as? [String: Any])?["_0"] as? [String: Any] {
            blend = grad
            colors = (grad["baseColors"] as? [Any])?.compactMap { $0 as? [String: Any] } ?? []
        } else {
            return nil
        }
        guard let first = colors.first else { return nil }
        let mods = blend["modifiers"] as? [String: Any]
        func unit(_ v: Any?, _ fallback: Double) -> Double { min(1, max(0, (v as? Double) ?? (v as? Int).map(Double.init) ?? fallback)) }
        let noise = unit(mods?["noiseFactor"], 0)
        let intensity = unit(mods?["intensityFactor"], 1)
        let appearance = variant["contentOverBackgroundAppearance"] as? String
        let tone: BackgroundTone = appearance == "light" ? .light : appearance == "dark" ? .dark : (dark ? .dark : .light)
        let vibrant = variant["isVibrant"] as? Bool ?? false
        // A vibrant theme is see-through as far as its intensity leaves it; nearly full intensity reads as solid.
        let see = vibrant ? 1 - intensity : 0
        let background = see >= 0.1
            ? SpaceBackground(style: .glass, tone: tone, noise: noise, seeThrough: see)
            : SpaceBackground(style: .flat, tone: tone, noise: noise, seeThrough: 0.5)
        return ArcTheme(accent: arcHex(first), accent2: colors.count > 1 ? arcHex(colors[1]) : nil, background: background)
    }

    /// A stable UUID for an id from another browser, so importing twice finds what the first import made.
    static func stableUUID(_ source: String, _ id: String) -> UUID {
        var b = Array(SHA256.hash(data: Data("\(source):\(id)".utf8)).prefix(16))
        b[6] = (b[6] & 0x0F) | 0x50   // version 5-style
        b[8] = (b[8] & 0x3F) | 0x80
        return UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
    }

    // MARK: Preview

    /// The Spaces of an Arc sidebar that belong to the chosen profiles. A Space whose profile isn't on this Mac (Arc
    /// syncs the sidebar across Macs) goes with the Default profile.
    static func arcSpaces(_ arc: ArcSidebar, chosen: [ImportProfile], all: [ImportProfile]) -> [ArcSidebar.Space] {
        let picked = Set(chosen.map(\.id)), known = Set(all.map(\.id))
        return arc.spaces.filter { picked.contains(known.contains($0.profileDir) ? $0.profileDir : "Default") }
    }

    /// Whether the person's Mac is in dark mode (readable off the main thread), for Arc themes that differ by appearance.
    static var systemIsDark: Bool { UserDefaults.standard.string(forKey: "AppleInterfaceStyle") == "Dark" }

    /// Counts across several profiles: added up, except extensions (by name).
    static func preview(source: ImportSource, profiles: [ImportProfile], home: URL = ProfileImport.userHome) -> ImportPreview {
        if profiles.count == 1 { return preview(source: source, profile: profiles[0], home: home) }
        var out = ImportPreview()
        var names: [String] = []
        for profile in profiles {
            let p = preview(source: source, profile: profile, home: home)
            for (k, n) in p.counts where k != .extensions { out.counts[k] = (out.counts[k] ?? 0) + n }
            for n in p.extensionNames where !names.contains(n) { names.append(n) }
            if p.counts[.extensions] != nil, out.counts[.extensions] == nil { out.counts[.extensions] = 0 }
        }
        out.extensionNames = names.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
        if out.counts[.extensions] != nil { out.counts[.extensions] = names.count }
        return out
    }

    /// Quick counts of what a profile holds. Reads databases in place (immutable), so it doesn't copy large files.
    static func preview(source: ImportSource, profile: ImportProfile, home: URL = ProfileImport.userHome) -> ImportPreview {
        var out = ImportPreview()
        guard let dir = source.dataDir(home: home) else { return out }
        if source == .firefox {
            let places = dir.appendingPathComponent(profile.id).appendingPathComponent("places.sqlite")
            out.counts[.bookmarks] = count(places, "SELECT COUNT(*) FROM moz_bookmarks b JOIN moz_places p ON p.id = b.fk WHERE b.type = 1 AND p.url LIKE 'http%'")
            out.counts[.history] = count(places, "SELECT COUNT(*) FROM moz_places WHERE visit_count > 0 AND hidden = 0")
            return out
        }
        let base = profile.id.isEmpty ? dir : dir.appendingPathComponent(profile.id)
        if let d = try? Data(contentsOf: base.appendingPathComponent("Bookmarks")), let b = try? parseChromiumBookmarks(d) {
            out.counts[.bookmarks] = b.count
        }
        if source.supports(.tabs) {
            out.counts[.tabs] = ChromeSessions.latestSessionFile(profileDir: base)
                .flatMap { try? Data(contentsOf: $0) }.flatMap { try? ChromeSessions.parse($0).count } ?? 0
        }
        out.counts[.history] = count(base.appendingPathComponent("History"), "SELECT COUNT(*) FROM urls WHERE hidden = 0 AND last_visit_time > 0 AND (url LIKE 'http://%' OR url LIKE 'https://%')")
        let logins = ["Login Data", "Login Data For Account"].compactMap {
            count(base.appendingPathComponent($0), "SELECT COUNT(*) FROM logins WHERE password_value IS NOT NULL AND length(password_value) > 0")
        }
        if !logins.isEmpty { out.counts[.passwords] = logins.max() }
        let now = Int64((Date().timeIntervalSince1970 + epochDeltaWebKit) * 1_000_000)
        out.counts[.cookies] = ["Cookies", "Network/Cookies"].lazy
            .compactMap { count(base.appendingPathComponent($0), "SELECT COUNT(*) FROM cookies WHERE has_expires = 0 OR expires_utc > \(now)") }.first
        let exts = chromiumExtensions(profileDir: base)
        out.counts[.extensions] = exts.count
        out.extensionNames = exts.map(\.name)
        if source == .arc, let d = try? Data(contentsOf: dir.deletingLastPathComponent().appendingPathComponent("StorableSidebar.json")),
           let arc = try? parseArcSidebar(d) {
            out.counts[.spaces] = arcSpaces(arc, chosen: [profile], all: profiles(for: source, home: home)).count
        }
        return out
    }

    /// Page titles the browser's history knows for `urls`, from its History database opened in place.
    static func historyTitles(_ db: URL, urls: Set<String>) -> [String: String] {
        guard !urls.isEmpty, FileManager.default.isReadableFile(atPath: db.path) else { return [:] }
        var comps = URLComponents()
        comps.scheme = "file"; comps.path = db.path
        comps.queryItems = [URLQueryItem(name: "immutable", value: "1")]
        guard let uri = comps.string else { return [:] }
        var h: OpaquePointer?
        guard sqlite3_open_v2(uri, &h, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil) == SQLITE_OK, let h else { sqlite3_close(h); return [:] }
        defer { sqlite3_close(h) }
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(h, "SELECT title FROM urls WHERE url = ?", -1, &st, nil) == SQLITE_OK, let st else { return [:] }
        defer { sqlite3_finalize(st) }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        var out: [String: String] = [:]
        for u in urls {
            sqlite3_reset(st)
            sqlite3_bind_text(st, 1, u, -1, transient)
            if sqlite3_step(st) == SQLITE_ROW, let c = sqlite3_column_text(st, 0) {
                let t = String(cString: c).trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { out[u] = t }
            }
        }
        return out
    }

    /// Bookmarks, open tabs and Arc tabs saved without a name get the title the browser's history has for the page.
    static func fillUntitled(_ p: inout ImportPayload, historyDB: URL) {
        func untitled(_ title: String, _ url: String) -> Bool { title.trimmingCharacters(in: .whitespaces).isEmpty || title == url }
        var want = Set(p.bookmarks.filter { untitled($0.title, $0.url) }.map(\.url))
        want.formUnion(p.tabs.filter { untitled($0.title, $0.url) }.map(\.url))
        if let arc = p.arc {
            for t in arc.allFavorites + arc.spaces.flatMap(\.allTabs) where untitled(t.title, t.url) { want.insert(t.url) }
        }
        let titles = historyTitles(historyDB, urls: want)
        guard !titles.isEmpty else { return }
        for i in p.bookmarks.indices { if let t = titles[p.bookmarks[i].url], untitled(p.bookmarks[i].title, p.bookmarks[i].url) { p.bookmarks[i].title = t } }
        for i in p.tabs.indices { if let t = titles[p.tabs[i].url], untitled(p.tabs[i].title, p.tabs[i].url) { p.tabs[i].title = t } }
        p.arc?.mapTabs { tab in if let t = titles[tab.url], untitled(tab.title, tab.url) { tab.title = t } }
    }

    /// One integer from a database opened read-only and immutable (no locks, no journal), or nil when it can't be read.
    static func count(_ db: URL, _ sql: String) -> Int? {
        guard FileManager.default.isReadableFile(atPath: db.path) else { return nil }
        var comps = URLComponents()
        comps.scheme = "file"; comps.path = db.path
        comps.queryItems = [URLQueryItem(name: "immutable", value: "1")]
        guard let uri = comps.string else { return nil }
        var h: OpaquePointer?
        guard sqlite3_open_v2(uri, &h, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil) == SQLITE_OK, let h else { sqlite3_close(h); return nil }
        defer { sqlite3_close(h) }
        var st: OpaquePointer?
        guard sqlite3_prepare_v2(h, sql, -1, &st, nil) == SQLITE_OK, let st else { return nil }
        defer { sqlite3_finalize(st) }
        return sqlite3_step(st) == SQLITE_ROW ? Int(sqlite3_column_int64(st, 0)) : nil
    }
}
