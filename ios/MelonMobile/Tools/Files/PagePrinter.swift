import UIKit
import WebKit

/// Prints a page `HTMLPage` built (an HTML file, or a Markdown file as HTML): loaded in a web view of its own, then
/// handed to the system's print panel.
@MainActor
final class PagePrinter: NSObject, WKNavigationDelegate {
    private static var current: PagePrinter?
    private let web: WKWebView
    private let name: String

    private init(name: String) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        web = WKWebView(frame: CGRect(x: 0, y: 0, width: 612, height: 792), configuration: config)
        self.name = name
        super.init()
        web.navigationDelegate = self
    }

    static func print(_ page: String, name: String) {
        let printer = PagePrinter(name: name)
        current = printer
        printer.web.loadHTMLString(page, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Task { @MainActor in
            // What the page's scripts draw once loaded.
            try? await Task.sleep(for: .milliseconds(500))
            let info = UIPrintInfo(dictionary: nil)
            info.jobName = name
            info.outputType = .general
            let panel = UIPrintInteractionController.shared
            panel.printInfo = info
            let formatter = web.viewPrintFormatter()
            formatter.perPageContentInsets = UIEdgeInsets(top: 36, left: 36, bottom: 36, right: 36)
            panel.printFormatter = formatter
            panel.present(animated: true) { _, _, _ in Self.current = nil }
        }
    }
}
