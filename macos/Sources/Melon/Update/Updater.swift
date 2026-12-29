import AppKit
import CryptoKit
import Foundation
import Security

/// A Melon version. The app's is the Chromium version its engine is built from, then Melon's own MAJOR.MINOR.PATCH
/// (158.0.8127.36-0.9.0; Melon Server's is just 0.9.0), and only the Melon part is compared. Versions from before that
/// scheme (the Chromium version plus an optional letter suffix: 158.0.8127.36-b, 156.0.8078.47-as) still parse, order among
/// themselves as they did (none < a < … < z < aa), and are older than every MAJOR.MINOR.PATCH version.
/// See tooling/melon-version.sh and tooling/versions.mjs.
struct MelonVersion: Comparable, CustomStringConvertible {
    /// The Chromium version in front, when there is one.
    let chromium: [Int]?
    /// MAJOR.MINOR.PATCH; nil for an old-format version.
    let melon: [Int]?
    /// An old-format version's letter suffix ("" for none).
    let suffix: String
    private let text: String

    init?(_ s: String) {
        func nums(_ x: Substring, _ n: Int) -> [Int]? {
            let p = x.split(separator: ".", omittingEmptySubsequences: false)
            guard p.count == n, p.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }) else { return nil }
            let v = p.compactMap { Int($0) }
            return v.count == n ? v : nil
        }
        let pieces = s.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        if pieces.count == 1, let m = nums(pieces[0], 3) {
            (chromium, melon, suffix) = (nil, m, "")
        } else if let c = nums(pieces[0], 4) {
            let rest = pieces.count > 1 ? pieces[1] : nil
            if let rest, let m = nums(rest, 3) {
                (chromium, melon, suffix) = (c, m, "")
            } else {
                let suf = rest.map(String.init) ?? ""
                guard suf.count <= 3, suf.allSatisfy({ ("a"..."z").contains($0) }), rest == nil || !suf.isEmpty else { return nil }
                (chromium, melon, suffix) = (c, nil, suf)
            }
        } else {
            return nil
        }
        text = s
    }

    var description: String { text }

    /// What About shows: "0.9.0" (or the whole old-format version).
    var melonString: String { melon.map { $0.map(String.init).joined(separator: ".") } ?? text }
    var chromiumString: String? { chromium.map { $0.map(String.init).joined(separator: ".") } }

    static func == (a: MelonVersion, b: MelonVersion) -> Bool { !(a < b) && !(b < a) }

    static func < (a: MelonVersion, b: MelonVersion) -> Bool {
        switch (a.melon, b.melon) {
        case let (x?, y?): return x.lexicographicallyPrecedes(y)
        case (nil, _?): return true
        case (_?, nil): return false
        case (nil, nil):
            let (x, y) = (a.chromium ?? [], b.chromium ?? [])
            if x != y { return x.lexicographicallyPrecedes(y) }
            if a.suffix.count != b.suffix.count { return a.suffix.count < b.suffix.count }
            return a.suffix < b.suffix
        }
    }
}

/// Melon updates itself from Melon Cloud (modelled on T3 Code's desktop updater): a check shortly after launch, then
/// hourly and on wake; a newer release is downloaded in the background, verified, and swapped in when Melon quits or
/// when the person picks Restart to Update.
///
/// What makes an update acceptable: the release was signed with Melon's offline release key (Ed25519 over
/// `melon|<version>|darwin|<arch>|<sha256>`, key pinned in Info.plist as `MelonReleasePublicKey`), the download matches
/// that sha256 and size, and the unpacked app has this app's bundle id, the advertised version and a valid code
/// signature that satisfies this app's own designated requirement. The cloud only says what exists; it can't make Melon
/// install anything the release key didn't sign.
@MainActor
final class Updater: ObservableObject {
    static let shared = Updater()

    enum Phase: Equatable {
        case disabled(String)
        case idle
        case checking
        case upToDate
        case downloading(Double?)
        case verifying
        case ready
        case failed(String)
    }

