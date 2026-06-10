import AppKit
import SwiftUI

/// Arc's top bar over the content frame: nav cluster (left), a centered URL pill, and an action
/// cluster (right). Bound to the ACTIVE tab. Hosted in an AppKit container whose empty gaps drag the
/// window (the window is otherwise non-draggable from its body).
@MainActor
final class BrowserTopBarHost: NSView {
    private let navHost: NSHostingView<TopNav>
    private let urlHost: NSHostingView<TopURL>
    private let clusterHost: NSHostingView<TopCluster>

    init(browser: BrowserModel,
         openCommandBar: @escaping () -> Void,
         toggleSidebar: @escaping () -> Void,
         toggleSplit: @escaping () -> Void) {
        navHost = NSHostingView(rootView: TopNav(browser: browser, toggleSidebar: toggleSidebar))
        urlHost = NSHostingView(rootView: TopURL(browser: browser, openCommandBar: openCommandBar))
        clusterHost = NSHostingView(rootView: TopCluster(browser: browser, toggleSplit: toggleSplit))
        super.init(frame: .zero)
        for h in [navHost, urlHost, clusterHost] as [NSView] { addSubview(h) }
    }
    required init?(coder: NSCoder) { fatalError() }

    /// Empty areas of the bar drag the window (Arc).
    override var mouseDownCanMoveWindow: Bool { true }

    override func layout() {
        super.layout()
        let h = bounds.height, w = bounds.width
        navHost.frame = NSRect(x: 6, y: 0, width: 120, height: h)
        let uw = min(460, max(160, w - 380))
        urlHost.frame = NSRect(x: ((w - uw) / 2).rounded(), y: 0, width: uw, height: h)
        clusterHost.frame = NSRect(x: w - 168, y: 0, width: 160, height: h)
    }
}

private struct TopNav: View {
    @ObservedObject var browser: BrowserModel
    var toggleSidebar: () -> Void
    private var t: TabInfo? { browser.activeTab }
    var body: some View {
        HStack(spacing: 1) {
            // (Sidebar show/hide toggle now lives IN the sidebar, not here.)
            btn("chevron.backward", t?.canGoBack ?? false) { browser.goBack() }
            btn("chevron.forward", t?.canGoForward ?? false) { browser.goForward() }
            btn(t?.isLoading == true ? "xmark" : "arrow.clockwise", t != nil) {
                if t?.isLoading == true { browser.stop() } else { browser.reload() }
            }
            Spacer(minLength: 0)
        }
    }
    private func btn(_ icon: String, _ on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 12, weight: .medium))
                .frame(width: 26, height: 28)
                .foregroundStyle(on ? Theme.text.opacity(0.8) : Theme.textFaint.opacity(0.4))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(!on)
    }
}

private struct TopURL: View {
    @ObservedObject var browser: BrowserModel
    var openCommandBar: () -> Void
    private var t: TabInfo? { browser.activeTab }
    private var hasURL: Bool { !(t?.url.isEmpty ?? true) }
    private var secure: Bool { t?.url.hasPrefix("https://") ?? false }
    private var text: String {
        guard let raw = t?.url, !raw.isEmpty else { return "Search or enter address" }
        if raw.hasPrefix("melon://") { return raw }
        return URL(string: raw)?.host ?? raw
    }
    var body: some View {
        Button(action: openCommandBar) {
            HStack(spacing: 6) {
                Image(systemName: secure ? "lock.fill" : "magnifyingglass")
                    .font(.system(size: 10)).foregroundStyle(Theme.textMuted)
                Text(text).font(.system(size: 13))
                    .foregroundStyle(hasURL ? Theme.text : Theme.textFaint)
                    .lineLimit(1).truncationMode(.middle)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 12).padding(.vertical, 5)
            .background(Theme.capsule, in: Capsule())
            .overlay(Capsule().stroke(Theme.separator, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .padding(.vertical, 7)
    }
}

private struct TopCluster: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var downloads = DownloadsManager.shared
    var toggleSplit: () -> Void
    @State private var showDownloads = false
    @State private var installedId: String?
    private var t: TabInfo? { browser.activeTab }
    var body: some View {
        HStack(spacing: 2) {
            Spacer(minLength: 0)
            // On a Chrome Web Store detail page, offer a Melon-native install — the store hides its own
            // "Add to Chrome" button for non-Chrome browsers, so we drive the engine's CRX install
            // directly from the extension id in the URL (PLAN.md §15). The in-page injection still hooks
            // the store's button when it IS shown; this is the reliable path when it isn't.
            if let extId = webStoreExtId {
                let done = installedId == extId
                // A clearly-labeled install pill — NOT a puzzle icon (the puzzle is the manage button),
                // so the two are never confused. Shows on Chrome Web Store detail pages.
                Button { install(extId) } label: {
                    HStack(spacing: 4) {
                        Image(systemName: done ? "checkmark" : "plus").font(.system(size: 10, weight: .bold))
                        Text(done ? "Added" : "Add").font(.system(size: 11, weight: .semibold))
                    }
                    .padding(.horizontal, 9).padding(.vertical, 5)
                    .foregroundStyle(done ? Theme.running : .white)
                    .background(done ? Theme.running.opacity(0.18) : Theme.accent(nil).opacity(0.9), in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain).help(done ? "Added to Melon" : "Add this extension to Melon")
            }
            if !downloads.items.isEmpty {
                Button { showDownloads.toggle() } label: {
                    Image(systemName: downloads.hasActive ? "arrow.down.circle.fill" : "arrow.down.circle")
                        .font(.system(size: 13)).frame(width: 28, height: 28)
                        .foregroundStyle(downloads.hasActive ? Theme.text : Theme.textMuted).contentShape(Rectangle())
                }.buttonStyle(.plain)
                .popover(isPresented: $showDownloads, arrowEdge: .bottom) { DownloadsPopover(model: downloads) }
            }
            if #available(macOS 15.4, *) {
                ExtensionsBar(browser: browser, refreshKey: (t?.url.hashValue ?? 0) ^ browser.tabs.count)
            }
            Button(action: toggleSplit) {
                Image(systemName: "rectangle.split.2x1").font(.system(size: 13))
                    .frame(width: 28, height: 28).foregroundStyle(Theme.text.opacity(0.7)).contentShape(Rectangle())
            }.buttonStyle(.plain).help("Split View")
        }
    }

    /// The 32-char [a-p] extension id if the active tab is a Chrome Web Store detail page, else nil.
    private var webStoreExtId: String? {
        guard let url = t?.url, url.contains("chromewebstore.google.com") else { return nil }
        for part in url.split(whereSeparator: { "/?#&".contains($0) }) {
            let s = String(part)
            if s.count == 32 && s.allSatisfy({ ("a"..."p").contains($0) }) { return s }
        }
        return nil
    }

    private func install(_ id: String) {
        // Canonical install path: refreshes the extension list + reloads tabs on the engine; falls back
        // to a direct engine CRX install on older systems where WKWebExtension isn't available.
        if #available(macOS 15.4, *) {
            WebExtensionsManager.shared.installFromWebStore(id)
        } else {
            EngineBridge.shared.engine?.installExtension(fromWebStoreId: id)
        }
        installedId = id
    }
}
