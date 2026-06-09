import Foundation
import WebKit

/// Serves Melon's internal pages over a real `melon://` URL-scheme handler, so WebKit renders them
/// itself and NEVER hands the URL to the OS (the old "no application set to open melon://history"
/// error). Pages: melon://start, melon://history, melon://bookmarks, melon://settings.
@MainActor
final class MelonSchemeHandler: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let url = task.request.url ?? BrowserModel.startPage
        let data = Data(MelonScheme.html(for: url).utf8)
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                   headerFields: ["Content-Type": "text/html; charset=utf-8",
                                                  "Cache-Control": "no-store"])!
        task.didReceive(resp); task.didReceive(data); task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

enum MelonScheme {
    @MainActor static func html(for url: URL) -> String {
        switch url.host {
        case "history":   return listPage("History", rows: HistoryStore().items)
        case "bookmarks": return listPage("Bookmarks", rows: BookmarksStore().items)
        case "settings":  return settingsPage()
        default:          return StartPage.html
        }
    }

    private static func listPage(_ title: String, rows: [LinkEntry]) -> String {
        let body = rows.isEmpty
            ? "<p class='empty'>Nothing here yet.</p>"
            : rows.map { e in
                let fav = e.faviconURL.map { "<img src='\(esc($0))'>" } ?? "<span class='g'>🌐</span>"
                let t = e.title.isEmpty ? e.url : e.title
                return "<a class='row' href='\(esc(e.url))'>\(fav)<span class='t'>\(esc(t))</span><span class='u'>\(esc(e.url))</span></a>"
            }.joined()
        return shell(title, "<h1>\(title)</h1>\(body)")
    }

    private static func settingsPage() -> String {
        shell("Settings", "<h1>Settings</h1><p class='empty'>Open <b>Melon ▸ Settings (⌘,)</b> for preferences.</p>")
    }

    private static func shell(_ title: String, _ inner: String) -> String {
        """
        <!doctype html><html><head><meta charset='utf-8'><title>\(title)</title><style>
        :root{color-scheme:dark}*{margin:0;box-sizing:border-box}
        body{font:13px -apple-system,system-ui,sans-serif;background:#0f0f12;color:#ececef;padding:44px 0}
        .wrap{max-width:780px;margin:0 auto;padding:0 24px}
        h1{font-size:24px;font-weight:600;margin-bottom:20px;letter-spacing:-.3px}
        .row{display:flex;align-items:center;gap:12px;padding:9px 12px;border-radius:10px;text-decoration:none;color:#ececef}
        .row:hover{background:rgba(255,255,255,.06)}
        .row img,.row .g{width:18px;height:18px;border-radius:4px;flex:none;font-size:14px;object-fit:contain}
        .t{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px}
        .u{font-size:12px;color:#6c6c75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
        .empty{color:#6c6c75;padding:12px}
        </style></head><body><div class='wrap'>\(inner)</div></body></html>
        """
    }

    private static func esc(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
         .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }
}
