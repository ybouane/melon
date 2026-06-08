import SwiftUI

/// What the command bar should open as (PLAN.md §6B).
enum CommandBarMode { case newTab, editURL }

/// The sidebar — NATIVE SwiftUI (PLAN.md §4, §5), Arc-style. Top: window-control inset + nav
/// controls + the address/search pill. Middle: the vertical tab list (pinned grid + open rows),
/// scoped to the active Space. Bottom: the Space switcher (the project switcher, §1.1) + new tab.
struct SidebarView: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var model: AppModel

    var openCommandBar: (CommandBarMode) -> Void
    var onNewSpace: () -> Void

    private var accent: Color {
        Theme.accent(model.spaces.first(where: { $0.id == model.activeSpaceId })?.accent)
    }

    var body: some View {
        VStack(spacing: 0) {
            navBar
            Divider().overlay(Theme.separator)
            tabList
            Divider().overlay(Theme.separator)
            spaceBar
        }
        .background(
            LinearGradient(colors: [Theme.sidebarTop, Theme.sidebarBottom],
                           startPoint: .top, endPoint: .bottom)
        )
        .frame(minWidth: 220)
    }

    // MARK: - Top: nav + address pill

    private var navBar: some View {
        VStack(spacing: 8) {
            Color.clear.frame(height: 22) // inset for the traffic lights (fullSizeContentView)
            HStack(spacing: 6) {
                navButton("chevron.backward", enabled: browser.activeTab?.canGoBack ?? false) { browser.goBack() }
                navButton("chevron.forward", enabled: browser.activeTab?.canGoForward ?? false) { browser.goForward() }
                navButton(reloadIcon, enabled: browser.activeTab != nil) {
                    if browser.activeTab?.isLoading == true { browser.stop() } else { browser.reload() }
                }
                addressPill
            }
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 10)
    }

    private var reloadIcon: String { browser.activeTab?.isLoading == true ? "xmark" : "arrow.clockwise" }

    private var addressPill: some View {
        Button { openCommandBar(.editURL) } label: {
            HStack(spacing: 6) {
                Image(systemName: secure ? "lock.fill" : "magnifyingglass")
                    .font(.system(size: 9))
                    .foregroundStyle(secure ? Theme.textMuted : Theme.textFaint)
                Text(addressText)
                    .font(.system(size: 12))
                    .foregroundStyle(browser.activeTab?.url.isEmpty == false ? Theme.text : Theme.textFaint)
                    .lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 9).padding(.vertical, 6)
            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.radius))
            .overlay(RoundedRectangle(cornerRadius: Theme.radius).stroke(Theme.separator, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private var secure: Bool { browser.activeTab?.url.hasPrefix("https://") ?? false }

    private var addressText: String {
        guard let raw = browser.activeTab?.url, !raw.isEmpty else { return "Search or enter address" }
        if let host = URL(string: raw)?.host { return host }
        return raw
    }

    private func navButton(_ icon: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 12, weight: .medium))
                .frame(width: 26, height: 26)
                .foregroundStyle(enabled ? Theme.textMuted : Theme.textFaint.opacity(0.5))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }

    // MARK: - Middle: tab list

    private var pinned: [TabInfo] { browser.visibleTabs.filter { $0.pinned } }
    private var open: [TabInfo] { browser.visibleTabs.filter { !$0.pinned } }

    private var tabList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 2) {
                if !pinned.isEmpty {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 4), spacing: 6) {
                        ForEach(pinned) { tab in
                            PinnedTile(tab: tab, active: tab.id == browser.activeTabId, accent: accent) {
                                browser.select(tab.id)
                            }
                        }
                    }
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    Divider().overlay(Theme.separator).padding(.horizontal, 10)
                }

                newTabButton

                ForEach(open) { tab in
                    TabRow(tab: tab, active: tab.id == browser.activeTabId, accent: accent,
                           select: { browser.select(tab.id) },
                           close: { browser.closeTab(tab.id) },
                           pin: { browser.togglePin(tab.id) })
                }
                Spacer(minLength: 8)
            }
            .padding(.horizontal, 6)
            .padding(.top, 6)
        }
    }

    private var newTabButton: some View {
        Button { openCommandBar(.newTab) } label: {
            HStack(spacing: 8) {
                Image(systemName: "plus").font(.system(size: 11, weight: .semibold))
                Text("New Tab").font(.system(size: 12))
                Spacer()
            }
            .foregroundStyle(Theme.textMuted)
            .padding(.horizontal, 8).padding(.vertical, 7)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Bottom: spaces

    private var spaceBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.spaces) { space in
                    SpaceIcon(space: space,
                              active: space.id == model.activeSpaceId,
                              status: model.spaceStatus[space.id] ?? .idle,
                              accent: Theme.accent(space.accent)) {
                        model.activeSpaceId = space.id
                        browser.currentSpaceId = space.id
                    }
                }
                Button(action: onNewSpace) {
                    Image(systemName: "plus")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Theme.textMuted)
                        .frame(width: 30, height: 30)
                        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10).padding(.vertical, 10)
        }
    }
}

