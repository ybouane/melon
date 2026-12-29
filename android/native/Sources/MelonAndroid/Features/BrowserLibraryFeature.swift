import Foundation
import MelonKit

/// History, favorites, the archive, downloads, the reader and a site's settings.
enum BrowserLibraryFeature {
    private struct Entry: Encodable {
        var id: String
        var title: String
        var url: String
        var display: String
        /// Milliseconds, for "Archived 2 wk. ago".
        var at: Double = 0

        init(id: String, title: String, url: String, at: Date? = nil) {
            self.id = id
            self.title = title.isEmpty ? url : title
            self.url = url
            display = URLInput.display(URL(string: url))
            self.at = (at?.timeIntervalSince1970 ?? 0) * 1000
        }
    }

    private struct Day: Encodable { var day: String; var entries: [Entry] }
    private struct History: Encodable { var days: [Day]; var hasHistory: Bool; var ranges: [Range] }
    private struct Range: Encodable { var id: String; var title: String }
    private struct Folder: Encodable { var name: String; var entries: [Entry] }
    private struct Favorites: Encodable { var folders: [Folder] }
    private struct Archive: Encodable { var entries: [Entry]; var note: String; var emptyText: String }

    private struct Download: Encodable {
        var id: String
        var filename: String
        /// "running", "finished", "failed" or "cancelled".
        var state: String
        var fraction: Double
        var indeterminate: Bool
        var text: String
        var path: String?

        init(_ item: DownloadManager.Item, toast: Bool) {
            id = item.id
            filename = item.filename
            state = item.state.rawValue
            fraction = item.fraction
            indeterminate = item.state == .running && item.expected <= 0
            path = item.localPath
            text = toast ? item.toastText : Self.row(item)
        }

        /// The second line of a download's row.
        private static func row(_ item: DownloadManager.Item) -> String {
            switch item.state {
            case .running: item.progressText
            case .finished: DownloadManager.size(item.received)
            case .failed: item.error ?? L("Failed")
            case .cancelled: L("Cancelled")
            }
        }
    }

    private struct Downloads: Encodable { var items: [Download]; var canClear: Bool }
    private struct Ask: Encodable { var id: String; var title: String; var message: String }
    private struct Toast: Encodable { var request: Ask?; var toast: Download? }

    private struct Block: Encodable { var type: String; var text: String; var level: Int?; var alt: String? }
    private struct Article: Encodable { var title: String; var byline: String?; var site: String?; var blocks: [Block] }
    private struct Reader: Encodable { var article: Article? }

    private struct Permission: Encodable {
        var id: String
        var title: String
        var symbol: String
        /// -1 ask, 1 allow, 0 don't allow.
        var value: Int
    }

    private struct Site: Encodable {
        var host: String
        var zoomText: String
        var zoom: Double
        var canZoomIn: Bool
        var canZoomOut: Bool
        var desktop: Bool
        var permissions: [Permission]
        var isDefault: Bool
    }

    private struct Query: Decodable { var query: String? }
    private struct Link: Decodable { var url: String }
    private struct Identified: Decodable { var id: String }
    private struct Rename: Decodable { var id: String; var title: String }
    private struct Restore: Decodable { var id: String; var open: Bool }
    private struct Answer: Decodable { var id: String; var download: Bool }
    private struct Progress: Decodable { var id: String; var received: Int64; var expected: Int64 }
    private struct Done: Decodable { var id: String; var error: String?; var cancelled: Bool }
    private struct Key: Decodable { var key: String }
    private struct Zoom: Decodable { var key: String; var direction: Int }
    private struct Desktop: Decodable { var key: String; var on: Bool }
    private struct Setting: Decodable { var key: String; var id: String; var value: Int }

    private static var model: AppModel { AppHost.model! }

    private static func page(_ key: String) -> WebPage? { WebPage.ref(forKey: key).flatMap(model.livePage) }

    static func register() {
        registerLists()
        registerDownloads()
        registerPageOptions()
    }

