import SwiftUI
import WebKit
import MelonKit

/// An HTML file (an agent's artifact, a saved page) shown in a sandbox, as the desktop editor's Preview does: the page
/// `HTMLPage` builds runs in a private web view that keeps nothing, and can't navigate anywhere. A tapped link is told
/// by the page's helper script and opened by the app.
struct HTMLPreview: UIViewRepresentable {
    let source: String
    let ctx: ToolContext
    /// The file's path, for the files it names relative to it.
    let path: String
    /// Web content is allowed.
    let web: Bool
    let heard: (HTMLAssets.Message) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.allowsInlineMediaPlayback = true
        config.userContentController.add(context.coordinator, name: "melonPreview")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        web.isOpaque = true
        web.backgroundColor = .systemBackground
        web.accessibilityLabel = L("HTML preview")
        web.accessibilityIdentifier = "html-preview"
        return web
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.heard = heard
        let key = "\(web)\n" + path + "\n" + source
        guard context.coordinator.loadedKey != key else { return }
        context.coordinator.loadedKey = key
        context.coordinator.task?.cancel()
        let (source, ctx, path, web) = (source, ctx, path, web)
        context.coordinator.task = Task { @MainActor in
            let token = UUID().uuidString
            let page = await HTMLPage.build(source, ctx: ctx, path: path, web: web, token: token)
            guard !Task.isCancelled else { return }
            context.coordinator.token = token
            context.coordinator.allowing = true
            view.loadHTMLString(page, baseURL: nil)
        }
    }

    // MARK: Navigation: the page is loaded once, and goes nowhere after.

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var token = ""
        var heard: ((HTMLAssets.Message) -> Void)?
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

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any],
                  let said = HTMLAssets.message(body, token: token) else { return }
            heard?(said)
        }

        // A script's window.open: nothing opens.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }
    }
}