    struct Release: Decodable, Equatable {
        var version: String
        var notes: String?
        var publishedAt: Double?   // epoch ms
        var critical: Bool?
        var url: String
        var size: Int64
        var sha256: String
        var sig: String
    }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var release: Release?
    @Published private(set) var checkedAt: Date?
    /// A previous launch tried to install this version and Melon came back on the old one.
    @Published private(set) var notApplied: String?
    /// Download and stage updates without asking (on by default, as in T3 Code). Installing still waits for a quit.
    @Published var autoDownload: Bool { didSet { UserDefaults.standard.set(autoDownload, forKey: "updates.autoDownload") } }

    private var staged: URL?
    private var timer: Timer?
    private var task: Task<Void, Never>?
    private var relaunchAfterInstall = false

    static let startupDelay: TimeInterval = 15
    /// Hourly on stable; every 10 minutes on dev, where builds ship several times a day.
    static var pollInterval: TimeInterval { CloudConfig.updateChannel == "dev" ? 10 * 60 : 60 * 60 }

    var currentVersion: String { CloudConfig.appVersion }

    #if arch(arm64)
    static let arch = "arm64"
    #else
    static let arch = "x64"
    #endif

    private init() {
        autoDownload = UserDefaults.standard.object(forKey: "updates.autoDownload") as? Bool ?? true
        if let reason = Self.disabledReason { phase = .disabled(reason) }
    }

    // MARK: configuration

    /// Only an official build updates itself: a self-build has no Melon Cloud, and the environment overrides (for testing
    /// a feed) can't switch the updater on in one either.
    static var feedURL: URL? {
        guard CloudConfig.enabled else { return nil }
        if let s = ReleaseOverrides.env("MELON_UPDATE_URL"), let u = URL(string: s) { return u }
        return CloudConfig.baseURL
    }

    static var releaseKey: Curve25519.Signing.PublicKey? {
        let s = ReleaseOverrides.env("MELON_RELEASE_PUBKEY")
            ?? Bundle.main.object(forInfoDictionaryKey: "MelonReleasePublicKey") as? String
        guard let s, let raw = Data(base64URL: s) else { return nil }
        return try? Curve25519.Signing.PublicKey(rawRepresentation: raw)
    }

    /// Whether this build can update itself at all. A self-build has no feed or release key, so every update surface
    /// (the menu item, the Settings section) is left out rather than explained.
    static var isAvailable: Bool { feedURL != nil && releaseKey != nil }

    static var disabledReason: String? {
        if !isAvailable { return L10n.t("Updates aren't available in this build.") }
        if Bundle.main.bundlePath.contains("/AppTranslocation/") {
            return L10n.t("Move Melon to your Applications folder to get updates.")
        }
        guard MelonVersion(CloudConfig.appVersion) != nil else {
            return L10n.t("This build's version ({appVersion}) isn't a release version.", ["appVersion": CloudConfig.appVersion])
        }
        return nil
    }

    // MARK: lifecycle

