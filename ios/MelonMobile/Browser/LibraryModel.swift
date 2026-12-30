import Foundation
import MelonKit

/// The history, favorites, archive and downloads sheets' rules, free of UI (the Android app links this file).

extension AppModel {
    /// Opens a URL from a library list, in a new tab of the Space being used.
    func openFromLibrary(_ url: URL) {
        // Clear the sheet before closing the drawer, so the root doesn't pick the same sheet up again.
        sheet = nil
        isDrawerPresented = false
        let space = isPrivateSelected ? Self.privateSpaceId : (isPhoneSelected ? Self.phoneSpaceId : selectedSpaceId)
        newTab(url: url, in: space)
    }

    /// Back to This Phone from the Archive, shown.
    func restoreAndOpen(_ a: ArchivedTab) {
        let t = phone.restore(a)
        sheet = nil
        isDrawerPresented = false
        open(.phone(t.id))
    }
}

enum HistoryList {
    /// The pages matching `query` (title or address), in day sections.
    static func days(_ history: [HistoryEntry], query: String) -> [(String, [HistoryEntry])] {
        let q = query.lowercased()
        let list = q.isEmpty ? history : history.filter { $0.title.lowercased().contains(q) || $0.url.lowercased().contains(q) }
        let f = DateFormatter(); f.locale = L10n.locale; f.dateStyle = .medium; f.doesRelativeDateFormatting = true
        var out: [(String, [HistoryEntry])] = []
        for e in list.prefix(800) {
            var day = f.string(from: e.visitedAt)
            #if !canImport(Darwin)
            // Android's Foundation has no relative dates.
            if Calendar.current.isDateInToday(e.visitedAt) { day = L("Today") }
            if Calendar.current.isDateInYesterday(e.visitedAt) { day = L("Yesterday") }
            #endif
            if out.last?.0 == day { out[out.count - 1].1.append(e) } else { out.append((day, [e])) }
        }
        return out
    }

    /// The choices under "Clear…".
    enum ClearRange: String, CaseIterable {
        case hour, today, all

        var title: String {
            switch self {
            case .hour: L("Last hour")
            case .today: L("Today")
            case .all: L("All history")
            }
        }

        var since: Date? {
            switch self {
            case .hour: .now.addingTimeInterval(-3600)
            case .today: Calendar.current.startOfDay(for: .now)
            case .all: nil
            }
        }
    }
}

enum FavoriteList {
    /// The favorites added here first, then each imported folder's, in the order they came.
    static func folders(_ favorites: [Favorite]) -> [(name: String, favorites: [Favorite])] {
        var order = [""]
        var by: [String: [Favorite]] = ["": []]
        for f in favorites {
            let name = f.folder ?? ""
            if by[name] == nil { order.append(name) }
            by[name, default: []].append(f)
        }
        return order.compactMap { name in by[name].flatMap { $0.isEmpty ? nil : (name, $0) } }
    }
}

extension PhoneStore {
    /// Reads a picked bookmarks file off the main thread and adds its web bookmarks to the favorites, under their folders'
    /// names. Returns what to tell the person.
    func importBookmarks(from url: URL) async -> String {
        let result = await Task.detached(priority: .userInitiated) { () -> Result<BookmarksFile.Result, Error> in
            Result { try BookmarksFile.read(url) }
        }.value
        switch result {
        case .failure(let error):
            return error.localizedDescription
        case .success(let file):
            let added = addFavorites(file.bookmarks.map {
                Favorite(url: $0.url, title: $0.title, folder: $0.path.isEmpty ? nil : $0.path.joined(separator: " / "))
            })
            var text = added == 0 ? L("They're all in your favorites already.") : L("Added {added} to your favorites.", ["added": added.formatted(.number.locale(L10n.locale))])
            if file.truncated { text += L(" Only the first {maxItems} bookmarks were read.", ["maxItems": BookmarksFile.maxItems.formatted(.number.locale(L10n.locale))]) }
            if file.skipped > 0 { text += " " + LN(file.skipped, "Left out 1 that isn't a web page.", "Left out {count} that aren't web pages.", ["count": file.skipped.formatted(.number.locale(L10n.locale))]) }
            return text
        }
    }
}
