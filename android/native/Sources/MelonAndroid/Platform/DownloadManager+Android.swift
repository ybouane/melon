import Foundation

/// Android's side of `DownloadManager`: OkHttp brings the file in (browser/Downloads.kt, with the page's cookies) and a
/// finished one goes to the phone's Downloads folder.

/// A file a page asked to download.
final class WebDownload: DownloadTransfer {
    let id = UUID().uuidString
    var url: String
    var filename: String
    var mimeType: String
    var userAgent: String
    var profile: String
    var referer: String?
    var host: String?
    var expected: Int64
    var receivedBytes: Int64 = 0
    var expectedBytes: Int64 { expected }

    /// Those Kotlin is fetching, by id.
    static var running: [String: WebDownload] = [:]

    init(url: String, filename: String, mimeType: String, userAgent: String, profile: String, referer: String?, host: String?, expected: Int64) {
        self.url = url
        self.filename = filename
        self.mimeType = mimeType
        self.userAgent = userAgent
        self.profile = profile
        self.referer = referer
        self.host = host
        self.expected = expected
    }

    func stop() {
        Self.running[id] = nil
        Bridge.host("download.stop", ["id": id])
    }
}

extension DownloadManager {
    private struct Start: Encodable {
        var id, url, path, userAgent, profile: String
        var referer: String?
    }

    private struct Path: Encodable { var path: String; var name: String; var mimeType: String }

    func track(_ download: WebDownload) {
        begin(download, url: URL(string: download.url))
        guard let staged = stage(download, suggestedFilename: download.filename, expected: download.expected, host: download.host) else { return }
        WebDownload.running[download.id] = download
        mimeTypes[staged.lastPathComponent] = download.mimeType
        Bridge.host("download.start", Start(id: download.id, url: download.url, path: staged.path, userAgent: download.userAgent,
                                            profile: download.profile, referer: download.referer))
    }

    static func kept(_ item: Item) -> Item? {
        guard let path = item.localPath, fileSize(path) != nil else { return nil }
        return item
    }

    static func delete(_ path: String) { Bridge.host("download.delete", ["path": path]) }

    /// Nil when the file is gone.
    static func fileSize(_ path: String) -> Int64? {
        guard let answer = Bridge.sync("download.size", Data(path.utf8)) else { return nil }
        return Int64(String(decoding: answer, as: UTF8.self))
    }

    func keep(_ staged: URL, then done: @escaping (String?, String?) -> Void) {
        struct Answer: Decodable { var path: String; var name: String }
        let name = staged.lastPathComponent
        Task {
            let answer: Answer? = try? await Bridge.ask("download.publish", Path(path: staged.path, name: name, mimeType: mimeTypes[name] ?? ""))
            done(answer?.path, answer?.name)
        }
    }
}

/// The type each download said it was, for the Downloads folder's entry.
private var mimeTypes: [String: String] = [:]
