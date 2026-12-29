import AppKit
import NaturalLanguage

/// Page translation with Google Translate, the service Arc and Chrome use. Off until the user turns it on (Settings ▸
/// General, or the first Translate Page): a page's text goes to Google only when that page is translated. Once on, a page
/// that finishes loading in a language other than yours gets a card offering to translate it (the language is detected
/// on this Mac). The page is translated in place a block at a time: each paragraph goes out whole, its text nodes marked
/// with `<a i=N>` tags the way Google's own website translator sends them, so sentences that span links or bold text
/// translate as sentences while the page's elements, listeners and layout stay untouched. Text the page adds later
/// (infinite scroll, replies) is picked up while the tab stays translated, and pages opened from a translated page in
/// the same tab are translated too. Show Original puts the page's own text back.
@MainActor
final class PageTranslator: ObservableObject {
    static let shared = PageTranslator()

    /// Google's website-translator endpoint and the public key its `element.js` hands to every page that embeds it.
    private static let endpoint = URL(string: "https://translate-pa.googleapis.com/v1/translateHtml")!
    private static let apiKey = "AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520"

    /// Tabs showing a translation, with the language they were translated from (as detected when it was offered).
    private(set) var translated: [UUID: String] = [:]
    /// The page URL each tab was last offered (or translated) for, so a page is offered once.
    private var offeredURL: [UUID: String] = [:]
    /// Tabs with a translation pass under way, so the follow timer doesn't start a second one.
    private var running: Set<UUID> = []
    private var follow: Timer?
    private weak var card: PromptCard?

    /// The language pages are translated into: the first of the user's preferred languages, as Google names it.
    var target: String { Self.googleCode(Locale(identifier: Locale.preferredLanguages.first ?? "en").language) }

    static func googleCode(_ l: Locale.Language) -> String {
        let code = l.languageCode?.identifier ?? "en"
        switch code {
        case "zh": return l.script?.identifier == "Hant" || ["TW", "HK", "MO"].contains(l.region?.identifier ?? "") ? "zh-TW" : "zh-CN"
        case "nb", "nn": return "no"
        case "he": return "iw"
        default: return code
        }
    }

    // MARK: Page events

    /// A web tab navigated or finished loading.
    func pageChanged(_ tabId: UUID, in browser: BrowserModel, finished: Bool) {
        guard finished, let url = browser.info(tabId)?.url, url.hasPrefix("http") else { return }
        if translated[tabId] != nil {
            // Still translated: keep translating the pages this tab goes on to.
            if offeredURL[tabId] != url { offeredURL[tabId] = url; translate(tabId, browser) }
            return
        }
        guard Prefs.shared.googleTranslate, Prefs.shared.offerTranslation, browser.activeTabId == tabId,
              offeredURL[tabId] != url else { return }
        offeredURL[tabId] = url
        detect(tabId, browser) { [weak self] lang in
            guard let self, let lang, browser.activeTabId == tabId, browser.info(tabId)?.url == url else { return }
            self.offer(tabId, browser, lang)
        }
    }

    /// Translate the active page (menu, command bar, shortcut); when it's already translated, show the original.
    func toggle(_ browser: BrowserModel) {
        guard let id = browser.activeTabId, browser.info(id)?.kind == .web,
              browser.info(id)?.url.hasPrefix("http") == true else { NSSound.beep(); return }
        if translated[id] != nil { showOriginal(id, browser); return }
        guard Prefs.shared.googleTranslate || askToTurnOn() else { return }
        detect(id, browser) { [weak self] lang in
            guard let self else { return }
            guard let lang else {
                A11y.announce(L10n.t("This page is already in {name}", ["name": self.name(self.target)]))
                NSSound.beep(); return
            }
            self.start(id, browser, lang)
        }
    }

    func isTranslated(_ tabId: UUID) -> Bool { translated[tabId] != nil }

    func showOriginal(_ tabId: UUID, _ browser: BrowserModel) {
        translated[tabId] = nil
        browser.host(for: tabId)?.evaluateJS(Self.restoreJS) { _ in }
        A11y.announce(L10n.t("Showing the original page"))
    }

    /// The first Translate Page while Google Translate is off: say where the text goes before sending any.
    private func askToTurnOn() -> Bool {
        let a = NSAlert()
        a.messageText = L10n.t("Translate pages with Google Translate?")
        a.informativeText = L10n.t("To translate a page, Melon sends its text to Google Translate. Nothing is sent until you translate a page. You can turn this off in Settings ▸ General.")
        a.addButton(withTitle: L10n.t("Turn On and Translate"))
        a.addButton(withTitle: L10n.t("Cancel"))
        guard a.runModal() == .alertFirstButtonReturn else { return false }
        Prefs.shared.googleTranslate = true
        return true
    }

    // MARK: Detection and offer

