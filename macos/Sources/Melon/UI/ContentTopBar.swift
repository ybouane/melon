import SwiftUI

/// A single pane's toolbar (Arc split-view: every pane has its own address bar). Nav + a centered
/// URL capsule bound to THIS pane's tab; the focused pane also shows the downloads/extensions/split
/// cluster. Interacting with a pane focuses it.
struct PaneToolbar: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var downloads = DownloadsManager.shared
    let tabId: UUID
    var openCommandBar: () -> Void
    var toggleSplit: () -> Void

    @State private var showDownloads = false

    private var info: TabInfo? { browser.info(tabId) }
    private var focused: Bool { browser.activeTabId == tabId }

    var body: some View {
        ZStack {
            HStack(spacing: 2) {
                navButton("chevron.backward", info?.canGoBack ?? false) { browser.focusPane(tabId); browser.back(tabId) }
                navButton("chevron.forward", info?.canGoForward ?? false) { browser.focusPane(tabId); browser.forward(tabId) }
                navButton(reloadIcon, info != nil) {
                    browser.focusPane(tabId)
                    if info?.isLoading == true { browser.stop(tabId) } else { browser.reload(tabId) }
                }
                Spacer()
                if focused {
                    downloadsButton
                    if #available(macOS 15.4, *) { ExtensionsBar(browser: browser, refreshKey: extKey) }
                    navButton("rectangle.split.2x1", info != nil, action: toggleSplit)
                }
            }
            capsule.frame(maxWidth: 460)
        }
        .padding(.horizontal, 8)
        .frame(height: 42)
        .overlay(alignment: .bottom) {
            if let t = info, t.isLoading, t.progress > 0.01, t.progress < 1 {
                GeometryReader { g in
                    Rectangle().fill(Theme.accent(nil)).frame(width: g.size.width * CGFloat(t.progress), height: 2)
                }.frame(height: 2)
            }
        }
    }

    private var reloadIcon: String { info?.isLoading == true ? "xmark" : "arrow.clockwise" }
    private var extKey: Int { (info?.url.hashValue ?? 0) ^ browser.tabs.count }

    private var capsule: some View {
        Button { browser.focusPane(tabId); openCommandBar() } label: {
            HStack(spacing: 7) {
                Image(systemName: secure ? "lock.fill" : "magnifyingglass")
                    .font(.system(size: 10)).foregroundStyle(Theme.textMuted)
                Text(addressText)
                    .font(.system(size: 13))
                    .foregroundStyle(hasURL ? Theme.text : Theme.textFaint)
                    .lineLimit(1).truncationMode(.middle)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(Theme.capsule, in: Capsule())
            .overlay(Capsule().stroke(Theme.separator, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private var hasURL: Bool { !(info?.url.isEmpty ?? true) }
    private var secure: Bool { info?.url.hasPrefix("https://") ?? false }
    private var addressText: String {
        guard let raw = info?.url, !raw.isEmpty else { return "Search or enter address" }
        return URL(string: raw)?.host ?? raw
    }

    @ViewBuilder private var downloadsButton: some View {
        if !downloads.items.isEmpty {
            Button { showDownloads.toggle() } label: {
                Image(systemName: downloads.hasActive ? "arrow.down.circle.fill" : "arrow.down.circle")
                    .font(.system(size: 13, weight: .medium)).frame(width: 30, height: 30)
                    .foregroundStyle(downloads.hasActive ? Theme.text : Theme.textMuted).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .popover(isPresented: $showDownloads, arrowEdge: .bottom) { DownloadsPopover(model: downloads) }
        }
    }

    private func navButton(_ icon: String, _ enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .medium))
                .frame(width: 30, height: 30)
                .foregroundStyle(enabled ? Theme.text.opacity(0.78) : Theme.textFaint.opacity(0.4))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(!enabled)
    }
}
