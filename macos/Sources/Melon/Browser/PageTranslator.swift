import AppKit
import NaturalLanguage
import SwiftUI
import Translation

/// Page translation on this Mac, with Apple's Translation framework (macOS 15+): nothing is sent to a translation
/// service. When a page finishes loading in a language other than yours, a card offers to translate it; the page's
/// text is then translated in place (text nodes only, so layout, links and scripts keep working) and text the page
/// adds later (infinite scroll, replies) is picked up while the tab stays translated. Pages you open from a translated
/// page in the same tab are translated too. Show Original puts the page's own text back.
///
/// Apple's framework only hands out a session through SwiftUI's `translationTask`, which also shows the system prompt to
/// download a language the first time; a 1-point hidden host view in the browser window carries it.
@MainActor
final class PageTranslator: ObservableObject {
    static let shared = PageTranslator()

    /// The session configuration the hidden host runs (a `TranslationSession.Configuration`; typed loosely for macOS 13).
    @Published fileprivate var configuration: Any?
    private struct Job { let tabId: UUID; weak var browser: BrowserModel?; let source: Locale.Language }
    private var queue: [Job] = []
    /// Tabs showing a translation, with the language they were translated from.
    private(set) var translated: [UUID: Locale.Language] = [:]
    /// The page URL each tab was last offered (or translated) for, so a page is offered once.
    private var offeredURL: [UUID: String] = [:]
    private var follow: Timer?
    private weak var card: PromptCard?
    private var hosts: [ObjectIdentifier: NSView] = [:]

