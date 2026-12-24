import SwiftUI
import WebKit
import MelonKit

/// An HTML file (an agent's artifact, a saved page) shown in a sandbox, as the desktop editor's Preview does: the page
/// `HTMLPage` builds runs in a private web view that keeps nothing, and can't navigate anywhere (a link or a refresh does
/// nothing).
struct HTMLPreview: UIViewRepresentable {
    let source: String
    let ctx: ToolContext
    /// The file's path, for the files it names relative to it.
    let path: String

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.allowsInlineMediaPlayback = true
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.isOpaque = true
        web.backgroundColor = .systemBackground
        web.accessibilityLabel = "HTML preview"
        web.accessibilityIdentifier = "html-preview"
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        let key = source + "\n" + path
        guard context.coordinator.loadedKey != key else { return }
        context.coordinator.loadedKey = key
        context.coordinator.task?.cancel()
        let (source, ctx, path) = (source, ctx, path)
        context.coordinator.task = Task { @MainActor in
            let page = await HTMLPage.build(source, ctx: ctx, path: path)
            guard !Task.isCancelled else { return }
            context.coordinator.allowing = true
            web.loadHTMLString(page, baseURL: nil)
        }
    }

    // MARK: Navigation: the page is loaded once, and goes nowhere after.

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var loadedKey: String?
        var task: Task<Void, Never>?
        var allowing = false

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if allowing, action.targetFrame?.isMainFrame == true {
                allowing = false
                return .allow
            }
            return .cancel
        }

        // A script's window.open: nothing opens.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
    }
}
