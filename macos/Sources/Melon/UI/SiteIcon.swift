import AppKit
import SwiftUI

/// Which of a site's icons a command-bar row shows. Every row of the same host shows the same, best icon: the one
/// FaviconStore keeps for the site (its touch icon or favicon, fetched at 64–120 px), the live favicon of an open tab
/// on that host, or the icon the row brought along (history keeps the icon a page had when it was visited — often a
/// 16 px bitmap from long ago, which is what made "ChatGPT — chatgpt.com" grey and blurry next to its tabs).
enum SiteIconChoice {
    enum Source: Int, Comparable {
        // Higher wins a tie: the stored icon is also what the sidebar shows; a live tab's beats an old recording.
        case own = 0, liveTab = 1, stored = 2
        static func < (a: Source, b: Source) -> Bool { a.rawValue < b.rawValue }
    }
    struct Option: Equatable {
        var source: Source
        /// The bitmap's side in pixels (0 = unknown).
        var pixels: Int
    }

    /// A row icon is drawn at 18 points, 36 pixels on Retina: past 64 pixels a bigger bitmap looks no better.
    static let enough = 64

    /// The sharpest option (sizes over `enough` count as equal), ties to the stored icon, then a live tab's.
    static func best(_ options: [Option]) -> Option? {
        options.filter { $0.pixels > 0 }.max { a, b in
            let pa = min(a.pixels, enough), pb = min(b.pixels, enough)
            return pa != pb ? pa < pb : a.source < b.source
        }
    }

    /// The largest bitmap side in an image.
    static func pixels(_ img: NSImage) -> Int {
        let side = img.representations.map { min($0.pixelsWide, $0.pixelsHigh) }.filter { $0 > 0 }.max()
        return side ?? Int(min(img.size.width, img.size.height))
    }

    /// The host a row's icon is shared by: without "www.", lowercased (empty for non-web addresses).
    static func host(_ url: String?) -> String {
        guard let url, let u = URL(string: url), ["http", "https"].contains(u.scheme?.lowercased() ?? "") else { return "" }
        return OmniRanking.host(url)
    }
}

/// A site's icon for a command-bar row or the tab-to-search chip (see SiteIconChoice for the pick).
struct SiteIcon: View {
    /// The page (or site) the icon is for.
    let url: String?
    /// The icon the row brought along (a tab's live favicon, a history entry's recorded one, an engine's favicon URL).
    let own: String?
    /// The live favicons of the open tabs, by host.
    let liveIcons: [String: [String]]
    /// Ask FaviconStore for the site's icon (and fetch it when missing). Off for typed addresses, so typing a host
    /// doesn't fetch from it.
    var useStore = true
    var onDark = false
    var fallback: AnyView

    @ObservedObject private var store = FaviconStore.shared
    @ObservedObject private var pageIcons = PageIconImages.shared

    var body: some View {
        if let (img, tone) = pick() {
            let i = Image(nsImage: img).resizable().interpolation(.high).scaledToFit()
            switch tone {
            case .white where !onDark: i.colorMultiply(Color(white: 0.12))
            case .black where onDark: i.colorInvert()
            default: i
            }
        } else {
            fallback
        }
    }

    private func pick() -> (NSImage, FaviconStore.Tone)? {
        var found: [(SiteIconChoice.Option, NSImage, FaviconStore.Tone?)] = []
        let host = SiteIconChoice.host(url)
        if useStore, !host.isEmpty, let u = url, let n = store.native(pageURL: u) {
            found.append((.init(source: .stored, pixels: SiteIconChoice.pixels(n.image)), n.image, n.tone))
        }
        for s in liveIcons[host] ?? [] where s != own {
            if let img = pageIcons.image(s) { found.append((.init(source: .liveTab, pixels: SiteIconChoice.pixels(img)), img, nil)) }
        }
        if let own, let img = pageIcons.image(own) {
            found.append((.init(source: .own, pixels: SiteIconChoice.pixels(img)), img, nil))
        }
        guard let best = SiteIconChoice.best(found.map(\.0)), let hit = found.first(where: { $0.0 == best }) else { return nil }
        return (hit.1, hit.2 ?? Self.tone(hit.1))
    }

    /// FaviconStore.tone, remembered per image (rows re-render on every keystroke).
    @MainActor private static var tones: [ObjectIdentifier: FaviconStore.Tone] = [:]
    @MainActor private static func tone(_ img: NSImage) -> FaviconStore.Tone {
        let k = ObjectIdentifier(img)
        if let t = tones[k] { return t }
        if tones.count > 500 { tones.removeAll() }
        let t = FaviconStore.tone(img)
        tones[k] = t
        return t
    }
}
