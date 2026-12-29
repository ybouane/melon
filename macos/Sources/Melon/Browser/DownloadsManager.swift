import AppKit
import WebKit

/// One download (active or finished).
struct DownloadItem: Identifiable {
    let id = UUID()
    var filename: String
    var progress: Double
    var state: State
    var localURL: URL?
    /// The engine's id for this download (Chromium-engine downloads only) — what pause/cancel address.
    var guid: String?
    /// Human-readable failure reason when `state == .failed`.
    var error: String?
    /// Where the file came from, and the page that started it (engine downloads; the WKWebView path knows the URL only).
    var url: URL?
    var sourceURL: URL?
    var mimeType: String?
    /// Byte counts (-1 unknown), current speed in bytes/s, and the engine's estimate of the time left (-1 unknown).
    var receivedBytes: Int64 = -1
    var totalBytes: Int64 = -1
    var speed: Int64 = 0
    var timeRemaining: Double = -1
    /// Chromium can resume this interrupted download where it stopped (else Retry starts it again).
    var canResume = false
    /// Held by Chromium until the person says Keep: the kind of file, or how it came, can harm the computer.
    var dangerous = false
    var startTime: Date?
    /// When it joined the list (the tray shows recent downloads only).
    let addedAt = Date()
    enum State { case active, paused, done, failed }

    var isInProgress: Bool { state == .active || state == .paused }
    /// How far along (0-1); nil while the size isn't known.
    var fraction: Double? { totalBytes > 0 || progress > 0 ? min(1, max(0, progress)) : nil }
    /// Coming in right now (not paused, nor held for Keep): what an indeterminate indicator moves for.
    var isMoving: Bool { state == .active && !dangerous }
    /// A finished download whose file is still where it was saved (it may since have been moved or deleted).
    var fileExists: Bool {
        guard state == .done, let localURL else { return false }
        return FileManager.default.fileExists(atPath: localURL.path)
    }
    /// The extension the finished file will have (an in-progress engine download's path ends in .crdownload).
    var displayExtension: String { (filename as NSString).pathExtension }
}

/// Handles WKWebView downloads: routes to ~/Downloads, tracks progress, and
/// backs the downloads tray in the top bar. Shared singleton; each tab attaches its WKDownloads.
@MainActor
final class DownloadsManager: NSObject, ObservableObject, WKDownloadDelegate {
    static let shared = DownloadsManager()
    @Published private(set) var items: [DownloadItem] = [] {
        didSet { announceChanges(from: oldValue) }
    }
    /// Ticks when a download starts, for the Downloads button's arrival animation; `lastArrival` lets a button that
    /// only appears with the first download play it too.
    @Published private(set) var arrivals = 0
    private(set) var lastArrival = Date.distantPast

    /// What the tray lists: downloads still going, and the last day's, at most `recentLimit` (Chrome's bubble shows
    /// recent ones too); everything is still in the Downloads folder.
    static let recentLimit = 8
    var recent: [DownloadItem] {
        let dayAgo = Date().addingTimeInterval(-86_400)
        let keep = items.filter { $0.isInProgress || $0.addedAt > dayAgo }
        return Array(keep.prefix(Self.recentLimit))
    }

    /// Ticks when the last running download ends and at least one of them finished (the button's "done" pulse).
    @Published private(set) var finishes = 0
    /// The download whose arrival animation is due (the newest to get a destination).
    private(set) var lastArrivalId: UUID?
    private var arrivedIds: Set<UUID> = []

    /// The running downloads together: bytes received over bytes expected (the mean of their progress when there are no
    /// byte counts); nil while nothing is running or one of them has no known size.
    var combinedProgress: Double? {
        let run = items.filter { $0.isInProgress }
        guard !run.isEmpty, run.allSatisfy({ $0.fraction != nil }) else { return nil }
        let known = run.filter { $0.totalBytes > 0 && $0.receivedBytes >= 0 }
        if known.count == run.count {
            let total = known.reduce(Int64(0)) { $0 + $1.totalBytes }
            let got = known.reduce(Int64(0)) { $0 + min($1.receivedBytes, $1.totalBytes) }
            return total > 0 ? Double(got) / Double(total) : nil
        }
        return run.compactMap(\.fraction).reduce(0, +) / Double(run.count)
    }

