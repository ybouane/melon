import Foundation

/// A tab that was archived (Arc's "Archive"): kept as a title + URL so it can be reopened later.
struct ArchivedTab: Codable, Identifiable, Equatable {
    var id = UUID()
    var title: String
    var url: String
    var spaceId: String?
    var archivedAt: Date
    /// The folder it sat in, for the list's subtitle (a folder tab is never auto-archived, but can be archived by hand).
    var folderName: String?
}

/// The list behind the Archive panel. Persisted as JSON next to the session; newest first, capped.
@MainActor
final class ArchiveStore: ObservableObject {
    static let shared = ArchiveStore()
    static let cap = 500
    @Published private(set) var items: [ArchivedTab] = []
    private let file: URL

    init(file: URL = AppPaths.support.appendingPathComponent("archive.json")) {
        self.file = file
        if let data = try? Data(contentsOf: file),
           let list = Log.attempt("decode \(file.lastPathComponent)", { try Self.decoder.decode([ArchivedTab].self, from: data) }) {
            items = list
        }
    }

    private static var decoder: JSONDecoder { let d = JSONDecoder(); d.dateDecodingStrategy = .secondsSince1970; return d }
    private static var encoder: JSONEncoder { let e = JSONEncoder(); e.dateEncodingStrategy = .secondsSince1970; return e }

    /// Archive a tab. Re-archiving the same page in the same Space replaces the older entry instead of stacking copies.
    func add(_ tab: ArchivedTab) {
        items.removeAll { $0.url == tab.url && $0.spaceId == tab.spaceId }
        items.insert(tab, at: 0)
        if items.count > Self.cap { items.removeLast(items.count - Self.cap) }
        save()
    }

    func remove(_ id: UUID) {
        items.removeAll { $0.id == id }
        save()
    }

    func clear(spaceId: String?) {
        items.removeAll { $0.spaceId == spaceId }
        save()
    }

    private func save() {
        Log.attempt("save \(file.lastPathComponent)") { try Self.encoder.encode(items).write(to: file, options: .atomic) }
    }

    /// Has a tab sat unused for `hours`? 0 = auto-archive is off.
    nonisolated static func isStale(lastActive: Date, now: Date, hours: Int) -> Bool {
        hours > 0 && now.timeIntervalSince(lastActive) >= Double(hours) * 3600
    }
}
