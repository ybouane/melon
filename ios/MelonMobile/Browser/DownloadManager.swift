import Foundation
import Observation
import MelonKit

/// One download under way, as whatever is fetching it reports it (`WKDownload` on the iPhone, OkHttp on Android).
@MainActor
protocol DownloadTransfer: AnyObject {
    func stop()
    var receivedBytes: Int64 { get }
    var expectedBytes: Int64 { get }
}

/// The downloads list, the question asked first and the toast. Where a finished file ends up is the platform's
/// (`kept`, `delete`, `keep`).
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

        /// The second line of its row in Downloads while it comes in.
        var progressText: String {
            let got = DownloadManager.size(received)
            return expected > 0 ? "\(got) of \(DownloadManager.size(expected))" : got
        }

        /// The second line of its toast.
        var toastText: String {
            let got = DownloadManager.size(received)
            switch state {
            case .running: return expected > 0 ? "\(got) of \(DownloadManager.size(expected))" : L("Downloading… {got}", ["got": got])
            case .finished: return L("Downloaded · {got}", ["got": got])
            case .failed: return error ?? L("Download failed")
            case .cancelled: return L("Stopped")
            }
        }
    }

    /// A download waiting for the person to say yes or no.
    struct Request: Identifiable, Equatable {
        let id: String
        var filename: String
        var size: Int64
        var host: String?

        var title: String { L("Do you want to download “{filename}”?", ["filename": filename]) }
        var message: String {
            [size > 0 ? DownloadManager.size(size) : nil, host.map { "from \($0)" }].compactMap { $0 }.joined(separator: " ")
        }
    }

    static func size(_ bytes: Int64) -> String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }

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
        let transfer: any DownloadTransfer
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
    @ObservationIgnored private var ticking = false

    override init() {
        super.init()
        // Those whose file has since gone are dropped.
        items = (file.load() ?? []).compactMap(Self.kept)
        try? FileManager.default.removeItem(at: Self.staging)
    }

    private static var staging: URL { FileManager.default.temporaryDirectory.appending(path: "Downloading", directoryHint: .isDirectory) }

    /// A download has started coming in.
    func begin(_ transfer: any DownloadTransfer, url: URL?) {
        let name = url.map { $0.scheme == "blob" || $0.scheme == "data" ? "" : $0.lastPathComponent } ?? ""
        active[ObjectIdentifier(transfer)] = Entry(transfer: transfer,
                                                   item: Item(filename: name.isEmpty || name == "/" ? "Download" : name, sourceURL: url?.absoluteString))
        startTimer()
    }

    /// A file name as it may be written and shown: no path separators, and none of the bidirectional controls that make
    /// "gpj.exe" read as "exe.jpg".
    private static func plainName(_ suggested: String) -> String {
        let kept = suggested.unicodeScalars.filter { !$0.properties.isBidiControl }
        let name = String(String.UnicodeScalarView(kept)).replacingOccurrences(of: "/", with: "-")
        // "." and "..", which can be all that is left, name a folder.
        return ["", ".", ".."].contains(name) ? "Download" : name
    }

    /// Its name and size are known: says where the file is to come in, and asks the person about it.
    func stage(_ transfer: any DownloadTransfer, suggestedFilename: String, expected: Int64, host: String?) -> URL? {
        let key = ObjectIdentifier(transfer)
        guard var e = active[key] else { return nil }
        let name = Self.plainName(suggestedFilename.isEmpty ? e.item.filename : suggestedFilename)
        let dir = Self.staging.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        e.staged = dir.appending(path: name)
        e.item.filename = name
        e.item.expected = max(0, expected)
        active[key] = e
        ask(Request(id: e.item.id, filename: name, size: e.item.expected, host: host))
        return e.staged
    }

    /// The person's answer to "Do you want to download …?".
    func answer(_ request: Request, download yes: Bool) {
        unask(request.id)
        guard let key = key(of: request.id), var e = active[key] else { return }
        guard yes else {
            if e.ended == nil { e.transfer.stop() }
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
        e.transfer.stop()
        finish(key, state: .cancelled, error: nil)
    }

    func remove(_ item: Item) {
        cancel(item)
        if let path = item.localPath { Self.delete(path) }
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
        guard !ticking else { return }
        ticking = true
        Task { [weak self] in
            while true {
                try? await Task.sleep(for: .milliseconds(400))
                guard let self else { return }
                if self.active.isEmpty { self.ticking = false; return }
                self.tick()
            }
        }
    }

    /// Progress of the downloads said yes to, for the list and the toast.
    private func tick() {
        for (_, e) in active where e.accepted == true {
            let received = e.transfer.receivedBytes, expected = max(e.transfer.expectedBytes, 0)
            guard let i = items.firstIndex(where: { $0.id == e.item.id }) else { continue }
            if items[i].received != received || items[i].expected != expected {
                items[i].received = received
                items[i].expected = expected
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
        let done = { [weak self] (state: Item.State, message: String?, path: String?, name: String?) in
            if let staged = e.staged { try? FileManager.default.removeItem(at: staged.deletingLastPathComponent()) }
            guard let self else { return }
            if let i = self.items.firstIndex(where: { $0.id == e.item.id }) {
                var item = self.items[i]
                item.state = state
                item.error = message
                if let path {
                    item.localPath = path
                    item.filename = name ?? item.filename
                    let size = Self.fileSize(path)
                    item.received = size ?? max(item.received, item.expected)
                    item.expected = item.received
                }
                self.items[i] = item
            }
            if state == .finished { self.unseenFinished += 1 }
        }
        guard let staged = e.staged, state == .finished else { return done(state, error, nil, nil) }
        keep(staged) { path, name in
            guard let path else { return done(.failed, L("Couldn’t save the file."), nil, nil) }
            done(.finished, error, path, name)
        }
    }

    /// The download ended: finished now if it was said yes to, else kept until the answer.
    func ended(_ transfer: any DownloadTransfer, state: Item.State, error: String?) {
        let key = ObjectIdentifier(transfer)
        guard var e = active[key] else { return }
        switch e.accepted {
        case true?: finish(key, state: state, error: error)
        case nil where state == .finished:
            e.ended = (state, error)
            active[key] = e
        default: discard(key)   // failed before it was answered: nothing to ask about any more
        }
    }
}
