import SwiftUI
import MelonKit

/// A web tab, full screen, under the floating bottom toolbar.
struct BrowserScreen: View {
    let ref: TabRef
    @Environment(AppModel.self) private var model

    var body: some View {
        let page = model.page(for: ref)
        ZStack(alignment: .top) {
            Color(uiColor: .systemBackground).ignoresSafeArea()
            if let blocked = page.blockedHostLocalURL {
                HostLocalView(url: blocked, computer: computerName)
            } else {
                WebViewContainer(page: page)
                    .ignoresSafeArea(.container, edges: .bottom)
                    .id(ref)
                if let error = page.lastError, !page.isLoading {
                    LoadErrorView(message: error, url: page.url) { page.reload() }
                        .background(Color(uiColor: .systemBackground))
                }
            }
            ProgressLine(progress: page.progress, visible: page.isLoading, tint: model.activeTheme.accent)
        }
        .overlay(alignment: .bottom) {
            BottomToolbar(page: page)
        }
        .onAppear { showTab(page) }
        .onChange(of: ref) { showTab(model.page(for: ref)) }
    }

    /// Loads a tab the first time it is shown; a bar swiped away on it earlier comes back when the tab is shown again.
    private func showTab(_ page: WebPage) {
        page.loadIfNeeded(model.url(for: ref))
        if page.chrome == .hidden { page.chrome = .full }
    }

    private var computerName: String {
        guard case .synced(let id) = ref, let tab = model.directory.tab(id: id), let space = model.directory.space(id: tab.spaceId) else {
            return "your computer"
        }
        return model.directory.place(of: space).subject
    }
}

private struct ProgressLine: View {
    var progress: Double
    var visible: Bool
    var tint: Color

    var body: some View {
        GeometryReader { geo in
            Capsule()
                .fill(tint)
                .frame(width: geo.size.width * max(0.04, progress), height: 2.5)
                .opacity(visible ? 1 : 0)
                .animation(.easeOut(duration: 0.25), value: progress)
                .animation(.easeOut(duration: 0.4), value: visible)
        }
        .frame(height: 2.5)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// A synced tab pointing at the desktop's own machine (a dev server): never loaded from the phone's loopback.
struct HostLocalView: View {
    var url: URL
    var computer: String
    @State private var copied = false

    var body: some View {
        ContentUnavailableView {
            Label("Running on \(computer)", systemImage: "desktopcomputer")
        } description: {
            VStack(spacing: 12) {
                Text("This page is served by \(computer) itself. Open it there.")
                Text(url.absoluteString)
                    .font(.callout.monospaced())
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .glassEffect(.regular, in: .rect(cornerRadius: 12, style: .continuous))
            }
        } actions: {
            Button(copied ? "Copied" : "Copy Address", systemImage: copied ? "checkmark" : "doc.on.doc") {
                UIPasteboard.general.url = url
                Haptics.success()
                copied = true
            }
            .buttonStyle(.glass)
        }
        .safeAreaPadding(.bottom, 80)
    }
}

private struct LoadErrorView: View {
    var message: String
    var url: URL?
    var retry: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("Can't open this page", systemImage: "wifi.exclamationmark")
        } description: {
            VStack(spacing: 6) {
                Text(message)
                if let url { Text(URLInput.display(url)).font(.footnote.monospaced()).foregroundStyle(.secondary) }
            }
        } actions: {
            Button("Try Again", systemImage: "arrow.clockwise", action: retry).buttonStyle(.glass)
        }
        .safeAreaPadding(.bottom, 80)
    }
}