    /// VoiceOver: announce a download starting, finishing or failing. A download "starts" (for the arrival animation
    /// too) once it has somewhere to be saved: with "Ask where to save" Chromium reports it before the file dialog is
    /// answered, with no path yet, and a cancelled dialog never gets one.
    private func announceChanges(from old: [DownloadItem]) {
        let before = Dictionary(uniqueKeysWithValues: old.map { ($0.id, $0.state) })
        var finished = false
        for d in items {
            // A download first seen already finished is history the engine replays at launch: it has no arrival to show.
            if !arrivedIds.contains(d.id), before[d.id] == nil, d.state == .done {
                arrivedIds.insert(d.id)
                continue
            }
            if !arrivedIds.contains(d.id), d.localURL != nil, d.state != .failed {
                arrivedIds.insert(d.id)
                A11y.announce(L10n.t("Download started: {filename}", ["filename": d.filename]))
                lastArrivalId = d.id
                arrivals &+= 1
                lastArrival = Date()
            }
            guard let prev = before[d.id] else { continue }
            if prev == .active, d.state == .done { A11y.announce(L10n.t("Download complete: {filename}", ["filename": d.filename])); finished = true }
            else if prev == .active, d.state == .failed { A11y.announce(L10n.t("Download failed: {filename}", ["filename": d.filename]), urgent: true) }
        }
        if finished, !hasActive { finishes &+= 1 }
    }

    private var idFor: [ObjectIdentifier: UUID] = [:]
    private var obs: [ObjectIdentifier: NSKeyValueObservation] = [:]

    func attach(_ download: WKDownload) { download.delegate = self }

    private var engineItems: [String: UUID] = [:]

    /// Wire Chromium-engine downloads (which Chromium saves itself) into the same tray.
    func observeEngine() {
        EngineBridge.shared.engine?.setDownloadObserver? { [weak self] guid, name, path, progress, state, error in
            Task { @MainActor in self?.engineUpdate(guid, name, path, progress, state, error) }
        }
        // Sizes, speed, time left and where the file came from (engines from before it have only the call above).
        EngineBridge.shared.engine?.setDownloadDetailObserver? { [weak self] detail in
            let d = detail as? [String: Any] ?? [:]
            Task { @MainActor in self?.engineDetail(d) }
        }
    }

    private func engineDetail(_ d: [String: Any]) {
        guard let guid = d["guid"] as? String, let id = engineItems[guid],
              let i = items.firstIndex(where: { $0.id == id }) else { return }
        func url(_ k: String) -> URL? { (d[k] as? String).flatMap { $0.isEmpty ? nil : URL(string: $0) } }
        func int(_ k: String) -> Int64 { (d[k] as? NSNumber)?.int64Value ?? -1 }
        var it = items[i]
        it.url = url("url") ?? it.url
        it.sourceURL = url("sourceURL") ?? url("referrer") ?? it.sourceURL
        if let m = d["mime"] as? String, !m.isEmpty { it.mimeType = m }
        it.receivedBytes = int("receivedBytes")
        it.totalBytes = int("totalBytes")
        it.speed = max(0, int("speed"))
        it.timeRemaining = (d["timeRemaining"] as? NSNumber)?.doubleValue ?? -1
        it.canResume = (d["canResume"] as? NSNumber)?.boolValue ?? false
        it.dangerous = (d["dangerous"] as? NSNumber)?.boolValue ?? false
        if let t = (d["startTime"] as? NSNumber)?.doubleValue, t > 0 { it.startTime = Date(timeIntervalSince1970: t) }
        items[i] = it
    }

    private func engineUpdate(_ guid: String, _ name: String, _ path: String, _ progress: Double,
                              _ state: String, _ error: String) {
        let st: DownloadItem.State = state == "done" ? .done : (state == "failed" ? .failed : (state == "paused" ? .paused : .active))
        let url = path.isEmpty ? nil : URL(fileURLWithPath: path)
        if let id = engineItems[guid], let i = items.firstIndex(where: { $0.id == id }) {
            items[i].filename = name.isEmpty ? items[i].filename : name
            items[i].progress = max(0, progress)
            items[i].state = st
            items[i].localURL = url ?? items[i].localURL
            items[i].error = st == .failed ? (error.isEmpty ? L10n.t("Download failed") : error) : nil
        } else {
            var item = DownloadItem(filename: name.isEmpty ? L10n.t("Download") : name, progress: max(0, progress),
                                    state: st, localURL: url, guid: guid)
            item.error = st == .failed ? (error.isEmpty ? L10n.t("Download failed") : error) : nil
            items.insert(item, at: 0)
            engineItems[guid] = item.id
        }
    }