// MARK: - Rows / tiles

private struct TabRow: View {
    let tab: TabInfo
    let active: Bool
    let accent: Color
    var select: () -> Void
    var close: () -> Void
    var pin: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: select) {
            HStack(spacing: 8) {
                Favicon(tab: tab, size: 15)
                Text(tab.title.isEmpty ? "New Tab" : tab.title)
                    .font(.system(size: 12))
                    .foregroundStyle(active ? Theme.text : Theme.textMuted)
                    .lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 0)
                if hover {
                    Button(action: close) {
                        Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
                            .foregroundStyle(Theme.textMuted)
                            .frame(width: 18, height: 18)
                            .background(Theme.elevatedHover, in: RoundedRectangle(cornerRadius: 5))
                    }
                    .buttonStyle(.plain)
                } else if tab.isLoading {
                    ProgressView().controlSize(.small).scaleEffect(0.6).frame(width: 18, height: 18)
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 6)
            .background(rowBackground)
            .overlay(alignment: .leading) {
                if active {
                    RoundedRectangle(cornerRadius: 2).fill(accent)
                        .frame(width: 3).padding(.vertical, 6)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .contextMenu {
            Button(tab.pinned ? "Unpin" : "Pin", action: pin)
            Button("Close Tab", action: close)
        }
    }

    private var rowBackground: some View {
        RoundedRectangle(cornerRadius: Theme.radiusSmall)
            .fill(active ? accent.opacity(0.16) : (hover ? Theme.elevatedHover : .clear))
    }
}

private struct PinnedTile: View {
    let tab: TabInfo
    let active: Bool
    let accent: Color
    var select: () -> Void

    var body: some View {
        Button(action: select) {
            Favicon(tab: tab, size: 17)
                .frame(width: 38, height: 38)
                .background(active ? accent.opacity(0.18) : Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? accent.opacity(0.6) : .clear, lineWidth: 1.5))
        }
        .buttonStyle(.plain)
        .help(tab.title)
    }
}

private struct Favicon: View {
    let tab: TabInfo
    var size: CGFloat

    var body: some View {
        Group {
            if let s = tab.faviconURL, let url = URL(string: s) {
                AsyncImage(url: url) { phase in
                    if let img = phase.image { img.resizable().scaledToFit() }
                    else { placeholder }
                }
            } else {
                placeholder
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 3))
    }

    private var placeholder: some View {
        Image(systemName: tab.kind == .web ? "globe" : (tab.kind == .file ? "doc.text" : "wrench.and.screwdriver"))
            .font(.system(size: size * 0.8))
            .foregroundStyle(Theme.textFaint)
    }
}

private struct SpaceIcon: View {
    let space: Space
    let active: Bool
    let status: AmbientStatus
    let accent: Color
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack(alignment: .topTrailing) {
                Text(space.icon ?? String(space.name.prefix(1)).uppercased())
                    .font(.system(size: 14))
                    .frame(width: 30, height: 30)
                    .background(active ? accent.opacity(0.22) : Theme.elevated, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? accent : .clear, lineWidth: 2))
                if status != .idle {
                    Circle().fill(statusColor).frame(width: 8, height: 8)
                        .overlay(Circle().stroke(Theme.sidebarBottom, lineWidth: 1.5))
                        .offset(x: 3, y: -3)
                }
            }
        }
        .buttonStyle(.plain)
        .help(space.name)
    }

    private var statusColor: Color {
        switch status {
        case .running: return Theme.running
        case .needsYou: return Theme.needsYou
        case .doneUnseen: return Theme.doneUnseen
        case .idle: return .clear
        }
    }
}
