import Foundation
import WebKit

/// The iPhone's side of `DownloadManager`: WKDownload brings the file in, and it lands in Documents/Downloads, which the
/// Files app shows (UIFileSharingEnabled).
extension WKDownload: DownloadTransfer {
    func stop() { cancel { _ in } }
    var receivedBytes: Int64 { progress.completedUnitCount }
    var expectedBytes: Int64 { progress.totalUnitCount }
}

extension DownloadManager {
    static var directory: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = docs.appending(path: "Downloads", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// A saved download as it is now, or nil when its file has gone.
    static func kept(_ item: Item) -> Item? {
        let fm = FileManager.default
        guard var path = item.localPath else { return nil }
        // Earlier versions kept the path percent-encoded ("My%20File.pdf").
        if !fm.fileExists(atPath: path), let plain = path.removingPercentEncoding, fm.fileExists(atPath: plain) { path = plain }
        guard fm.fileExists(atPath: path) else { return nil }
        var item = item
        item.localPath = path
        return item
    }

    static func delete(_ path: String) { try? FileManager.default.removeItem(atPath: path) }

    static func fileSize(_ path: String) -> Int64? {
        (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int64) ?? nil
    }

    /// Moves a complete file out of staging: its path and name, or nils when it couldn't.
    func keep(_ staged: URL, then done: (String?, String?) -> Void) {
        let dest = uniqueDestination(for: staged.lastPathComponent)
        do {
            try FileManager.default.moveItem(at: staged, to: dest)
            done(dest.path(percentEncoded: false), dest.lastPathComponent)
        } catch {
            done(nil, nil)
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

    func track(_ download: WKDownload) {
        download.delegate = self
        begin(download, url: download.originalRequest?.url)
    }
}

extension DownloadManager: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let source = download.originalRequest?.url
        let host = source?.scheme == "blob" || source?.scheme == "data" ? download.webView?.url?.host() : source?.host()
        return stage(download, suggestedFilename: suggestedFilename, expected: response.expectedContentLength, host: host)
    }

    func downloadDidFinish(_ download: WKDownload) {
        ended(download, state: .finished, error: nil)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        let e = error as NSError
        ended(download, state: e.code == NSURLErrorCancelled ? .cancelled : .failed, error: e.code == NSURLErrorCancelled ? nil : e.localizedDescription)
    }
}
