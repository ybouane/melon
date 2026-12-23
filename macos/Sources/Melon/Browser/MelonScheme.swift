import Foundation
import WebKit

/// Serves Melon's internal pages over a real `melon://` URL-scheme handler, so WebKit renders them
/// itself and NEVER hands the URL to the OS (the old "no application set to open melon://history"
/// error). Pages: melon://start, melon://history, melon://settings.
///
/// History is a premium, searchable, date-grouped page. Row management (delete / clear)
/// rides the URL — clicking an action navigates to `melon://history?key=…&remove=<url>` / `&clear=1`, which the
/// BrowserModel intercepts (applyAction) to mutate the store, then reloads the clean page. This works in
/// BOTH the Chromium engine and the WebKit fallback without a per-engine JS bridge.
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
        case "history":   return listPage("History", kind: "history", rows: HistoryStore().items)
        case "settings":  return settingsPage()
        default:          return StartPage.html
        }
    }

    /// Goes with every action link of the pages Melon makes, new each run: a `melon://history?clear=1` from anywhere else (a
    /// web page, a message, the address bar) does nothing.
    private static let actionKey = UUID().uuidString

    /// Perform any `?remove=`/`?clear=1` management action encoded in the URL, then return the CLEAN page
    /// URL to load. Called by BrowserModel.navigate before rendering an internal page.
    /// `history`: the window's own store. (Deleting from another left the entry in the window's, which wrote it back at the
    /// next page visit.)
    @MainActor static func applyAction(_ url: URL, history: HistoryStore? = nil) -> URL {
        guard let host = url.host, let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        let q = comps.queryItems ?? []
        if host == "start", let id = q.first(where: { $0.name == "dismiss" })?.value {
            CloudMessages.shared.dismiss(id)
            return URL(string: "melon://start")!
        }
        guard host == "history" else { return url }
        let clean = URL(string: "melon://\(host)")!
        guard q.contains(where: { $0.name == "key" && $0.value == actionKey }) else { return clean }
        if q.contains(where: { $0.name == "clear" }) {
            (history ?? HistoryStore()).clear()
            return clean
        }
        if let target = q.first(where: { $0.name == "remove" })?.value {
            let s = history ?? HistoryStore(); s.items.first { $0.url == target }.map { s.remove($0) }
            return clean
        }
        return url
    }

    /// The rows as JSON for the page, small enough to load. The page goes to the engine as a data: URL (percent-encoded,
    /// so a byte outside ASCII takes three), and Chromium won't load a URL past 2 MB: a long history (big inline icons,
    /// long addresses, titles in other scripts) came up as a blank page. Inline icons and very long text are left out,
    /// and if it's still too big, the newest rows that fit are kept.
    static func embeddedRows(_ rows: [LinkEntry], budget: Int = 1_500_000) -> String {
        let trimmed = rows.map { r -> LinkEntry in
            var r = r
            if let f = r.faviconURL, f.hasPrefix("data:") || f.count > 512 { r.faviconURL = nil }
            if r.title.count > 300 { r.title = String(r.title.prefix(300)) }
            return r
        }.filter { $0.url.count <= 4096 }
        func encoded(_ list: ArraySlice<LinkEntry>) -> String {
            // A title may hold "</script>", which would end the page's script (JSONEncoder happens to write "<\/").
            ((try? String(data: JSONEncoder().encode(Array(list)), encoding: .utf8)) ?? "[]").replacingOccurrences(of: "<", with: "\\u003c")
        }
        func size(_ s: String) -> Int {
            s.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed)?.utf8.count ?? s.utf8.count * 3
        }
        var json = encoded(trimmed[...])
        guard size(json) > budget else { return json }
        // Halve until it fits, then grow back in steps: the newest rows that fit.
        var n = trimmed.count / 2
        while n > 50, size(encoded(trimmed.prefix(n))) > budget { n /= 2 }
        var step = max(50, n / 4)
        while step >= 25 {
            let next = min(trimmed.count, n + step)
            if next > n, size(encoded(trimmed.prefix(next))) <= budget { n = next } else { step /= 2 }
        }
        json = encoded(trimmed.prefix(n))
        NSLog("[Melon] history page: showing the newest %d of %d entries (page size limit)", n, rows.count)
        return json
    }

    private static func listPage(_ title: String, kind: String, rows: [LinkEntry]) -> String {
        // Embed the rows as JSON; the page renders + searches + groups them client-side.
        let json = embeddedRows(rows)
        let nonce = UUID().uuidString
        let inner = """
        <div class='hd'>
          <h1>\(title)</h1>
          <div class='hd-r'>
            <input id='q' class='search' placeholder='Search \(title.lowercased())…' autofocus>
            <a class='clearbtn' href='melon://\(kind)?clear=1&amp;key=\(actionKey)' id='clear'>Clear all</a>
          </div>
        </div>
        <div id='list'></div>
        <p id='empty' class='empty' hidden>No matches.</p>
        <script nonce='\(nonce)'>
        document.getElementById('clear').addEventListener('click', e=>{ if(!confirm('Clear all \(title.lowercased())?')) e.preventDefault(); });
        const ROWS = \(json), KIND = '\(kind)';
        const esc = s => (s||'').replace(/[&<>\"']/g, c => '&#'+c.charCodeAt(0)+';');
        const dayLabel = d => { const t=new Date(), x=new Date(d*1000);
          const sameDay=(a,b)=>a.toDateString()===b.toDateString();
          if(sameDay(t,x))return 'Today'; const y=new Date(t); y.setDate(t.getDate()-1);
          if(sameDay(y,x))return 'Yesterday';
          return x.toLocaleDateString(undefined,{weekday:'long',month:'short',day:'numeric'}); };
        function render(filter){
          filter=(filter||'').toLowerCase();
          const list=document.getElementById('list'); list.innerHTML='';
          const shown=ROWS.filter(r=>!filter || (r.title||'').toLowerCase().includes(filter) || (r.url||'').toLowerCase().includes(filter));
          document.getElementById('empty').hidden = shown.length>0;
          let lastDay='';
          for(const r of shown){
            if(KIND==='history'){ const dl=dayLabel(r.date); if(dl!==lastDay){ lastDay=dl; const h=document.createElement('div'); h.className='daygroup'; h.textContent=dl; list.appendChild(h); } }
            const a=document.createElement('div'); a.className='row';
            const fav=/^https?:/i.test(r.faviconURL||'')?`<img src='${esc(r.faviconURL)}'>`:`<span class='g'>🌐</span>`;
            const tm = KIND==='history' ? `<span class='tm'>${new Date(r.date*1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</span>`:'';
            a.innerHTML = `${fav}<a class='t'${/^https?:/i.test(r.url)?` href='${esc(r.url)}'`:''}>${esc(r.title||r.url)}</a><span class='u'>${esc(r.url)}</span>${tm}<a class='del' title='Remove' href='melon://${KIND}?key=\(actionKey)&amp;remove=${esc(encodeURIComponent(r.url))}'>✕</a>`;
            list.appendChild(a);
          }
        }
        document.getElementById('q').addEventListener('input', e=>render(e.target.value));
        render('');
        </script>
        """
        return shell(title, inner, nonce: nonce)
    }

    private static func settingsPage() -> String {
        shell("Settings", "<h1>Settings</h1><p class='empty'>Open <b>Melon ▸ Settings (⌘,)</b> for preferences.</p>")
    }

    /// A notice for a Chrome WebUI page that isn't safe to render in Melon's Mode-B engine (no Browser
    /// object — pages like chrome://settings deref a null Browser and crash). Shows which built-in pages DO
    /// work. Returned by BrowserModel.navigate for non-allowlisted chrome:// hosts.
    @MainActor static func chromePageUnavailable(_ host: String) -> String {
        shell("Not available", """
        <h1>chrome://\(StartPage.esc(host))</h1>
        <p class='empty'>This Chrome page needs Chromium's browser window, which Melon doesn't use, so it
        isn't available here.</p>
        <p class='empty'>Built-in pages that do work: <a href='chrome://version'>chrome://version</a> ·
        <a href='chrome://flags'>chrome://flags</a> ·
        <a href='chrome://password-manager'>chrome://password-manager</a> ·
        <a href='chrome://gpu'>chrome://gpu</a>.</p>
        """)
    }

    /// Only the page's own script runs (`nonce`), and it reaches nothing but icons.
    private static func shell(_ title: String, _ inner: String, nonce: String = UUID().uuidString) -> String {
        """
        <!doctype html><html><head><meta charset='utf-8'><meta http-equiv='Content-Security-Policy' content="default-src 'none'; script-src 'nonce-\(nonce)'; style-src 'unsafe-inline'; img-src http: https: data:; base-uri 'none'; form-action 'none'"><title>\(title)</title><style>
        :root{color-scheme:dark}*{margin:0;box-sizing:border-box}
        body{font:13px -apple-system,system-ui,sans-serif;background:radial-gradient(120% 90% at 50% 0%,#16171d 0%,#0f0f12 60%);color:#ececef;padding:40px 0;min-height:100vh}
        .wrap{max-width:820px;margin:0 auto;padding:0 24px}
        .hd{display:flex;align-items:center;gap:16px;margin-bottom:18px;flex-wrap:wrap}
        h1{font-size:24px;font-weight:600;letter-spacing:-.3px;flex:1}
        .hd-r{display:flex;align-items:center;gap:10px}
        .search{background:#1b1c22;border:1px solid #2a2b32;border-radius:9px;color:#ececef;font:inherit;font-size:13px;padding:7px 12px;width:240px;outline:none}
        .search:focus{border-color:#4f8ff7}
        .clearbtn{font-size:12px;color:#9aa0a6;text-decoration:none;padding:6px 10px;border:1px solid #2a2b32;border-radius:8px}
        .clearbtn:hover{color:#ff8a8a;border-color:#5a2a2a}
        .daygroup{font-size:11px;text-transform:uppercase;letter-spacing:.05em;font-weight:700;color:#73747a;margin:16px 0 5px 6px}
        .row{display:flex;align-items:center;gap:12px;padding:9px 12px;border-radius:10px}
        .row:hover{background:rgba(255,255,255,.06)}
        .row img,.row .g{width:18px;height:18px;border-radius:4px;flex:none;font-size:14px;object-fit:contain}
        .t{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:340px;text-decoration:none;color:#ececef}
        .t:hover{text-decoration:underline}
        .u{font-size:12px;color:#6c6c75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1}
        .pw{font-size:13px;color:#8a8b90;letter-spacing:1px;flex:none}
        .tm{font-size:11px;color:#6c6c75;flex:none}
        .del{visibility:hidden;color:#8a8b90;text-decoration:none;font-size:13px;padding:0 6px;border-radius:6px;flex:none}
        .row:hover .del{visibility:visible}
        .del:hover{color:#fff;background:#7a2020}
        .empty{color:#6c6c75;padding:14px}
        </style></head><body><div class='wrap'>\(inner)</div></body></html>
        """
    }
}
