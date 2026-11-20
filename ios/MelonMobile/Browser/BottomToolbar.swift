import SwiftUI
import MelonKit

/// The floating Liquid Glass bar: `[•••] [ address ] [▣ n]` (Spaces and tabs on the right, under the thumb). Shrinks to a small URL pill while the page scrolls down;
/// tap the pill to bring it back. Swipe the address horizontally to step through the Space's tabs.
struct BottomToolbar: View {
    var page: WebPage
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var glass
    @State private var dragX: CGFloat = 0
    @State private var showReaderUnavailable = false

    private var tint: Color? {
        let ref = page.ref
        if ref.isPrivate { return SpaceTheme.privateBrowsing.accent.opacity(0.65) }
        guard model.phone.settings.tintBrowserChrome, ref.isSynced else { return nil }
        return model.activeTheme.controlTint
    }

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            if page.chromeCollapsed {
                collapsedPill
            } else {
                HStack(spacing: 10) {
                    menuButton
                    addressPill
                    tabsButton
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.bottom, page.chromeCollapsed ? 0 : 6)
        // Like Safari's toolbar, the bar stops growing at the largest non-accessibility text size so the address stays readable.
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .animation(reduceMotion ? .easeInOut(duration: 0.15) : .spring(response: 0.38, dampingFraction: 0.82), value: page.chromeCollapsed)
    }

    // MARK: Parts

    private var tabCountLabel: String {
        let n = model.tabCount(spaceId: model.spaceId(of: page.ref))
        return "Spaces and tabs, \(n) \(n == 1 ? "tab" : "tabs")"
    }

    private var tabsButton: some View {
        Button {
            model.showDrawer()
        } label: {
            let n = model.tabCount(spaceId: model.spaceId(of: page.ref))
            Text(n > 99 ? "∞" : "\(n)")
                .font(.system(.footnote, design: .rounded).weight(.bold))
                .monospacedDigit()
                .frame(width: 22, height: 22)
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(.primary, lineWidth: 1.6))
                .frame(width: 50, height: 50)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .circle)
        .glassEffectID("tabs", in: glass)
        .accessibilityLabel(tabCountLabel)
        .keyboardShortcut("\\", modifiers: [.command, .shift])
    }

    private var addressPill: some View {
        Button {
            model.showSearch(newTab: false)
        } label: {
            HStack(spacing: 6) {
                if page.ref.isPrivate {
                    Image(systemName: "eye.slash").font(.caption.weight(.semibold))
                } else if page.url?.scheme == "https" {
                    Image(systemName: "lock.fill").font(.caption2).foregroundStyle(.secondary)
                }
                Text(page.blockedHostLocalURL != nil ? URLInput.display(page.url) : (page.displayHost.isEmpty ? "Search or enter address" : page.displayHost))
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
                    .foregroundStyle(page.displayHost.isEmpty ? .secondary : .primary)
            }
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 50)
            .contentShape(.capsule)
            .offset(x: dragX)
            .opacity(1 - min(0.6, abs(dragX) / 240))
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .capsule)
        .glassEffectID("address", in: glass)
        .simultaneousGesture(swipe)
        .accessibilityLabel("Address, \(page.displayHost.isEmpty ? "empty" : page.displayHost)")
        .accessibilityHint("Double-tap to search or enter an address. Swipe left or right to switch tabs.")
        .accessibilityAction(named: "Next tab") { model.switchTab(by: 1) }
        .accessibilityAction(named: "Previous tab") { model.switchTab(by: -1) }
    }

    private var swipe: some Gesture {
        DragGesture(minimumDistance: 18)
            .onChanged { v in
                guard abs(v.translation.width) > abs(v.translation.height) else { return }
                let canGo = model.neighbor(by: v.translation.width < 0 ? 1 : -1) != nil
                dragX = canGo ? v.translation.width : v.translation.width / 4
            }
            .onEnded { v in
                let dx = v.translation.width
                let switched = abs(dx) > 70 && model.switchTab(by: dx < 0 ? 1 : -1)
                if switched {
                    Haptics.select()
                    dragX = -dx / 2
                }
                withAnimation(.spring(response: 0.32, dampingFraction: 0.85)) { dragX = 0 }
            }
    }

    private var menuButton: some View {
        Menu {
            pageMenu
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .frame(width: 50, height: 50)
                .contentShape(.circle)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .circle)
        .glassEffectID("menu", in: glass)
        .accessibilityLabel("Page options")
    }

    private var collapsedPill: some View {
        Button {
            page.chromeCollapsed = false
        } label: {
            Text(page.displayHost.isEmpty ? "Melon" : page.displayHost)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
                .padding(.horizontal, 14)
                .frame(height: 30)
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(tint).interactive(), in: .capsule)
        .glassEffectID("address", in: glass)
        .accessibilityLabel("Show toolbar, \(page.displayHost)")
    }

    // MARK: ••• menu

    @ViewBuilder private var pageMenu: some View {
        ControlGroup {
            Button("Back", systemImage: "chevron.backward") { page.goBack() }.disabled(!page.canGoBack)
            Button("Forward", systemImage: "chevron.forward") { page.goForward() }.disabled(!page.canGoForward)
            if page.isLoading {
                Button("Stop", systemImage: "xmark") { page.stop() }
            } else {
                Button("Reload", systemImage: "arrow.clockwise") { page.reload() }
            }
        }
        if let url = page.url, page.blockedHostLocalURL == nil {
            Section {
                ShareLink(item: url, subject: Text(page.title)) { Label("Share", systemImage: "square.and.arrow.up") }
                Button("Reader", systemImage: "doc.plaintext") { model.sheet = .reader }
                Button("Find on Page", systemImage: "doc.text.magnifyingglass") {
                    page.webView.findInteraction?.presentFindNavigator(showingReplace: false)
                }
                if !page.ref.isPrivate {
                    let fav = model.phone.isFavorite(url.absoluteString)
                    Button(fav ? "Remove from Favorites" : "Add to Favorites", systemImage: fav ? "star.slash" : "star") {
                        model.phone.toggleFavorite(url: url.absoluteString, title: page.title)
                        Haptics.success()
                    }
                }
                Button("Copy Link", systemImage: "doc.on.doc") { UIPasteboard.general.url = url }
            }
        }
        Section {
            Button("New Tab", systemImage: "plus") { model.goHome() }
            if !page.ref.isPrivate {
                Button("New Private Tab", systemImage: "eye.slash") { model.enterPrivate() }
            }
            Button("Downloads", systemImage: "arrow.down.circle") { model.downloads.markSeen(); model.sheet = .downloads }
            Button("History", systemImage: "clock") { model.sheet = .history }
        }
        Section {
            Button("Close Tab", systemImage: "xmark", role: .destructive) { model.close(page.ref) }
        }
    }
}
