import Foundation
import Observation
import WebKit

/// WKDownload bookkeeping. Files land in Documents/Downloads, which the Files app shows (UIFileSharingEnabled).
///
/// As Safari, a download is asked about first ("Do you want to download “x.zip”?"). The file comes in meanwhile, to a
/// staging folder: WebKit cancels a download whose destination isn't given right away. Download moves it to Downloads
/// (now, or when it is complete); Cancel stops it and deletes what came in.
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

    /// A download waiting for the person to say yes or no.
    struct Request: Identifiable, Equatable {
        let id: String
        var filename: String
        var size: Int64
        var host: String?
    }

    private(set) var items: [Item] = [] { didSet { file.save(items.filter { $0.state != .running }) } }
    /// Bumped when a download finishes, for a toolbar badge.
    private(set) var unseenFinished = 0
    /// Downloads to ask about, in order.
    @ObservationIgnored private var requests: [Request] = []
    /// The one asked about on screen. The next is shown a moment after it is answered, as a new alert.
    private(set) var request: Request?
    /// The download the toast over the page shows: the last one said yes to, until a while after it ends.
    private(set) var toastId: String?
    var toastItem: Item? { toastId.flatMap { id in items.first { $0.id == id } } }

    private struct Entry {
        let download: WKDownload
        var item: Item
        /// Where the file is coming in, until it is moved to Downloads.
        var staged: URL?
        /// nil while the person hasn't answered.
        var accepted: Bool?
        /// The download ended before the answer: how.
        var ended: (state: Item.State, error: String?)?
    }

    @ObservationIgnored private let file = JSONFile<[Item]>("downloads")
    @ObservationIgnored private var active: [ObjectIdentifier: Entry] = [:]
    @ObservationIgnored private var timer: Timer?

    override init() {
        super.init()
        let fm = FileManager.default
        items = (file.load() ?? []).compactMap { item in
            guard var path = item.localPath else { return nil }
            // Earlier versions kept the path percent-encoded ("My%20File.pdf").
            if !fm.fileExists(atPath: path), let plain = path.removingPercentEncoding, fm.fileExists(atPath: plain) { path = plain }
            guard fm.fileExists(atPath: path) else { return nil }
            var item = item
            item.localPath = path
            return item
        }
        try? FileManager.default.removeItem(at: Self.staging)
    }

    static var directory: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appending(path: "Downloads", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private static var staging: URL { FileManager.default.temporaryDirectory.appending(path: "Downloading", directoryHint: .isDirectory) }

    func track(_ download: WKDownload) {
        download.delegate = self
        let url = download.originalRequest?.url
        let name = url.map { $0.scheme == "blob" || $0.scheme == "data" ? "" : $0.lastPathComponent } ?? ""
        active[ObjectIdentifier(download)] = Entry(download: download,
                                                   item: Item(filename: name.isEmpty || name == "/" ? "Download" : name, sourceURL: url?.absoluteString))
        startTimer()
    }

    /// The person's answer to "Do you want to download …?".
    func answer(_ request: Request, download yes: Bool) {
        unask(request.id)
        guard let key = key(of: request.id), var e = active[key] else { return }
        guard yes else {
            if e.ended == nil { e.download.cancel { _ in } }
            discard(key)
            return
        }
        e.accepted = true
        active[key] = e
        items.insert(e.item, at: 0)
        toastId = e.item.id
        if let ended = e.ended { finish(key, state: ended.state, error: ended.error) }
    }

    func cancel(_ item: Item) {
        guard let key = key(of: item.id), let e = active[key] else { return }
        e.download.cancel { _ in }
        finish(key, state: .cancelled, error: nil)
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

    func dismissToast(_ id: String) { if toastId == id { toastId = nil } }

    // MARK: Bookkeeping

    private func ask(_ r: Request) {
        requests.append(r)
        if request == nil { request = r }
    }

    private func unask(_ id: String) {
        requests.removeAll { $0.id == id }
        guard request?.id == id else { return }
        request = nil
        guard !requests.isEmpty else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(450))
            guard let self, self.request == nil else { return }
            self.request = self.requests.first
        }
    }

    private func key(of id: String) -> ObjectIdentifier? { active.first { $0.value.item.id == id }?.key }

    private func startTimer() {
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
    }

    /// Progress of the downloads said yes to, for the list and the toast.
    private func tick() {
        guard !active.isEmpty else { timer?.invalidate(); timer = nil; return }
        for (_, e) in active where e.accepted == true {
            let p = e.download.progress
            guard let i = items.firstIndex(where: { $0.id == e.item.id }) else { continue }
            if items[i].received != p.completedUnitCount || items[i].expected != max(p.totalUnitCount, 0) {
                items[i].received = p.completedUnitCount
                items[i].expected = max(p.totalUnitCount, 0)
            }
        }
    }

    /// A download said no to (or failed before it was answered): gone, with what came in.
    private func discard(_ key: ObjectIdentifier) {
        guard let e = active.removeValue(forKey: key) else { return }
        unask(e.item.id)
        if let dir = e.staged?.deletingLastPathComponent() { try? FileManager.default.removeItem(at: dir) }
    }

    /// The end of a download said yes to: a complete file moves to Downloads.
    private func finish(_ key: ObjectIdentifier, state: Item.State, error: String?) {
        guard let e = active.removeValue(forKey: key) else { return }
        var state = state, message = error
        var path: String?
        if let staged = e.staged {
            if state == .finished {
                let dest = uniqueDestination(for: staged.lastPathComponent)
                do {
                    try FileManager.default.moveItem(at: staged, to: dest)
                    path = dest.path(percentEncoded: false)
                } catch {
                    state = .failed
                    message = "Couldn’t save the file."
                }
            }
            try? FileManager.default.removeItem(at: staged.deletingLastPathComponent())
        }
        if let i = items.firstIndex(where: { $0.id == e.item.id }) {
            items[i].state = state
            items[i].error = message
            if let path {
                items[i].localPath = path
                items[i].filename = (path as NSString).lastPathComponent
                let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int64) ?? nil
                items[i].received = size ?? max(items[i].received, items[i].expected)
                items[i].expected = items[i].received
            }
        }
        if state == .finished { unseenFinished += 1 }
    }

    /// The download ended: finished now if it was said yes to, else kept until the answer.
    private func ended(_ download: WKDownload, state: Item.State, error: String?) {
        let key = ObjectIdentifier(download)
        guard var e = active[key] else { return }
        switch e.accepted {
        case true?: finish(key, state: state, error: error)
        case nil where state == .finished:
            e.ended = (state, error)
            active[key] = e
        default: discard(key)   // failed before it was answered: nothing to ask about any more
        }
    }

    private func uniqueDestination(for name: String) -> URL {
        let dir = Self.directory
        let base = (name as NSString).deletingPathExtension, ext = (name as NSString).pathExtension
        var url = dir.appending(path: name)
        var n = 2
        while FileManager.default.fileExists(atPath: url.path(percentEncoded: false)) {
            url = dir.appending(path: ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
            n += 1
        }
        return url
    }
}

extension DownloadManager: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let key = ObjectIdentifier(download)
        guard var e = active[key] else { return nil }
        let name = (suggestedFilename.isEmpty ? e.item.filename : suggestedFilename).replacingOccurrences(of: "/", with: "-")
        let dir = Self.staging.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        e.staged = dir.appending(path: name)
        e.item.filename = name
        e.item.expected = max(0, response.expectedContentLength)
        active[key] = e
        let source = download.originalRequest?.url
        let host = source?.scheme == "blob" || source?.scheme == "data" ? download.webView?.url?.host() : source?.host()
        ask(Request(id: e.item.id, filename: name, size: e.item.expected, host: host))
        return e.staged
    }

    func downloadDidFinish(_ download: WKDownload) {
        ended(download, state: .finished, error: nil)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        let e = error as NSError
        ended(download, state: e.code == NSURLErrorCancelled ? .cancelled : .failed, error: e.code == NSURLErrorCancelled ? nil : e.localizedDescription)
    }
}