    func reveal(_ item: DownloadItem) {
        guard let url = item.localURL else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }
    func open(_ item: DownloadItem) {
        guard let url = item.localURL, item.state == .done else { return }
        if url.pathExtension.lowercased() == "zip" { unzip(url); return }
        NSWorkspace.shared.open(url)
    }

    /// Unpacks a .zip next to itself and shows the result in Finder, as double-clicking it there would (one item stays as
    /// it is, several go in a folder named after the archive; a name already taken gets " 2"). Done here rather than by
    /// handing the file to Archive Utility, which unpacks without any sign of it; if `ditto` can't read it the file opens
    /// the usual way.
    private func unzip(_ zip: URL) {
        Task.detached(priority: .userInitiated) {
            let fm = FileManager.default
            let dir = zip.deletingLastPathComponent()
            let tmp = dir.appendingPathComponent(".melon-unzip-\(UUID().uuidString)")
            func unique(_ name: String) -> URL {
                var u = dir.appendingPathComponent(name); var n = 2
                let ns = name as NSString
                while fm.fileExists(atPath: u.path) {
                    u = dir.appendingPathComponent(ns.pathExtension.isEmpty ? "\(name) \(n)" : "\(ns.deletingPathExtension) \(n).\(ns.pathExtension)"); n += 1
                }
                return u
            }
            do {
                try fm.createDirectory(at: tmp, withIntermediateDirectories: false)
                let p = Process()
                p.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
                p.arguments = ["-x", "-k", zip.path, tmp.path]
                p.standardError = Pipe()
                try p.run(); p.waitUntilExit()
                guard p.terminationStatus == 0 else { throw CocoaError(.fileReadCorruptFile) }
                let top = try fm.contentsOfDirectory(at: tmp, includingPropertiesForKeys: nil)
                    .filter { $0.lastPathComponent != "__MACOSX" && $0.lastPathComponent != ".DS_Store" }
                let result: URL
                if top.count == 1 {
                    result = unique(top[0].lastPathComponent)
                    try fm.moveItem(at: top[0], to: result)
                    try? fm.removeItem(at: tmp)
                } else {
                    result = unique(zip.deletingPathExtension().lastPathComponent)
                    try fm.moveItem(at: tmp, to: result)
                }
                await MainActor.run { NSWorkspace.shared.activateFileViewerSelecting([result]) }
            } catch {
                try? fm.removeItem(at: tmp)
                NSLog("[Melon] unzip failed (%@): %@", zip.lastPathComponent, error.localizedDescription)
                await MainActor.run { _ = NSWorkspace.shared.open(zip) }
            }
        }
    }
    func clearFinished() {
        for d in items where !d.isInProgress { if let g = d.guid { _ = EngineBridge.shared.engine?.downloadAction?("remove", forGuid: g) } }
        items.removeAll { !$0.isInProgress }
    }

    /// Pause / resume / cancel an engine download, or drop a finished one from the list.
    func control(_ item: DownloadItem, _ action: String) {
        if let g = item.guid { _ = EngineBridge.shared.engine?.downloadAction?(action, forGuid: g) }
        if action == "remove" { items.removeAll { $0.id == item.id } }
    }

    /// Tries a failed or cancelled download again: Chromium resumes it where it stopped when it can (same row), or
    /// starts it over from its URL (a new row, so the old one goes).
    func retry(_ item: DownloadItem) {
        guard let g = item.guid, EngineBridge.shared.engine?.downloadAction?("retry", forGuid: g) == true else { return }
        if !item.canResume || item.error == "Cancelled" { items.removeAll { $0.id == item.id } }
    }

