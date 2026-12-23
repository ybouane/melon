import Foundation
import MelonKit
import Observation

typealias WebProfile = String
/// A tab's picture, as JPEG bytes.
typealias TabImage = Data

/// A file the web view was asked to download.
struct WebDownload: Codable {
    var url: String
    var filename: String
    var mimeType: String?
    var size: Int64?
    var userAgent: String?
}

extension WebProfile {
    /// Kept in memory only and dropped with the last private tab.
    static func nonPersistent() -> WebProfile { "private-\(UUID().uuidString)" }
}

extension AppModel {
    func makePage(for ref: TabRef) -> WebPage {
        let profile: String = switch ref {
        case .phone: "default"
        case .privateTab: privateStore
        case .synced(let id): "space-\(directory.tab(id: id)?.spaceId ?? "")"
        }
        return WebPage(ref: ref, profile: profile, blocksHostLocal: ref.isSynced)
    }
}

/// One live tab. The WebView itself is Kotlin's, keyed by `key`; this is what the models and the chrome know about it.
@Observable
final class WebPage {
    let ref: TabRef
    let profile: String
    let blocksHostLocal: Bool
    let key: String

    var url: URL?
    var title = ""
    var progress: Double = 0
    var isLoading = false
    var canGoBack = false
    var canGoForward = false
    var hasLoaded = false
    var lastError: String?
    var blockedHostLocalURL: URL?

    @ObservationIgnored weak var host: WebPageHost?

    static func key(for ref: TabRef) -> String {
        switch ref {
        case .phone(let id): "phone:\(id)"
        case .synced(let id): "synced:\(id)"
        case .privateTab(let id): "private:\(id)"
        }
    }

    init(ref: TabRef, profile: String, blocksHostLocal: Bool) {
        self.ref = ref
        self.profile = profile
        self.blocksHostLocal = blocksHostLocal
        key = Self.key(for: ref)
    }

    private struct Command: Encodable {
        var key: String
        var profile: String
        var url: String?
    }

    private func command(_ name: String, url: String? = nil) {
        Bridge.host("web.\(name)", Command(key: key, profile: profile, url: url))
    }

    func load(_ url: URL, httpFallback: URL? = nil) {
        self.url = url
        hasLoaded = true
        command("load", url: url.absoluteString)
    }

    func loadIfNeeded(_ url: URL?) {
        guard !hasLoaded, let url else { return }
        load(url)
    }

    func reload() { command("reload") }
    func stop() { command("stop") }
    func goBack() { command("back") }
    func goForward() { command("forward") }

    var hasNoHistory: Bool { !canGoBack && title.isEmpty }
    var displayHost: String {
        guard let h = url?.host() else { return url?.absoluteString ?? "" }
        return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
    }
    var shownTitle: String { title.isEmpty ? displayHost : title }
}