    /// The page's language (a Google code) when it differs from the target; nil otherwise. Detection runs on this Mac.
    private func detect(_ tabId: UUID, _ browser: BrowserModel, _ done: @escaping (String?) -> Void) {
        guard let host = browser.host(for: tabId) else { done(nil); return }
        host.evaluateJS(Self.sampleJS) { [weak self] result in
            guard let self, let data = result?.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let text = obj["text"] as? String, text.count > 40 else { done(nil); return }
            let rec = NLLanguageRecognizer()
            rec.processString(text)
            guard let (dominant, p) = rec.languageHypotheses(withMaximum: 1).first, p > 0.7, dominant != .undetermined else { done(nil); return }
            let source = Self.googleCode(Locale.Language(identifier: dominant.rawValue))
            done(source.prefix(2) == self.target.prefix(2) ? nil : source)
        }
    }

    private func offer(_ tabId: UUID, _ browser: BrowserModel, _ source: String) {
        guard let hostView = browser.hostView else { return }
        card?.dismissCard()
        let c = PromptCard(promptId: "translate", symbol: "character.bubble", title: L10n.t("Translate this page?"),
                           lines: [L10n.t("This page is in {name}. Translate it to {name2} with Google Translate.", ["name": name(source), "name2": name(target)])],
                           primary: L10n.t("Translate"), secondary: L10n.t("Not Now"), timeout: 20) { [weak self] action, _ in
            if action == "accept" { self?.start(tabId, browser, source) }
        }
        hostView.showCard(c)
        card = c
    }

    private func name(_ code: String) -> String {
        Locale.current.localizedString(forLanguageCode: String(code.prefix(while: { $0 != "-" }))) ?? L10n.t("another language")
    }

    // MARK: Translating

    private func start(_ tabId: UUID, _ browser: BrowserModel, _ source: String) {
        translated[tabId] = source
        offeredURL[tabId] = browser.info(tabId)?.url
        translate(tabId, browser)
        startFollowing()
        Telemetry.shared.track("page_translate", ["source": source])
    }

    /// Translate the tab's text that isn't translated yet, top of the page first.
    private func translate(_ tabId: UUID, _ browser: BrowserModel) {
        guard translated[tabId] != nil, !running.contains(tabId), let host = browser.host(for: tabId) else { return }
        running.insert(tabId)
        let target = self.target
        host.evaluateJS(Self.collectJS) { [weak self, weak browser] result in
            let obj = result.flatMap { $0.data(using: .utf8) }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let segments = (obj?["segments"] as? [String]) ?? []
            let base = obj?["base"] as? Int ?? 0
            Task { @MainActor in
                defer { self?.running.remove(tabId) }
                guard let self, !segments.isEmpty else { return }
                var failures = 0, batches = 0
                for batch in Self.batches(segments) {
                    guard self.translated[tabId] != nil, let host = browser?.host(for: tabId) else { return }
                    batches += 1
                    guard let out = await Self.request(batch.map { $0.1 }, to: target), out.count == batch.count else { failures += 1; continue }
                    let pairs = zip(batch, out).map { [base + $0.0, $1] as [Any] }
                    guard let json = SafeJSON.data(pairs), let s = String(data: json, encoding: .utf8) else { continue }
                    host.evaluateJS("window.__melonTrApply&&window.__melonTrApply(\(s));({})") { _ in }
                }
                if failures == batches, let browser {
                    // Nothing came back (offline, or Google refused): put the page back as it was.
                    self.showOriginal(tabId, browser)
                    A11y.announce(L10n.t("Google Translate couldn't be reached"))
                    NSSound.beep()
                }
            }
        }
    }

