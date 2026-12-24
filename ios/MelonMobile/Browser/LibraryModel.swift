import Foundation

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
        let f = DateFormatter(); f.dateStyle = .medium; f.doesRelativeDateFormatting = true
        var out: [(String, [HistoryEntry])] = []
        for e in list.prefix(800) {
            var day = f.string(from: e.visitedAt)
            #if !canImport(Darwin)
            // Android's Foundation has no relative dates.
            if Calendar.current.isDateInToday(e.visitedAt) { day = "Today" }
            if Calendar.current.isDateInYesterday(e.visitedAt) { day = "Yesterday" }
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
            case .hour: "Last hour"
            case .today: "Today"
            case .all: "All history"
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
