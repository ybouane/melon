import SwiftUI
import MelonKit
import WebKit

/// The page's options (the ••• button), in Arc's layout: the address with back, forward, copy and reload; the big
/// actions as tiles; then the page's display (zoom, desktop site), its site's settings, and the browser's places.
struct PageOptionsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false

    var body: some View {
        NavigationStack {
            if let page = model.currentPage {
                content(page)
            } else {
                ContentUnavailableView(L("No page"), systemImage: "globe")
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private func content(_ page: WebPage) -> some View {
        let url = page.url
        let isWeb = url != nil && page.blockedHostLocalURL == nil
        ScrollView {
            VStack(spacing: 14) {
                addressRow(page)
                if isWeb, let url { tiles(page, url) }
                if isWeb { displayGroup(page) }
                if isWeb {
                    NavigationLink { SiteSettingsView(page: page) } label: {
                        row("gearshape", L("Site Settings"), trailing: AnyView(Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)))
                    }
                    .buttonStyle(.plain)
                    .background(.quaternary.opacity(0.55), in: .rect(cornerRadius: 16, style: .continuous))
                }
                group {
                    action("plus", L("New Tab")) { model.newTabPanel() }
                    if !page.ref.isPrivate { action("eye.slash", L("New Private Tab")) { model.enterPrivate() } }
                    action("arrow.down.circle", L("Downloads")) { model.downloads.markSeen(); model.sheet = .downloads }
                    action("clock", L("History")) { model.sheet = .history }
                }
                Button(role: .destructive) { dismiss(); model.close(page.ref) } label: {
                    Label(L("Close Tab"), systemImage: "xmark").frame(maxWidth: .infinity).padding(.vertical, 14)
                }
                .buttonStyle(.plain).foregroundStyle(.red)
                .background(.quaternary.opacity(0.55), in: .rect(cornerRadius: 16, style: .continuous))
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 24)
        }
        .toolbar(.hidden, for: .navigationBar)
    }

    // MARK: Parts

    private func addressRow(_ page: WebPage) -> some View {
        HStack(spacing: 4) {
            circleButton("chevron.backward", L("Back"), disabled: !page.canGoBack) { page.goBack() }
            circleButton("chevron.forward", L("Forward"), disabled: !page.canGoForward) { page.goForward() }
            Text(page.displayHost.isEmpty ? L("New Tab") : page.displayHost)
                .font(.callout.weight(.medium)).lineLimit(1).truncationMode(.middle)
                .frame(maxWidth: .infinity)
            if let url = page.url {
                circleButton(copied ? "checkmark" : "link", L("Copy Link")) {
                    UIPasteboard.general.url = url
                    Haptics.success()
                    withAnimation { copied = true }
                }
            }
            if page.isLoading {
                circleButton("xmark", L("Stop")) { page.stop() }
            } else {
                circleButton("arrow.clockwise", L("Reload")) { page.reload(); dismiss() }
            }
        }
        .padding(.horizontal, 6).frame(height: 52)
        .background(.quaternary.opacity(0.55), in: .capsule)
    }

    private func tiles(_ page: WebPage, _ url: URL) -> some View {
        HStack(spacing: 10) {
            tile("doc.text.magnifyingglass", L("Find on Page")) {
                dismiss()
                // The find bar comes up once the sheet is gone (it attaches to the page, under the sheet otherwise).
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { page.webView.findInteraction?.presentFindNavigator(showingReplace: false) }
            }
            tile("doc.plaintext", L("Reader")) { model.sheet = .reader }
            if !page.ref.isPrivate {
                let fav = model.phone.isFavorite(url.absoluteString)
                tile(fav ? "star.fill" : "star", fav ? L("Favorite") : L("Favorite")) {
                    model.phone.toggleFavorite(url: url.absoluteString, title: page.title)
                    Haptics.success()
                }
            }
            ShareLink(item: url, subject: Text(page.title)) {
                tileLabel("square.and.arrow.up", L("Share"))
            }
            .buttonStyle(.plain)
        }
    }

    private func displayGroup(_ page: WebPage) -> some View {
        group {
            HStack(spacing: 12) {
                Image(systemName: "textformat.size").frame(width: 26)
                Text(L("Page Zoom"))
                Spacer()
                HStack(spacing: 0) {
                    Button { page.zoomOut() } label: { Image(systemName: "minus").frame(width: 48, height: 40).contentShape(Rectangle()) }
                        .disabled(page.zoom <= SiteSettings.zoomSteps.first! + 0.001)
                        .accessibilityLabel(L("Zoom out"))
                    Button { page.setZoom(1) } label: {
                        Text("\(Int((page.zoom * 100).rounded()))%").font(.callout.monospacedDigit()).frame(minWidth: 54, minHeight: 40).contentShape(Rectangle())
                    }
                    .accessibilityLabel(L("Reset zoom"))
                    Button { page.zoomIn() } label: { Image(systemName: "plus").frame(width: 48, height: 40).contentShape(Rectangle()) }
                        .disabled(page.zoom >= SiteSettings.zoomSteps.last! - 0.001)
                        .accessibilityLabel(L("Zoom in"))
                }
                .buttonStyle(.plain)
                .background(.quaternary.opacity(0.8), in: .rect(cornerRadius: 10, style: .continuous))
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .accessibilityElement(children: .contain)
            .accessibilityValue("\(Int((page.zoom * 100).rounded())) percent")
            action(page.desktopSite ? "iphone" : "desktopcomputer", page.desktopSite ? L("Request Mobile Site") : L("Request Desktop Site")) {
                page.setDesktopSite(!page.desktopSite)
                dismiss()
            }
        }
    }

    // MARK: Building blocks

    private func circleButton(_ symbol: String, _ label: String, disabled: Bool = false, _ act: @escaping () -> Void) -> some View {
        Button(action: act) {
            Image(systemName: symbol).font(.body.weight(.semibold)).frame(width: 42, height: 42).contentShape(.circle)
        }
        .buttonStyle(.plain).disabled(disabled).opacity(disabled ? 0.35 : 1)
        .accessibilityLabel(label)
    }

    private func tile(_ symbol: String, _ label: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { tileLabel(symbol, label) }.buttonStyle(.plain)
    }

    private func tileLabel(_ symbol: String, _ label: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: symbol).font(.title2).frame(height: 30)
            Text(label).font(.caption).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity).padding(.vertical, 14)
        .background(.quaternary.opacity(0.55), in: .rect(cornerRadius: 16, style: .continuous))
        .contentShape(.rect)
    }

    private func group<C: View>(@ViewBuilder _ c: () -> C) -> some View {
        VStack(spacing: 0) { c() }
            .background(.quaternary.opacity(0.55), in: .rect(cornerRadius: 16, style: .continuous))
    }

    private func action(_ symbol: String, _ title: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { row(symbol, title) }.buttonStyle(.plain)
    }

    private func row(_ symbol: String, _ title: String, trailing: AnyView? = nil) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).frame(width: 26)
            Text(title)
            Spacer()
            if let trailing { trailing }
        }
        .padding(.horizontal, 14).frame(minHeight: 50).contentShape(.rect)
    }
}