    func start() {
        guard Self.disabledReason == nil else { return }
        readInstallRecord()
        // Nothing is staged at launch: drop what an earlier run unpacked but never installed.
        let parent = Bundle.main.bundleURL.deletingLastPathComponent()
        for d in (try? FileManager.default.contentsOfDirectory(atPath: parent.path)) ?? [] where d.hasPrefix(".Melon-update-") {
            try? FileManager.default.removeItem(at: parent.appendingPathComponent(d))
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.startupDelay) { [weak self] in self?.check(userInitiated: false) }
        timer = Timer.scheduledTimer(withTimeInterval: Self.pollInterval, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.check(userInitiated: false) }
        }
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.check(userInitiated: false) }
        }
    }

    /// Ask the cloud for a newer release; download it unless the person turned that off (then `release` is just offered).
    func check(userInitiated: Bool) {
        guard Self.disabledReason == nil else { return }
        switch phase {
        case .checking, .downloading, .verifying: return
        default: break
        }
        phase = .checking
        task = Task { [weak self] in
            guard let self else { return }
            do {
                let found = try await self.fetchLatest()
                self.checkedAt = Date()
                guard let found else {
                    self.release = nil
                    self.phase = .upToDate
                    return
                }
                if found == self.release, self.staged != nil {
                    self.phase = .ready   // already staged; a newer release would replace it below
                    return
                }
                self.release = found
                // A version that already failed to apply isn't retried on its own; the person can still ask for it.
                if userInitiated || (self.autoDownload && found.version != self.notApplied) {
                    try await self.download(found)
                } else {
                    self.phase = .idle
                }
            } catch is CancellationError {
                self.phase = .idle
            } catch {
                NSLog("%@", "[Melon] update: \(error.localizedDescription)")
                self.phase = .failed(error.localizedDescription)
            }
        }
    }

    /// Quit and install now, then reopen Melon.
    func restartToUpdate() {
        guard phase == .ready else { return }
        relaunchAfterInstall = true
        NSApp.terminate(nil)
    }

    /// Called from applicationWillTerminate: a staged update is swapped in by a helper once this process has exited.
    func installOnQuit() {
        guard phase == .ready, let staged, let release else { return }
        let app = Bundle.main.bundleURL
        writeInstallRecord(to: release.version)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", Self.installScript, "melon-update", String(getpid()), app.path, staged.path, relaunchAfterInstall ? "1" : "0", Self.ownRequirement() ?? ""]
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { NSLog("%@", "[Melon] update: could not start the installer: \(error)") }
    }

    /// Waits for Melon to quit, then swaps the staged app in: `pid app new relaunch requirement`. The staged app has sat
    /// beside the running one since it was checked (for days, possibly), so its signature is checked once more first; an
    /// app that no longer passes is dropped and the running version stays.
    nonisolated static let installScript = """
    pid="$1"; app="$2"; new="$3"; relaunch="$4"; req="$5"
    i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done
    kill -0 "$pid" 2>/dev/null && exit 1
    if [ -n "$req" ]; then /usr/bin/codesign --verify --deep --strict "-R=$req" "$new"; else /usr/bin/codesign --verify --deep --strict "$new"; fi
    checked=$?
    # Checking takes a while: if Melon was opened again meanwhile, it is left alone.
    /bin/ps -axo comm= | /usr/bin/grep -qxF "$app/Contents/MacOS/Melon" && exit 1
    if [ $checked != 0 ]; then
      rm -rf "$(dirname "$new")"
      [ "$relaunch" = 1 ] && /usr/bin/open -n "$app"
      exit 1
    fi
    old="$app.old-$$"
    mv "$app" "$old" || exit 1
    if mv "$new" "$app"; then rm -rf "$old"; else mv "$old" "$app"; fi
    rm -rf "$(dirname "$new")"
    [ "$relaunch" = 1 ] && /usr/bin/open -n "$app"
    exit 0
    """

    // MARK: network

    private func fetchLatest() async throws -> Release? {
        guard let base = Self.feedURL else { return nil }
        var c = URLComponents(url: base.appendingPathComponent("v1/updates/melon"), resolvingAgainstBaseURL: false)!
        c.queryItems = [
            URLQueryItem(name: "version", value: currentVersion),
            URLQueryItem(name: "os", value: "darwin"),
            URLQueryItem(name: "arch", value: Self.arch),
            URLQueryItem(name: "channel", value: CloudConfig.updateChannel),
        ]
        var req = URLRequest(url: c.url!, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.setValue("Melon/\(currentVersion) (macOS)", forHTTPHeaderField: "User-Agent")
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw UpdateError(L10n.t("Melon Cloud gave no answer.")) }
        guard http.statusCode == 200 else { throw UpdateError(L10n.t("The update check failed (HTTP {statusCode}).", ["statusCode": http.statusCode])) }
        struct Body: Decodable { var update: Release? }
        guard let r = try JSONDecoder().decode(Body.self, from: data).update else { return nil }
        guard let v = MelonVersion(r.version), let cur = MelonVersion(currentVersion), v > cur else { return nil }
        return r
    }

    private func download(_ r: Release) async throws {
        guard let url = URL(string: r.url),
              url.scheme == "https" || (url.scheme == "http" && ["127.0.0.1", "localhost"].contains(url.host ?? ""))
        else { throw UpdateError(L10n.t("The update link isn't secure.")) }
        guard let key = Self.releaseKey,
              let sig = Data(base64URL: r.sig),
              key.isValidSignature(sig, for: Data("melon|\(r.version)|darwin|\(Self.arch)|\(r.sha256.lowercased())".utf8))
        else { throw UpdateError(L10n.t("Melon {version} isn't signed with Melon's release key, so it wasn't downloaded.", ["version": r.version])) }

        // Unpack beside the running app: the final swap is then a rename on one volume, and a folder Melon can't write
        // to is found before anything is downloaded.
        let parent = Bundle.main.bundleURL.deletingLastPathComponent()
        guard FileManager.default.isWritableFile(atPath: parent.path),
              FileManager.default.isWritableFile(atPath: Bundle.main.bundlePath) else {
            throw UpdateError(L10n.t("Melon can't replace itself in {path}. Move it to a folder you own, like Applications in your home folder.", ["path": parent.path]))
        }

        staged = nil
        phase = .downloading(0)
        // URLSession reports progress for every few kilobytes; republishing each one redraws Settings and the sidebar
        // thousands of times. Whole percents are enough.
        let lastPercent = Atomic(-1)
        let zip = try await Downloader.fetch(url, expectedSize: r.size) { [weak self] f in
            let pct = Int(f * 100)
            guard lastPercent.exchange(pct) != pct else { return }
            Task { @MainActor in if case .downloading = self?.phase { self?.phase = .downloading(f) } }
        }
        defer { try? FileManager.default.removeItem(at: zip) }
        phase = .verifying

        // `.noindex`: Spotlight skips it, instead of indexing a second copy of a 650 MB app beside the running one.
        let stage = parent.appendingPathComponent(".Melon-update-\(r.version).noindex")
        let selfReq = Self.ownRequirement()
        let bundleID = Bundle.main.bundleIdentifier
        // Background priority (CPU and disk): checking and unpacking a few hundred MB must never slow the Mac down.
        let app = try await Task.detached(priority: .background) { () throws -> URL in
            guard try Self.sha256(of: zip) == r.sha256.lowercased() else {
                throw UpdateError(L10n.t("The download of Melon {version} was damaged. It will be fetched again.", ["version": r.version]))
            }
            try? FileManager.default.removeItem(at: stage)
            try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: true)
            let ditto = Process()
            ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
            ditto.arguments = ["-x", "-k", zip.path, stage.path]
            ditto.qualityOfService = .background
            try ditto.run(); ditto.waitUntilExit()
            guard ditto.terminationStatus == 0 else { throw UpdateError(L10n.t("Melon {version} couldn't be unpacked.", ["version": r.version])) }
            guard let app = try FileManager.default.contentsOfDirectory(at: stage, includingPropertiesForKeys: nil)
                .first(where: { $0.pathExtension == "app" }),
                  let info = NSDictionary(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
                  info["CFBundleIdentifier"] as? String == bundleID,
                  info["CFBundleShortVersionString"] as? String == r.version
            else { throw UpdateError(L10n.t("The download isn't Melon {version}.", ["version": r.version])) }
            try Self.checkSignature(app, requirement: selfReq)
            if let x = try? Process.run(URL(fileURLWithPath: "/usr/bin/xattr"), arguments: ["-dr", "com.apple.quarantine", app.path]) {
                x.waitUntilExit()
            }
            return app
        }.value
        staged = app
        phase = .ready
        NSLog("%@", "[Melon] update: Melon \(r.version) is ready; it installs when Melon restarts")
        // Test hook: quit as soon as an update is staged, installing it without reopening (the test relaunches it).
        if CommandLine.arguments.contains("--melon-test-update-quit") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { NSApp.terminate(nil) }
        }
    }

    // MARK: verification

    nonisolated static func sha256(of url: URL) throws -> String {
        let h = try FileHandle(forReadingFrom: url)
        defer { try? h.close() }
        var hasher = SHA256()
        while let chunk = try autoreleasepool(invoking: { try h.read(upToCount: 4 << 20) }), !chunk.isEmpty {
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// This app's designated requirement, unless it is pinned to one exact build (ad-hoc signing), which no update meets.
    nonisolated static func ownRequirement() -> String? {
        var me: SecCode?
        var stat: SecStaticCode?
        var req: SecRequirement?
        var text: CFString?
        guard SecCodeCopySelf([], &me) == errSecSuccess, let me,
              SecCodeCopyStaticCode(me, [], &stat) == errSecSuccess, let stat,
              SecCodeCopyDesignatedRequirement(stat, [], &req) == errSecSuccess, let req,
              SecRequirementCopyString(req, [], &text) == errSecSuccess, let s = text as String?
        else { return nil }
        return s.contains("cdhash") ? nil : s
    }

    nonisolated static func checkSignature(_ app: URL, requirement: String?) throws {
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code else {
            throw UpdateError(L10n.t("The update has no code signature."))
        }
        var req: SecRequirement?
        if let requirement, SecRequirementCreateWithString(requirement as CFString, [], &req) != errSecSuccess {
            throw UpdateError(L10n.t("This Melon's code requirement couldn't be read, so the update wasn't checked."))
        }
        let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate)
        let status = SecStaticCodeCheckValidity(code, flags, req)
        guard status == errSecSuccess else {
            throw UpdateError(L10n.t("The update's code signature doesn't match this Melon ({status}).", ["status": status]))
        }
    }

    // MARK: install record (did the last update take?)

    private static var recordURL: URL { AppPaths.support.appendingPathComponent("update-install.json") }

    private func writeInstallRecord(to version: String) {
        let rec = ["from": currentVersion, "to": version]
        try? SafeJSON.data(rec)?.write(to: Self.recordURL, options: .atomic)
    }

    private func readInstallRecord() {
        defer { try? FileManager.default.removeItem(at: Self.recordURL) }
        guard let data = try? Data(contentsOf: Self.recordURL),
              let rec = try? JSONSerialization.jsonObject(with: data) as? [String: String],
              let to = rec["to"] else { return }
        if to != currentVersion {
            notApplied = to
            NSLog("%@", "[Melon] update: Melon \(to) was downloaded but didn't install; still on \(currentVersion)")
        }
    }
}

