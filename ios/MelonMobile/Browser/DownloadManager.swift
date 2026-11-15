import Foundation
import Observation
import WebKit

/// WKDownload bookkeeping. Files land in Documents/Downloads, which the Files app shows (UIFileSharingEnabled).
@Observable @MainActor
final class DownloadManager: NSObject {
    struct Item: Identifiable, Codable, Hashable {
        enum State: String, Codable { case running, finished, failed, cancelled }
        var id: String = UUID().uuidString
        var filename: String
        var sourceURL: String?
        var localPath: String?
        var state: State = .running
        var received: Int64 = 0
        var expected: Int64 = 0
        var error: String?
        var startedAt: Date = .now

        var fraction: Double { expected > 0 ? Double(received) / Double(expected) : 0 }
        var fileURL: URL? { localPath.map { URL(filePath: $0) } }
    }

    private(set) var items: [Item] = [] { didSet { file.save(items.filter { $0.state != .running }) } }
    /// Bumped when a download finishes, for a toolbar badge.
    private(set) var unseenFinished = 0

    @ObservationIgnored private let file = JSONFile<[Item]>("downloads")
    @ObservationIgnored private var active: [ObjectIdentifier: (download: WKDownload, id: String, timer: Timer?)] = [:]

    override init() {
        super.init()
        items = (file.load() ?? []).filter { item in item.fileURL.map { FileManager.default.fileExists(atPath: $0.path()) } ?? false }
    }

    static var directory: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appending(path: "Downloads", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func track(_ download: WKDownload) {
        download.delegate = self
        let item = Item(filename: download.originalRequest?.url?.lastPathComponent ?? "Download", sourceURL: download.originalRequest?.url?.absoluteString)
        items.insert(item, at: 0)
        let id = item.id
        let timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self, weak download] _ in
            MainActor.assumeIsolated {
                guard let self, let download, let i = self.items.firstIndex(where: { $0.id == id }) else { return }
                let p = download.progress
                if self.items[i].received != p.completedUnitCount || self.items[i].expected != p.totalUnitCount {
                    self.items[i].received = p.completedUnitCount
                    self.items[i].expected = p.totalUnitCount
                }
            }
        }
        active[ObjectIdentifier(download)] = (download, id, timer)
    }

    func cancel(_ item: Item) {
        guard let entry = active.first(where: { $0.value.id == item.id }) else { return }
        entry.value.download.cancel { _ in }
        finish(entry.key, state: .cancelled, error: nil)
    }

    func remove(_ item: Item) {
        cancel(item)
        if let url = item.fileURL { try? FileManager.default.removeItem(at: url) }
        items.removeAll { $0.id == item.id }
    }

    func clearFinished() {
        items.removeAll { $0.state != .running }
    }

    func markSeen() { unseenFinished = 0 }

    private func update(_ download: WKDownload, _ change: (inout Item) -> Void) {
        guard let id = active[ObjectIdentifier(download)]?.id, let i = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[i])
    }

    private func finish(_ key: ObjectIdentifier, state: Item.State, error: String?) {
        guard let entry = active.removeValue(forKey: key) else { return }
        entry.timer?.invalidate()
        if let i = items.firstIndex(where: { $0.id == entry.id }) {
            items[i].state = state
            items[i].error = error
            if state == .finished { items[i].received = max(items[i].received, items[i].expected) }
        }
        if state == .finished { unseenFinished += 1 }
    }

    private func uniqueDestination(for name: String) -> URL {
        let dir = Self.directory
        let base = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
        var url = dir.appending(path: name)
        var n = 2
        while FileManager.default.fileExists(atPath: url.path()) {
            url = dir.appending(path: ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
            n += 1
        }
        return url
    }
}

extension DownloadManager: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let dest = uniqueDestination(for: suggestedFilename.isEmpty ? "Download" : suggestedFilename)
        update(download) {
            $0.filename = dest.lastPathComponent
            $0.localPath = dest.path()
            $0.expected = max(0, response.expectedContentLength)
        }
        return dest
    }

    func downloadDidFinish(_ download: WKDownload) {
        finish(ObjectIdentifier(download), state: .finished, error: nil)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        finish(ObjectIdentifier(download), state: .failed, error: error.localizedDescription)
    }
}