    func open(_ item: DownloadItem, with app: URL) {
        guard let url = item.localURL, item.fileExists else { return }
        NSWorkspace.shared.open([url], withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration()) { _, err in
            if let err { NSLog("[Melon] open download with app failed: %@", err.localizedDescription) }
        }
    }

    /// Puts the file itself on the pasteboard, so it pastes into Finder, Mail or a web page as the file.
    func copyFile(_ item: DownloadItem) {
        guard let url = item.localURL, item.fileExists else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.writeObjects([url as NSURL])
    }
    func copyLink(_ item: DownloadItem) { copyString(item.url?.absoluteString) }
    func copyPath(_ item: DownloadItem) { copyString(item.localURL?.path) }
    private func copyString(_ s: String?) {
        guard let s, !s.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(s, forType: .string)
    }

    /// Moves the downloaded file to the Trash and drops its row.
    func trash(_ item: DownloadItem) {
        guard let url = item.localURL, item.fileExists else { return }
        NSWorkspace.shared.recycle([url]) { [weak self] _, err in
            Task { @MainActor in
                if let err { NSLog("[Melon] move download to trash failed: %@", err.localizedDescription); return }
                self?.control(item, "remove")
            }
        }
    }

    /// The Downloads folder in Finder.
    func revealDownloadsFolder() {
        let dir = items.first(where: { $0.state == .done })?.localURL?.deletingLastPathComponent()
            ?? FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        if let dir { NSWorkspace.shared.open(dir) }
    }

    /// Dev: rows for screenshots (`--melon-test-downloads`): the files in `dir` as finished downloads, plus an active,
    /// a paused and a failed one.
    func seedForTest(dir: URL) {
        let files = ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey])) ?? [])
            .filter { !$0.lastPathComponent.hasPrefix(".") }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        var seeded: [DownloadItem] = []
        let base = "http://127.0.0.1:8765/"
        for f in files {
            var d = DownloadItem(filename: f.lastPathComponent, progress: 1, state: .done, localURL: f, guid: "test-\(f.lastPathComponent)")
            let size = Int64((try? f.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            d.receivedBytes = size; d.totalBytes = size
            d.url = URL(string: base + (f.lastPathComponent.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ""))
            d.sourceURL = URL(string: "https://example.com/files")
            seeded.append(d)
        }
        var active = DownloadItem(filename: "Melon-Design-Assets.zip", progress: 0.42, state: .active, localURL: nil, guid: "test-active")
        active.receivedBytes = 201_326_592; active.totalBytes = 479_330_304; active.speed = 8_650_000; active.timeRemaining = 32
        active.url = URL(string: "https://cdn.example.com/Melon-Design-Assets.zip"); active.sourceURL = URL(string: "https://example.com/design")
        var paused = DownloadItem(filename: "ubuntu-24.04-desktop-arm64.iso", progress: 0.18, state: .paused, localURL: nil, guid: "test-paused")
        paused.receivedBytes = 1_073_741_824; paused.totalBytes = 5_905_580_032
        paused.url = URL(string: "https://releases.ubuntu.com/24.04/ubuntu-24.04-desktop-arm64.iso")
        var failed = DownloadItem(filename: "quarterly-report.xlsx", progress: 0.6, state: .failed, localURL: nil, guid: "test-failed")
        failed.error = L10n.t("Network error"); failed.url = URL(string: "https://example.com/quarterly-report.xlsx")
        items = [active, paused] + seeded + [failed]
    }

    // MARK: - WKDownloadDelegate

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectory(forUser: NSUserName()) ?? URL(fileURLWithPath: NSHomeDirectory())
        let dest = unique(dir.appendingPathComponent(suggestedFilename))
        var item = DownloadItem(filename: dest.lastPathComponent, progress: 0, state: .active, localURL: dest)
        item.url = response.url ?? download.originalRequest?.url
        item.mimeType = response.mimeType
        item.totalBytes = response.expectedContentLength > 0 ? response.expectedContentLength : -1
        item.startTime = Date()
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
        let pr = download.progress
        if pr.totalUnitCount > 0 { items[i].totalBytes = pr.totalUnitCount; items[i].receivedBytes = pr.completedUnitCount }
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

    var hasActive: Bool { items.contains { $0.state == .active || $0.state == .paused } }
}