    static var isAvailable: Bool { if #available(macOS 15.0, *) { return true } else { return false } }

    /// The language pages are translated into: the first of the user's preferred languages.
    var target: Locale.Language { Locale(identifier: Locale.preferredLanguages.first ?? "en").language }

    // MARK: Page events

    /// A web tab navigated or finished loading.
    func pageChanged(_ tabId: UUID, in browser: BrowserModel, finished: Bool) {
        guard Self.isAvailable, let url = browser.info(tabId)?.url, url.hasPrefix("http") else { return }
        if !finished { return }
        if let lang = translated[tabId] {
            // Still translated: keep translating the pages this tab goes on to, in the same language.
            if offeredURL[tabId] != url { offeredURL[tabId] = url; enqueue(tabId, browser, lang) }
            return
        }
        guard Prefs.shared.offerTranslation, browser.activeTabId == tabId, offeredURL[tabId] != url else { return }
        offeredURL[tabId] = url
        detect(tabId, browser) { [weak self] lang in
            guard let self, let lang, browser.activeTabId == tabId, browser.info(tabId)?.url == url else { return }
            self.offer(tabId, browser, lang)
        }
    }

    /// Translate the active page (menu, command bar, shortcut); when it's already translated, show the original.
    func toggle(_ browser: BrowserModel) {
        guard let id = browser.activeTabId, browser.info(id)?.kind == .web else { NSSound.beep(); return }
        guard Self.isAvailable else { unavailable(); return }
        if translated[id] != nil { showOriginal(id, browser); return }
        detect(id, browser) { [weak self] lang in
            guard let self else { return }
            guard let lang else {
                A11y.announce("This page is already in \(self.name(self.target))")
                NSSound.beep(); return
            }
            self.offeredURL[id] = browser.info(id)?.url
            self.enqueue(id, browser, lang)
        }
    }

    func isTranslated(_ tabId: UUID) -> Bool { translated[tabId] != nil }

    func showOriginal(_ tabId: UUID, _ browser: BrowserModel) {
        translated[tabId] = nil
        browser.host(for: tabId)?.evaluateJS(Self.restoreJS) { _ in }
        A11y.announce("Showing the original page")
    }

    // MARK: Detection and offer

    /// The page's language when it differs from the target and Apple can translate it; nil otherwise.
    private func detect(_ tabId: UUID, _ browser: BrowserModel, _ done: @escaping (Locale.Language?) -> Void) {
        guard #available(macOS 15.0, *), let host = browser.host(for: tabId) else { done(nil); return }
        host.evaluateJS(Self.sampleJS) { [weak self] result in
            guard let self, let data = result?.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let text = obj["text"] as? String, text.count > 40 else { done(nil); return }
            let rec = NLLanguageRecognizer()
            rec.processString(text)
            guard let (dominant, p) = rec.languageHypotheses(withMaximum: 1).first, p > 0.7 else { done(nil); return }
            let source = Locale.Language(identifier: dominant.rawValue)
            guard source.languageCode != self.target.languageCode else { done(nil); return }
            Task { @MainActor in
                let status = await LanguageAvailability().status(from: source, to: self.target)
                done(status == .unsupported ? nil : source)
            }
        }
    }

    private func offer(_ tabId: UUID, _ browser: BrowserModel, _ source: Locale.Language) {
        guard let hostView = browser.hostView else { return }
        card?.dismissCard()
        let c = PromptCard(promptId: "translate", symbol: "character.bubble", title: "Translate this page?",
                           lines: ["This page is in \(name(source)). Translate it to \(name(target)) on this Mac."],
                           primary: "Translate", secondary: "Not Now", timeout: 20) { [weak self] action, _ in
            if action == "accept" { self?.enqueue(tabId, browser, source) }
        }
        hostView.showCard(c)
        card = c
    }

    private func name(_ l: Locale.Language) -> String {
        l.languageCode.flatMap { Locale.current.localizedString(forLanguageCode: $0.identifier) } ?? "another language"
    }

    private func unavailable() {
        let a = NSAlert()
        a.messageText = "Translation needs macOS 15 or later"
        a.informativeText = "Melon translates pages on this Mac with Apple's Translation, which arrived in macOS Sequoia."
        a.runModal()
    }

    // MARK: Translating

    private func enqueue(_ tabId: UUID, _ browser: BrowserModel, _ source: Locale.Language) {
        guard #available(macOS 15.0, *), let window = browser.hostView?.window else { return }
        translated[tabId] = source
        queue.append(Job(tabId: tabId, browser: browser, source: source))
        attachHost(to: window)
        let config = TranslationSession.Configuration(source: source, target: target)
        if var current = configuration as? TranslationSession.Configuration, current.source == config.source, current.target == config.target {
            current.invalidate()   // same languages: run the task again
            configuration = current
        } else {
            configuration = config
        }
        startFollowing()
        Telemetry.shared.track("page_translate", ["source": source.languageCode?.identifier ?? "?"])
    }

    @available(macOS 15.0, *)
    private func attachHost(to window: NSWindow) {
        let key = ObjectIdentifier(window)
        guard hosts[key] == nil, let content = window.contentView else { return }
        let v = NSHostingView(rootView: TranslationHost())
        v.frame = NSRect(x: 0, y: 0, width: 1, height: 1)
        v.alphaValue = 0
        v.setAccessibilityElement(false)
        content.addSubview(v)
        hosts[key] = v
    }

    /// Runs inside `translationTask` with a live session: translate every queued page in the session's languages.
    @available(macOS 15.0, *)
    fileprivate func run(_ session: TranslationSession) async {
        let config = configuration as? TranslationSession.Configuration
        let mine = queue.filter { $0.source.languageCode == config?.source?.languageCode }
        queue.removeAll { j in mine.contains { $0.tabId == j.tabId } }
        do {
            try await session.prepareTranslation()   // the system asks to download the languages if needed
        } catch {
            for j in mine { translated[j.tabId] = nil }
            return
        }
        for job in mine { await translate(job, session) }
    }

    @available(macOS 15.0, *)
    private func translate(_ job: Job, _ session: TranslationSession) async {
        guard let browser = job.browser, let host = browser.host(for: job.tabId), translated[job.tabId] != nil else { return }
        let items = await withCheckedContinuation { (k: CheckedContinuation<[[Any]], Never>) in
            host.evaluateJS(Self.collectJS) { result in
                let obj = result.flatMap { $0.data(using: .utf8) }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                k.resume(returning: obj?["items"] as? [[Any]] ?? [])
            }
        }
        guard !items.isEmpty else { return }
        // In batches, so the top of the page changes first and a long page doesn't wait for its end.
        let batches = stride(from: 0, to: items.count, by: 80).map { Array(items[$0..<min($0 + 80, items.count)]) }
        for batch in batches {
            guard translated[job.tabId] != nil else { return }
            let requests = batch.compactMap { item -> TranslationSession.Request? in
                guard item.count == 2, let i = item[0] as? Int, let text = item[1] as? String else { return nil }
                return TranslationSession.Request(sourceText: text, clientIdentifier: String(i))
            }
            guard let responses = try? await session.translations(from: requests) else { continue }
            let pairs = responses.compactMap { r -> [Any]? in r.clientIdentifier.flatMap(Int.init).map { [$0, r.targetText] } }
            guard let json = try? JSONSerialization.data(withJSONObject: pairs), let s = String(data: json, encoding: .utf8) else { continue }
            host.evaluateJS("window.__melonTrApply&&window.__melonTrApply(\(s));({})") { _ in }
        }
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
                    guard let id = b.activeTabId, let lang = tr.translated[id], tr.queue.isEmpty else { continue }
                    b.host(for: id)?.evaluateJS("({dirty: !!(window.__melonTr && window.__melonTr.dirty)})") { r in
                        guard r?.contains("true") == true else { return }
                        tr.enqueue(id, b, lang)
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

    /// Collect the page's untranslated text nodes as [index, text]; installs the apply/restore helpers and a watcher
    /// that marks the page dirty when it adds text.
    private static let collectJS = """
    (function(){
      var SKIP = {SCRIPT:1, STYLE:1, NOSCRIPT:1, CODE:1, PRE:1, TEXTAREA:1, INPUT:1, SELECT:1, OPTION:1, SVG:1, MATH:1,
                  KBD:1, SAMP:1, VAR:1, TEMPLATE:1, IFRAME:1};
      var st = window.__melonTr;
      if (!st) {
        st = window.__melonTr = {nodes: [], orig: [], dirty: false};
        window.__melonTrApply = function(pairs){
          pairs.forEach(function(p){
            var n = st.nodes[p[0]]; if (!n) return;
            var o = st.orig[p[0]], lead = o.match(/^\\s*/)[0], tail = o.match(/\\s*$/)[0];
            n.__melonTrSet = true; n.nodeValue = lead + p[1] + tail;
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
      var out = [];
      var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {acceptNode: function(n){
        if (n.__melonTrIdx !== undefined) return NodeFilter.FILTER_REJECT;
        var t = n.nodeValue; if (!t || !/\\p{L}/u.test(t)) return NodeFilter.FILTER_REJECT;
        for (var e = n.parentElement; e; e = e.parentElement) {
          if (SKIP[e.tagName] || e.isContentEditable || e.getAttribute('translate') === 'no' || e.classList.contains('notranslate'))
            return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }});
      for (var n; (n = w.nextNode()) && out.length < 4000;) {
        var i = st.nodes.length; n.__melonTrIdx = i; st.nodes.push(n); st.orig.push(n.nodeValue);
        out.push([i, n.nodeValue.trim()]);
      }
      return {items: out};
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

/// The invisible SwiftUI view that holds the translation session for the browser window.
@available(macOS 15.0, *)
private struct TranslationHost: View {
    @ObservedObject private var translator = PageTranslator.shared

    var body: some View {
        Color.clear
            .frame(width: 1, height: 1)
            .translationTask(translator.configuration as? TranslationSession.Configuration) { session in
                await PageTranslator.shared.run(session)
            }
    }
}
