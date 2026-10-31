import AppKit
import WebKit

/// One download (active or finished).
struct DownloadItem: Identifiable {
    let id = UUID()
    var filename: String
    var progress: Double
    var state: State
    var localURL: URL?
    /// Human-readable failure reason when `state == .failed`.
    var error: String?
    enum State { case active, done, failed }
}

/// Handles WKWebView downloads (PLAN.md full-browser): routes to ~/Downloads, tracks progress, and
/// backs the downloads tray in the top bar. Shared singleton; each tab attaches its WKDownloads.
@MainActor
final class DownloadsManager: NSObject, ObservableObject, WKDownloadDelegate {
    static let shared = DownloadsManager()
    @Published private(set) var items: [DownloadItem] = []

    private var idFor: [ObjectIdentifier: UUID] = [:]
    private var obs: [ObjectIdentifier: NSKeyValueObservation] = [:]

    func attach(_ download: WKDownload) { download.delegate = self }

    func reveal(_ item: DownloadItem) {
        guard let url = item.localURL else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }
    func open(_ item: DownloadItem) {
        guard let url = item.localURL, item.state == .done else { return }
        NSWorkspace.shared.open(url)
    }
    func clearFinished() { items.removeAll { $0.state != .active } }

    // MARK: - WKDownloadDelegate

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectory(forUser: NSUserName()) ?? URL(fileURLWithPath: NSHomeDirectory())
        let dest = unique(dir.appendingPathComponent(suggestedFilename))
        let item = DownloadItem(filename: dest.lastPathComponent, progress: 0, state: .active, localURL: dest)
        items.insert(item, at: 0)
        idFor[ObjectIdentifier(download)] = item.id
        obs[ObjectIdentifier(download)] = download.progress.observe(\.fractionCompleted) { [weak self] p, _ in
            Task { @MainActor in self?.update(download, p.fractionCompleted) }
        }
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) { setState(download, .done, progress: 1) }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        NSLog("[Melon] download failed: %@", error.localizedDescription)
        // A partial file is useless (and would shadow the name); remove it.
        let partial = idFor[ObjectIdentifier(download)].flatMap { id in items.first { $0.id == id }?.localURL }
        setState(download, .failed, error: error.localizedDescription)
        if let partial, FileManager.default.fileExists(atPath: partial.path) {
            Log.attempt("remove partial download") { try FileManager.default.removeItem(at: partial) }
        }
    }

    // MARK: - Helpers

    private func update(_ download: WKDownload, _ p: Double) {
        guard let id = idFor[ObjectIdentifier(download)], let i = items.firstIndex(where: { $0.id == id }) else { return }
        items[i].progress = p
    }
    private func setState(_ download: WKDownload, _ s: DownloadItem.State, progress: Double? = nil, error: String? = nil) {
        let key = ObjectIdentifier(download)
        if let id = idFor[key], let i = items.firstIndex(where: { $0.id == id }) {
            items[i].state = s
            items[i].error = error
            if let progress { items[i].progress = progress }
        }
        obs[key]?.invalidate(); obs[key] = nil; idFor[key] = nil
    }
    private func unique(_ url: URL) -> URL {
        var u = url; var n = 1
        let base = url.deletingPathExtension().lastPathComponent
        let ext = url.pathExtension
        while FileManager.default.fileExists(atPath: u.path) {
            let name = ext.isEmpty ? "\(base) (\(n))" : "\(base) (\(n)).\(ext)"
            u = url.deletingLastPathComponent().appendingPathComponent(name); n += 1
        }
        return u
    }

    var hasActive: Bool { items.contains { $0.state == .active } }
}