struct UpdateError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// A download with progress, written to a temporary file the caller owns.
private final class Downloader: NSObject, URLSessionDownloadDelegate {
    private let expectedSize: Int64
    private let progress: (Double) -> Void
    private var continuation: CheckedContinuation<URL, Error>?

    private init(expectedSize: Int64, progress: @escaping (Double) -> Void) {
        self.expectedSize = expectedSize
        self.progress = progress
    }

    static func fetch(_ url: URL, expectedSize: Int64, progress: @escaping (Double) -> Void) async throws -> URL {
        let d = Downloader(expectedSize: expectedSize, progress: progress)
        let session = URLSession(configuration: .ephemeral, delegate: d, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { c in
                d.continuation = c
                session.downloadTask(with: url).resume()
            }
        } onCancel: { session.invalidateAndCancel() }
    }

    func urlSession(_ s: URLSession, downloadTask: URLSessionDownloadTask, didWriteData _: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        let total = expectedSize > 0 ? expectedSize : totalBytesExpectedToWrite
        if total > 0 { progress(min(1, Double(totalBytesWritten) / Double(total))) }
    }

    func urlSession(_ s: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { return finish(.failure(UpdateError(L10n.t("The update download failed (HTTP {status}).", ["status": status])))) }
        let size = (try? location.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init) ?? -1
        guard expectedSize <= 0 || size == expectedSize else {
            return finish(.failure(UpdateError(L10n.t("The update download was incomplete."))))
        }
        let keep = FileManager.default.temporaryDirectory.appendingPathComponent("melon-update-\(UUID().uuidString).zip")
        do {
            try FileManager.default.moveItem(at: location, to: keep)
            finish(.success(keep))
        } catch { finish(.failure(error)) }
    }

    func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error { finish(.failure(error)) }
    }

    private func finish(_ r: Result<URL, Error>) {
        guard let c = continuation else { return }
        continuation = nil
        c.resume(with: r)
    }
}

extension Data {
    /// Base64url (or plain base64), with or without padding.
    init?(base64URL s: String) {
        var t = s.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while t.count % 4 != 0 { t += "=" }
        self.init(base64Encoded: t)
    }
}

/// A value shared between threads (the downloader's delegate queue and the caller).
private final class Atomic<T: Equatable>: @unchecked Sendable {
    private var value: T
    private let lock = NSLock()
    init(_ v: T) { value = v }
    /// Store `v`, returning what was there.
    func exchange(_ v: T) -> T { lock.lock(); defer { lock.unlock() }; let old = value; value = v; return old }
}
