import Foundation
import Observation

/// Pictures of This Phone's tabs for the carousel. Kotlin photographs the page and hands the JPEG back ("web.snapshot");
/// private tabs' pictures stay in memory.
@Observable
final class TabSnapshots {
    private var images: [String: Data] = [:]
    @ObservationIgnored private var memoryOnly: Set<String> = []
    @ObservationIgnored private let dir: URL? = {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        let d = caches.appendingPathComponent("TabSnapshots", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }()

    func image(for tabId: String) -> Data? {
        if let data = images[tabId] { return data }
        guard !memoryOnly.contains(tabId), let file = file(tabId) else { return nil }
        return try? Data(contentsOf: file)
    }

    private struct Request: Encodable {
        var key: String
        var id: String
        var persist: Bool
    }

    func capture(_ page: WebPage) {
        guard page.hasLoaded else { return }
        switch page.ref {
        case .phone(let id): Bridge.host("web.snapshot", Request(key: page.key, id: id, persist: true))
        case .privateTab(let id): Bridge.host("web.snapshot", Request(key: page.key, id: id, persist: false))
        case .synced: break
        }
    }

    func put(_ image: Data, for id: String, persist: Bool) {
        images[id] = image
        guard persist else { memoryOnly.insert(id); return }
        if let file = file(id) { try? image.write(to: file, options: .atomic) }
    }

    func remove(_ tabId: String) {
        images.removeValue(forKey: tabId)
        if memoryOnly.remove(tabId) != nil { return }
        if let file = file(tabId) { try? FileManager.default.removeItem(at: file) }
    }

    /// Drops the pictures of tabs that no longer exist.
    func prune(keeping ids: Set<String>) {
        guard let dir, let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for f in files where !ids.contains(f.deletingPathExtension().lastPathComponent) { try? FileManager.default.removeItem(at: f) }
    }

    func removePrivate() {
        for id in memoryOnly { images.removeValue(forKey: id) }
        memoryOnly.removeAll()
    }

    private func file(_ id: String) -> URL? {
        guard UUID(uuidString: id) != nil else { return nil }
        return dir?.appendingPathComponent("\(id).jpg")
    }
}