    /// Segments grouped into requests of at most 60 segments or about 6,000 characters, keeping each segment's index.
    private static func batches(_ segments: [String]) -> [[(Int, String)]] {
        var out: [[(Int, String)]] = [], cur: [(Int, String)] = [], size = 0
        for (i, s) in segments.enumerated() {
            if !cur.isEmpty && (cur.count >= 60 || size + s.count > 6000) { out.append(cur); cur = []; size = 0 }
            cur.append((i, s)); size += s.count
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    /// One call to Google: HTML segments in, translated HTML segments out (same order), source language detected by Google.
    private static func request(_ html: [String], to target: String) async -> [String]? {
        var req = URLRequest(url: endpoint, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json+protobuf", forHTTPHeaderField: "Content-Type")
        req.setValue(apiKey, forHTTPHeaderField: "X-Goog-API-Key")
        req.httpBody = SafeJSON.data([[html, "auto", target], "te_lib"] as [Any])
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [Any] else { return nil }
        return obj.first as? [String]
    }

    /// While a translated tab is in front, pick up the text it adds later.
    private func startFollowing() {
        guard follow == nil else { return }
        follow = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: true) { _ in
            MainActor.assumeIsolated {
                let tr = PageTranslator.shared
                guard !tr.translated.isEmpty else { tr.follow?.invalidate(); tr.follow = nil; return }
                for wc in MainWindowController.all {
                    let b = wc.browser
                    guard let id = b.activeTabId, tr.translated[id] != nil, !tr.running.contains(id) else { continue }
                    b.host(for: id)?.evaluateJS("({dirty: !!(window.__melonTr && window.__melonTr.dirty)})") { r in
                        guard r?.contains("true") == true else { return }
                        tr.translate(id, b)
                    }
                }
            }
        }
    }

    // MARK: Page scripts

    /// A sample of the page's text for language detection.
    private static let sampleJS = """
    (function(){
      var t = (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 3000);
      return {text: t, lang: document.documentElement.lang || ''};
    })()
    """

    /// Collect the page's untranslated text as segments: the text nodes of one block (a paragraph, heading, list item…)
    /// joined as `<a i=N>text</a>`. Installs the apply/restore helpers and a watcher that marks the page dirty when it
    /// adds text.
    private static let collectJS = """
    (function(){
      var SKIP = {SCRIPT:1, STYLE:1, NOSCRIPT:1, CODE:1, PRE:1, TEXTAREA:1, INPUT:1, SELECT:1, OPTION:1, SVG:1, MATH:1,
                  KBD:1, SAMP:1, VAR:1, TEMPLATE:1, IFRAME:1};
      var INLINE = {A:1, SPAN:1, B:1, I:1, EM:1, STRONG:1, SMALL:1, SUB:1, SUP:1, U:1, S:1, MARK:1, ABBR:1, CITE:1, Q:1,
                    TIME:1, LABEL:1, FONT:1, DFN:1, BDI:1, BDO:1, DEL:1, INS:1, DATA:1};
      var st = window.__melonTr;
      if (!st) {
        st = window.__melonTr = {nodes: [], orig: [], segs: [], dirty: false};
        function set(i, text) {
          var n = st.nodes[i]; if (!n) return;
          var o = st.orig[i], lead = o.match(/^\\s*/)[0], tail = o.match(/\\s*$/)[0];
          n.__melonTrSet = true; n.nodeValue = lead + text.trim() + tail;
        }
        // pairs: [segment, translated HTML]. Text Google moved outside the tags joins the node before it.
        window.__melonTrApply = function(pairs){
          var parser = new DOMParser();
          pairs.forEach(function(p){
            var ids = st.segs[p[0]]; if (!ids) return;
            var body = parser.parseFromString('<body>' + p[1] + '</body>', 'text/html').body;
            var got = {}, last = -1, stray = '';
            body.childNodes.forEach(function(c){
              var i = c.nodeType === 1 && c.hasAttribute('i') ? +c.getAttribute('i') : -1;
              if (i >= 0 && ids.indexOf(i) >= 0) {
                got[i] = (got[i] || '') + (last < 0 ? stray : '') + c.textContent; last = i;
              } else if (c.textContent.trim()) {
                if (last >= 0) got[last] += ' ' + c.textContent.trim(); else stray += c.textContent.trim() + ' ';
              }
            });
            ids.forEach(function(i){ if (got[i] !== undefined) set(i, got[i]); });
          });
        };
        st.observer = new MutationObserver(function(ms){
          for (var i = 0; i < ms.length; i++) {
            var m = ms[i];
            if (m.type === 'characterData' && m.target.__melonTrSet) { m.target.__melonTrSet = false; continue; }
            if (m.addedNodes.length || m.type === 'characterData') { st.dirty = true; return; }
          }
        });
        st.observer.observe(document.body, {childList: true, subtree: true, characterData: true});
      }
      st.dirty = false;
      function esc(t){ return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
      function block(n){ var e = n.parentElement; while (e && INLINE[e.tagName] && e.parentElement) e = e.parentElement; return e; }
      var out = [], cur = null, curBlock = null, curLen = 0, count = 0;
      function flush(){ if (cur && cur.ids.length) { st.segs.push(cur.ids); out.push(cur.html); } cur = null; curLen = 0; }
      var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {acceptNode: function(n){
        if (n.__melonTrIdx !== undefined) return NodeFilter.FILTER_REJECT;
        var t = n.nodeValue; if (!t || !/\\p{L}/u.test(t)) return NodeFilter.FILTER_REJECT;
        for (var e = n.parentElement; e; e = e.parentElement) {
          if (SKIP[e.tagName] || e.isContentEditable || e.getAttribute('translate') === 'no' || e.classList.contains('notranslate'))
            return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }});
      for (var n; (n = w.nextNode()) && count < 4000; count++) {
        var b = block(n), text = n.nodeValue.trim();
        if (b !== curBlock || curLen + text.length > 1500) { flush(); curBlock = b; }
        if (!cur) cur = {ids: [], html: ''};
        var i = st.nodes.length; n.__melonTrIdx = i; st.nodes.push(n); st.orig.push(n.nodeValue);
        cur.ids.push(i); cur.html += (cur.html ? ' ' : '') + '<a i=' + i + '>' + esc(text) + '</a>'; curLen += text.length;
      }
      flush();
      // Segment indexes in this pass's list: the last out.length entries of st.segs.
      var base = st.segs.length - out.length;
      return {segments: out, base: base};
    })()
    """

    /// Put the page's own text back and stop watching it.
    private static let restoreJS = """
    (function(){
      var st = window.__melonTr; if (!st) return {};
      if (st.observer) st.observer.disconnect();
      st.nodes.forEach(function(n, i){ n.nodeValue = st.orig[i]; delete n.__melonTrIdx; });
      window.__melonTr = null; window.__melonTrApply = null;
      return {};
    })()
    """
}
