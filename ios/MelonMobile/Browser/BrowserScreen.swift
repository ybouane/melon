import SwiftUI
import MelonKit

/// A web tab, full screen, under the floating bottom toolbar.
struct BrowserScreen: View {
    let ref: TabRef
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
            // Loading shows in the address bar itself (BottomToolbar's AddressProgress).
        }
        .background(Color(uiColor: .systemBackground).ignoresSafeArea())
        // Collapsed, the bar is a mini address bar floating over the top of the page (the page keeps its place under it,
        // no jump down), so nothing sits over the bottom of the page: buttons there, or a full-screen dialog's, stay
        // reachable.
        .overlay(alignment: .top) {
            if page.chrome == .collapsed, !model.padLayout {
                MiniAddressBar(page: page)
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.15) : .spring(response: 0.38, dampingFraction: 0.86), value: page.chrome)
        .overlay(alignment: .bottom) {
            // The iPad has its toolbar along the top of the window (PadRootView).
            if !model.padLayout { BottomToolbar(page: page) }
        }
        // Over the bar while it is up, else at the bottom of the page.
        .overlay(alignment: .bottom) {
            DownloadToast()
                .padding(.bottom, page.chrome == .full && !model.padLayout ? 74 : 12)
        }
        .downloadPrompt(model.downloads)
        .onAppear {
            showTab(page)
            // A screenshot offers the whole page while a page (not the drawer or the address field) is what's shown.
            FullPageScreenshot.shared.install { [weak model] in
                guard let model, !model.isDrawerPresented, !model.isAddressEntryActive else { return nil }
                return model.currentPage
            }
        }
        .onChange(of: ref) { showTab(model.page(for: ref)) }
    }

    /// Loads a tab the first time it is shown.
    private func showTab(_ page: WebPage) {
        page.loadIfNeeded(model.url(for: ref))
    }

    private var computerName: String {
        guard case .synced(let id) = ref, let tab = model.directory.tab(id: id), let space = model.directory.space(id: tab.spaceId) else {
            return L("your computer")
        }
        return model.directory.place(of: space).subject
    }
}

/// A synced tab pointing at the desktop's own machine (a dev server): never loaded from the phone's loopback.
struct HostLocalView: View {
    var url: URL
    var computer: String
    @State private var copied = false

    var body: some View {
        ContentUnavailableView {
            Label(L("Running on {computer}", ["computer": computer]), systemImage: "desktopcomputer")
        } description: {
            VStack(spacing: 12) {
                Text(L("This page is served by {computer} itself. Open it there.", ["computer": computer]))
                Text(url.absoluteString)
                    .font(.callout.monospaced())
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .glassEffect(.regular, in: .rect(cornerRadius: 12, style: .continuous))
            }
        } actions: {
            Button(copied ? L("Copied") : L("Copy Address"), systemImage: copied ? "checkmark" : "doc.on.doc") {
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
            Label(L("Can't open this page"), systemImage: "wifi.exclamationmark")
        } description: {
            VStack(spacing: 6) {
                Text(message)
                if let url { Text(URLInput.display(url)).font(.footnote.monospaced()).foregroundStyle(.secondary) }
            }
        } actions: {
            Button(L("Try Again"), systemImage: "arrow.clockwise", action: retry).buttonStyle(.glass)
        }
        .safeAreaPadding(.bottom, 80)
    }
}
