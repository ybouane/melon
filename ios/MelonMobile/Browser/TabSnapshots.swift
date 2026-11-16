import UIKit
import WebKit
import Observation

/// Pictures of This Phone's tabs for the tab carousel. Taken from the live page (when it finishes loading, when the
/// drawer opens over it, when the app leaves it) and kept as small JPEGs in Caches so they survive a relaunch.
/// Private and synced tabs are never photographed.
@Observable @MainActor
final class TabSnapshots {
    private var images: [String: UIImage] = [:]
    @ObservationIgnored private var missing: Set<String> = []
    @ObservationIgnored private let dir: URL? = {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        let d = caches.appendingPathComponent("TabSnapshots", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }()

    func image(for tabId: String) -> UIImage? {
        if let img = images[tabId] { return img }
        guard !missing.contains(tabId), let file = file(tabId), let img = UIImage(contentsOfFile: file.path) else {
            missing.insert(tabId)
            return nil
        }
        images[tabId] = img
        return img
    }

    /// Photographs a page that is on screen. Pages that aren't in a window give nothing back, so this is a no-op then.
    func capture(_ page: WebPage) {
        guard case .phone(let id) = page.ref, page.webView.window != nil, page.hasLoaded,
              page.webView.bounds.width > 10, page.webView.bounds.height > 10 else { return }
        let config = WKSnapshotConfiguration()
        config.snapshotWidth = NSNumber(value: Double(min(page.webView.bounds.width, 430)))
        config.afterScreenUpdates = false
        page.webView.takeSnapshot(with: config) { [weak self] image, _ in
            guard let self, let image else { return }
            Task { @MainActor in self.store(image, for: id) }
        }
    }

    func remove(_ tabId: String) {
        images.removeValue(forKey: tabId)
        if let file = file(tabId) { try? FileManager.default.removeItem(at: file) }
    }

    /// Drops pictures of tabs that no longer exist.
    func prune(keeping ids: Set<String>) {
        for id in images.keys where !ids.contains(id) { images.removeValue(forKey: id) }
        guard let dir, let files = try? FileManager.default.contentsOfDirectory(atPath: dir.path) else { return }
        for name in files where !ids.contains((name as NSString).deletingPathExtension) {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
        }
    }

    private func store(_ image: UIImage, for id: String) {
        images[id] = image
        missing.remove(id)
        guard let file = file(id), let data = image.jpegData(compressionQuality: 0.72) else { return }
        Task.detached(priority: .utility) { try? data.write(to: file, options: .atomic) }
    }

    private func file(_ id: String) -> URL? {
        // Tab ids are UUIDs; anything else never becomes a path.
        guard UUID(uuidString: id) != nil else { return nil }
        return dir?.appendingPathComponent("\(id).jpg")
    }
}