    private static func registerLists() {
        Bridge.topic("library.history") { (p: Query) in
            History(days: HistoryList.days(model.phone.history(in: model.historyProfile), query: p.query ?? "").map { day, entries in
                        Day(day: day, entries: entries.map { Entry(id: $0.id, title: $0.title, url: $0.url) })
                    },
                    hasHistory: !model.phone.history(in: model.historyProfile).isEmpty,
                    ranges: HistoryList.ClearRange.allCases.map { Range(id: $0.rawValue, title: $0.title) })
        }
        Bridge.action("library.open") { (p: Link) in if let url = URL(string: p.url) { model.openFromLibrary(url) } }
        Bridge.action("library.history.delete") { (p: Identified) in model.phone.removeHistory([p.id]) }
        Bridge.action("library.history.clear") { (p: Identified) in
            if let range = HistoryList.ClearRange(rawValue: p.id) { model.phone.clearHistory(since: range.since, profile: model.historyProfile) }
        }

        Bridge.topic("library.favorites") {
            Favorites(folders: FavoriteList.folders(model.phone.favorites).map { folder in
                Folder(name: folder.name, entries: folder.favorites.map { Entry(id: $0.id, title: $0.title, url: $0.url) })
            })
        }
        Bridge.action("library.favorites.delete") { (p: Identified) in model.phone.removeFavorites([p.id]) }
        Bridge.action("library.favorites.rename") { (p: Rename) in model.phone.renameFavorite(id: p.id, title: p.title) }
        // Kotlin's copy of the picked file (Swift can't read a content: address). Answers with what to tell the person.
        struct Picked: Decodable { var path: String }
        Bridge.query("library.favorites.import") { (p: Picked) -> String in
            await model.phone.importBookmarks(from: URL(fileURLWithPath: p.path))
        }

        Bridge.topic("library.archive") {
            Archive(entries: model.phone.archive.map { Entry(id: $0.id, title: $0.title, url: $0.url, at: $0.archivedAt) },
                    note: ThisDevice.isPad ? L("Tabs on this tablet you haven't opened for 7 days move here. Tap one to restore it.") : L("Tabs on this phone you haven't opened for 7 days move here. Tap one to restore it."),
                    emptyText: ThisDevice.isPad ? L("Tabs on this tablet you haven't opened for 7 days are archived here, so the tab list stays short.") : L("Tabs on this phone you haven't opened for 7 days are archived here, so the tab list stays short."))
        }
        Bridge.action("library.archive.restore") { (p: Restore) in
            guard let a = model.phone.archive.first(where: { $0.id == p.id }) else { return }
            if p.open { model.restoreAndOpen(a) } else { _ = model.phone.restore(a) }
        }
        Bridge.action("library.archive.delete") { (p: Identified) in model.phone.removeArchived([p.id]) }
        Bridge.action("library.archive.clear") { model.phone.clearArchive() }

        /// The icon kept for an address, as a file Kotlin reads; asks for one when there is none (not for private tabs).
        struct Icon: Encodable { var path: String?; var revision: Int }
        struct IconQuery: Decodable { var url: String; var network: Bool }
        Bridge.topic("web.favicon") { (p: IconQuery) in
            let store = FaviconStore.shared
            let url = URL(string: p.url)
            if p.network { Task { store.request(url) } }
            return Icon(path: store.savedFile(for: url)?.file.path, revision: store.revision)
        }
    }

    private static func registerDownloads() {
        Bridge.topic("downloads") {
            let items = model.downloads.items
            return Downloads(items: items.map { Download($0, toast: false) }, canClear: !items.allSatisfy { $0.state == .running })
        }
        Bridge.topic("downloads.toast") {
            let downloads = model.downloads
            return Toast(request: downloads.request.map { Ask(id: $0.id, title: $0.title, message: $0.message) },
                         toast: downloads.toastItem.map { Download($0, toast: true) })
        }
        Bridge.action("downloads.answer") { (p: Answer) in
            if let request = model.downloads.request, request.id == p.id { model.downloads.answer(request, download: p.download) }
        }
        Bridge.action("downloads.cancel") { (p: Identified) in
            if let item = model.downloads.items.first(where: { $0.id == p.id }) { model.downloads.cancel(item) }
        }
        Bridge.action("downloads.remove") { (p: Identified) in
            if let item = model.downloads.items.first(where: { $0.id == p.id }) { model.downloads.remove(item) }
        }
        Bridge.action("downloads.clear") { model.downloads.clearFinished() }
        Bridge.action("downloads.seen") { model.downloads.markSeen() }
        Bridge.action("downloads.dismissToast") { (p: Identified) in model.downloads.dismissToast(p.id) }
        Bridge.action("downloads.fromToast") { (p: Identified) in
            model.downloads.dismissToast(p.id)
            model.downloads.markSeen()
            model.sheet = .downloads
        }
        Bridge.action("download.progress") { (p: Progress) in
            guard let download = WebDownload.running[p.id] else { return }
            download.receivedBytes = p.received
            if p.expected > 0 { download.expected = p.expected }
        }
        Bridge.action("download.done") { (p: Done) in
            guard let download = WebDownload.running.removeValue(forKey: p.id) else { return }
            let state: DownloadManager.Item.State = p.cancelled ? .cancelled : p.error == nil ? .finished : .failed
            model.downloads.ended(download, state: state, error: p.error)
        }
    }