/// One website's settings: its zoom, whether it opens as the desktop site, and its data on this phone.
struct SiteSettingsView: View {
    let page: WebPage
    @State private var clearing = false
    @State private var cleared = false

    var body: some View {
        let host = SiteSettings.key(page.url) ?? page.displayHost
        Form {
            Section {
                LabeledContent(L("Page Zoom")) {
                    Stepper("\(Int((page.zoom * 100).rounded()))%", onIncrement: { page.zoomIn() }, onDecrement: { page.zoomOut() })
                        .fixedSize()
                }
                Toggle(L("Request Desktop Site"), isOn: Binding(get: { page.desktopSite }, set: { page.setDesktopSite($0) }))
            } footer: {
                Text(L("Melon remembers these for every page of {host}.", ["host": host]))
            }
            Section {
                ForEach(SitePermission.allCases, id: \.self) { p in
                    Picker(selection: Binding(
                        get: { SiteSettings.shared.permission(p, for: page.url).map { $0 ? 1 : 0 } ?? -1 },
                        set: { SiteSettings.shared.setPermission(p, $0 < 0 ? nil : $0 == 1, for: page.url) }
                    )) {
                        Text(L("Ask")).tag(-1); Text(L("Allow")).tag(1); Text(L("Don't Allow")).tag(0)
                    } label: { Label(p.title, systemImage: p.symbol) }
                }
            } header: {
                Text(L("Permissions"))
            } footer: {
                Text(L("What {host} may use: Melon asks once and remembers. Allowing location, notifications or the clipboard still goes through iOS's own switches and Paste prompt.", ["host": host]))
            }
            Section {
                Button(L("Reset to Default")) {
                    SiteSettings.shared.reset(page.url)
                    page.setZoom(1)
                    if page.desktopSite { page.setDesktopSite(false) }
                }
                .disabled(SiteSettings.shared.setting(for: page.url).isEmpty)
                Button(cleared ? L("Website Data Cleared") : L("Clear Website Data"), role: .destructive) { Task { await clearData(host) } }
                    .disabled(clearing || cleared)
            } footer: {
                Text(L("Clearing signs you out of {host} on this phone and removes what it stored (cookies, caches, local data).", ["host": host]))
            }
        }
        .navigationTitle(host)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func clearData(_ host: String) async {
        clearing = true
        defer { clearing = false }
        let store = page.webView.configuration.websiteDataStore
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        let records = await store.dataRecords(ofTypes: types)
        let mine = records.filter { $0.displayName == host || $0.displayName.hasSuffix("." + host) || host.hasSuffix("." + $0.displayName) }
        await store.removeData(ofTypes: types, for: mine)
        cleared = true
        page.reload()
    }
}
