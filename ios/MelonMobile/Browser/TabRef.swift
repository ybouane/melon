import Foundation

/// Which tab a page belongs to: a This Phone tab, a synced Space's web tab, or a private one.
enum TabRef: Hashable, Codable {
    case phone(String)
    case synced(String)
    case privateTab(String)

    var id: String {
        switch self { case .phone(let id), .synced(let id), .privateTab(let id): id }
    }
    var isPrivate: Bool { if case .privateTab = self { true } else { false } }
    var isSynced: Bool { if case .synced = self { true } else { false } }
}

/// What a page tells the app (history, tab records, new windows, downloads).
@MainActor
protocol WebPageHost: AnyObject {
    func pageDidCommit(_ page: WebPage)
    func pageDidFinish(_ page: WebPage)
    func page(_ page: WebPage, openInNewTab url: URL)
    func page(_ page: WebPage, didStart download: WebDownload)
}