    private static func registerPageOptions() {
        Bridge.query("web.reader") { (p: Key) -> Reader in
            guard let page = page(p.key), let article = ReaderArticle(js: await page.evaluate(ReaderArticle.script)) else {
                return Reader(article: nil)
            }
            let blocks = article.blocks.map { block in
                switch block {
                case .heading(let s, let level): Block(type: "heading", text: s, level: level)
                case .paragraph(let s): Block(type: "paragraph", text: s)
                case .quote(let s): Block(type: "quote", text: s)
                case .listItem(let s): Block(type: "item", text: s)
                case .code(let s): Block(type: "code", text: s)
                case .image(let url, let alt): Block(type: "image", text: url.absoluteString, alt: alt)
                }
            }
            return Reader(article: Article(title: article.title, byline: article.byline, site: article.site, blocks: blocks))
        }

        Bridge.topic("web.site") { (p: Key) in
            let page = page(p.key)
            let settings = SiteSettings.shared
            let zoom = page?.zoom ?? 1
            return Site(
                host: SiteSettings.key(page?.url) ?? page?.displayHost ?? "",
                zoomText: "\(Int((zoom * 100).rounded()))%", zoom: zoom,
                canZoomIn: zoom < SiteSettings.zoomSteps.last! - 0.001, canZoomOut: zoom > SiteSettings.zoomSteps.first! + 0.001,
                desktop: page?.desktopSite ?? false,
                // System WebView gives motion sensors without asking, so there is nothing to choose for them.
                permissions: SitePermission.allCases.filter { $0 != .motion }.map { p in
                    Permission(id: p.rawValue, title: p.title, symbol: p.symbol,
                               value: settings.permission(p, for: page?.url).map { $0 ? 1 : 0 } ?? -1)
                },
                isDefault: settings.setting(for: page?.url).isEmpty)
        }
        Bridge.action("web.zoom") { (p: Zoom) in
            guard let page = page(p.key) else { return }
            if p.direction > 0 { page.zoomIn() } else if p.direction < 0 { page.zoomOut() } else { page.setZoom(1) }
        }
        Bridge.action("web.desktop") { (p: Desktop) in page(p.key)?.setDesktopSite(p.on) }
        Bridge.action("web.sitePermission") { (p: Setting) in
            guard let page = page(p.key), let permission = SitePermission(rawValue: p.id) else { return }
            SiteSettings.shared.setPermission(permission, p.value < 0 ? nil : p.value == 1, for: page.url)
        }
        Bridge.action("web.resetSite") { (p: Key) in
            guard let page = page(p.key) else { return }
            SiteSettings.shared.reset(page.url)
            page.setZoom(1)
            if page.desktopSite { page.setDesktopSite(false) }
        }
        struct Clear: Encodable { var profile: String; var host: String }
        struct Cleared: Decodable { var ok: Bool }
        Bridge.query("web.clearSiteData") { (p: Key) -> Bool in
            guard let page = page(p.key), let host = SiteSettings.key(page.url) else { return false }
            let answer: Cleared? = try? await Bridge.ask("web.clearData", Clear(profile: page.profile, host: host))
            page.reload()
            return answer?.ok ?? false
        }
    }
}
