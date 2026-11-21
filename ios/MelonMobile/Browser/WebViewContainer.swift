import SwiftUI
import WebKit

/// Hosts a page's WKWebView. The web view belongs to the WebPage (it outlives this view), so switching tabs swaps the
/// hosted view instead of recreating it.
struct WebViewContainer: UIViewRepresentable {
    var page: WebPage

    func makeUIView(context: Context) -> HostView {
        let v = HostView()
        v.host(page.webView)
        return v
    }

    func updateUIView(_ view: HostView, context: Context) {
        view.host(page.webView)
    }

    final class HostView: UIView {
        private weak var hosted: WKWebView?

        func host(_ webView: WKWebView) {
            guard hosted !== webView else { return }
            hosted?.removeFromSuperview()
            // Whatever the last page's swipe left over it (the picture held until its step commits) goes with it.
            subviews.forEach { $0.removeFromSuperview() }
            webView.removeFromSuperview()
            webView.translatesAutoresizingMaskIntoConstraints = false
            webView.isFindInteractionEnabled = true
            addSubview(webView)
            NSLayoutConstraint.activate([
                webView.leadingAnchor.constraint(equalTo: leadingAnchor),
                webView.trailingAnchor.constraint(equalTo: trailingAnchor),
                webView.topAnchor.constraint(equalTo: topAnchor),
                webView.bottomAnchor.constraint(equalTo: bottomAnchor),
            ])
            hosted = webView
        }
    }
}
