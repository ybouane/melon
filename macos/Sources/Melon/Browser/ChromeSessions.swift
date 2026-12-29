import Foundation

/// A tab that was open in another browser's last session.
struct ImportedTab: Equatable {
    var url: String
    var title: String
    var pinned: Bool
}

/// Reads a Chromium browser's open windows and tabs from its session file (`Sessions/Session_<time>`, the "SNSS" command
/// log Chrome restores from). The log is replayed: which window each tab is in and at what index, its navigations and
/// which one is current, whether it's pinned, and which tabs and windows were closed since. Pure and nonisolated.
enum ChromeSessions {
    // Command ids, from components/sessions/core/session_service_commands.cc.
    private enum Command: UInt8 {
        case setTabWindow = 0
        case setTabIndexInWindow = 2
        case updateTabNavigation = 6
        case setSelectedNavigationIndex = 7
        case setWindowType = 9
        case setPinnedState = 12
        case tabClosed = 16
        case windowClosed = 17
    }

    /// The newest session file in a profile directory, if there is one.
    static func latestSessionFile(profileDir: URL) -> URL? {
        let dir = profileDir.appendingPathComponent("Sessions", isDirectory: true)
        let fm = FileManager.default
        if let names = try? fm.contentsOfDirectory(atPath: dir.path) {
            // Session_<time>: the time is in the name, so the largest one is the newest.
            let best = names.filter { $0.hasPrefix("Session_") }
                .max { (Int64($0.dropFirst(8)) ?? 0) < (Int64($1.dropFirst(8)) ?? 0) }
            if let best { return dir.appendingPathComponent(best) }
        }
        // Older Chrome kept one "Current Session" file in the profile itself.
        let legacy = profileDir.appendingPathComponent("Current Session")
        return fm.fileExists(atPath: legacy.path) ? legacy : nil
    }

    /// Every open tab of the session's normal windows, window by window, in the order the tab strip shows them.
    static func parse(_ data: Data) throws -> [ImportedTab] {
        let bytes = [UInt8](data)
        guard bytes.count >= 8, bytes[0..<4] == [0x53, 0x4E, 0x53, 0x53] else {   // "SNSS"
            throw ImportError.unreadable(L10n.t("The session file has an unexpected format."))
        }
        struct Tab {
            var window: Int32?
            var index: Int32 = 0
            var navs: [Int32: (url: String, title: String)] = [:]
            var selected: Int32?
            var pinned = false
            var order: Int
        }
        var tabs: [Int32: Tab] = [:]
        var windowOrder: [Int32] = []
        var windowType: [Int32: Int32] = [:]
        var closedWindows = Set<Int32>()
        var seen = 0
        func tab(_ id: Int32) -> Tab {
            if let t = tabs[id] { return t }
            seen += 1
            return Tab(order: seen)
        }

        var p = 8
        while p + 2 <= bytes.count {
            let size = Int(bytes[p]) | Int(bytes[p + 1]) << 8
            p += 2
            guard size > 0, p + size <= bytes.count else { break }
            let id = bytes[p]
            let body = Array(bytes[(p + 1)..<(p + size)])
            p += size
            var r = Reader(body)
            switch Command(rawValue: id) {
            case .setTabWindow:
                guard let w = r.int32(), let t = r.int32() else { continue }
                var x = tab(t); x.window = w; tabs[t] = x
                if !windowOrder.contains(w) { windowOrder.append(w) }
            case .setTabIndexInWindow:
                guard let t = r.int32(), let i = r.int32() else { continue }
                var x = tab(t); x.index = i; tabs[t] = x
            case .updateTabNavigation:
                // A pickle: its payload size, then the tab id, the navigation's index, its URL and its title.
                _ = r.uint32()
                guard let t = r.int32(), let i = r.int32(), let url = r.string() else { continue }
                let title = r.string16() ?? ""
                var x = tab(t); x.navs[i] = (url, title); tabs[t] = x
            case .setSelectedNavigationIndex:
                guard let t = r.int32(), let i = r.int32() else { continue }
                var x = tab(t); x.selected = i; tabs[t] = x
            case .setWindowType:
                guard let w = r.int32(), let type = r.int32() else { continue }
                windowType[w] = type
            case .setPinnedState:
                guard let t = r.int32(), let b = r.uint8() else { continue }
                var x = tab(t); x.pinned = b != 0; tabs[t] = x
            case .tabClosed:
                guard let t = r.int32() else { continue }
                tabs[t] = nil
            case .windowClosed:
                guard let w = r.int32() else { continue }
                closedWindows.insert(w)
            case nil:
                continue
            }
        }

        var out: [ImportedTab] = []
        for w in windowOrder where !closedWindows.contains(w) && (windowType[w] ?? 0) == 0 {
            let members = tabs.values.filter { $0.window == w }.sorted { ($0.index, $0.order) < ($1.index, $1.order) }
            for t in members {
                // The current navigation; else the newest one the log kept.
                let nav = t.selected.flatMap { t.navs[$0] } ?? t.navs.max { $0.key < $1.key }?.value
                guard let nav, let u = URL(string: nav.url), u.scheme == "http" || u.scheme == "https" else { continue }
                out.append(ImportedTab(url: nav.url, title: nav.title.isEmpty ? nav.url : nav.title, pinned: t.pinned))
            }
        }
        // Pinned tabs lead the strip in Chrome; keep that across windows too.
        return out.filter(\.pinned) + out.filter { !$0.pinned }
    }

    /// Little-endian fields aligned the way Chromium's Pickle writes them (each to 4 bytes).
    private struct Reader {
        let b: [UInt8]
        var p = 0
        init(_ b: [UInt8]) { self.b = b }

        mutating func uint8() -> UInt8? {
            guard p < b.count else { return nil }
            defer { p += 1 }
            return b[p]
        }
        mutating func uint32() -> UInt32? {
            guard p + 4 <= b.count else { return nil }
            defer { p += 4 }
            return UInt32(b[p]) | UInt32(b[p + 1]) << 8 | UInt32(b[p + 2]) << 16 | UInt32(b[p + 3]) << 24
        }
        mutating func int32() -> Int32? { uint32().map { Int32(bitPattern: $0) } }
        private mutating func align() { p = (p + 3) & ~3 }

        mutating func string() -> String? {
            guard let n = int32(), n >= 0, p + Int(n) <= b.count else { return nil }
            let s = String(decoding: b[p..<(p + Int(n))], as: UTF8.self)
            p += Int(n); align()
            return s
        }
        mutating func string16() -> String? {
            guard let n = int32(), n >= 0, p + Int(n) * 2 <= b.count else { return nil }
            var units: [UInt16] = []
            units.reserveCapacity(Int(n))
            for i in 0..<Int(n) { units.append(UInt16(b[p + 2 * i]) | UInt16(b[p + 2 * i + 1]) << 8) }
            p += Int(n) * 2; align()
            return String(decoding: units, as: UTF16.self)
        }
    }
}
