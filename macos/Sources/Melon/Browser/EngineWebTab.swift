import AppKit
import WebKit
import SwiftUI

/// A tab rendered by the Chromium engine framework — full `//extensions` MV3.
/// Selected by `TabFactory` only when `EngineBridge.shared.isAvailable`. It drives the engine's
/// `WebContents` view through `MelonEngineProtocol` and translates its chrome-state callbacks into
/// the same `TabInfo` snapshots `WKWebTab` produces, so the UI is engine-agnostic.
@MainActor
final class EngineWebTab: NSObject, WebTabHosting {
    private(set) var info: TabInfo
    var onChange: ((TabInfo) -> Void)?
    var onHover: ((String) -> Void)?
    var onViewChange: (() -> Void)?

    private let engine: MelonEngineProtocol
    private let contentsView: NSView
    /// When this tab shows a Browser-dependent chrome:// page (chrome://settings, …), its content is the
    /// host-Browser WebContents view, not `contentsView`. nil when showing a normal page.
    private var webUIView: NSView?

    var view: NSView { webUIView ?? contentsView }
    func isEngineView(_ other: NSView) -> Bool { other === contentsView }
    var underlyingWebView: WKWebView? { nil }

    /// The profile this tab's WebContents belong to (chrome:// pages opened in this tab use the same one).
    private let profileId: String

    init(id: UUID, spaceId: String?, kind: TabKind, incognito: Bool = false) {
        self.info = TabInfo(id: id, kind: kind, spaceId: spaceId, incognito: incognito)
        // Guaranteed non-nil by the factory's `isAvailable` check.
        self.engine = EngineBridge.shared.engine!
        // Partition by the space's PROFILE (shared cookies/cache/extensions across spaces that share a
        // profileId), falling back to the space id (its own profile) then "default".
        let base = spaceId.flatMap { SpaceProfiles.map[$0] } ?? spaceId ?? "default"
        // Incognito → an off-the-record profile layered over this profile (the engine resolves
        // "incognito:<id>" to base.GetPrimaryOTRProfile); else the persistent profile.
        let profileId = incognito ? "incognito:\(base)" : base
        self.profileId = profileId
        // Tool views (terminal/screenshot/editor/…) are internal, trusted, chromeless views — no
        // extension injection, no Web Store, permissions auto-allow. Fall back to a regular view if the
        // engine predates the internal variant.
        if kind == .tool, let v = engine.makeInternalWebContentsView?(profileId: profileId) {
            self.contentsView = v
        } else {
            self.contentsView = engine.makeWebContentsView(profileId: profileId)
        }
        super.init()
        setPageSpace(spaceId)   // before anything loads: a tool page reads its Space from it
        engine.observe(contentsView) { [weak self] state in
            Task { @MainActor in self?.applyEngineState(state) }
        }
    }

    /// The tab was brought on screen while its page was loading: the view that navigation commits into can be left
    /// blank until the next tab switch, so it is shown again once the load ends. Only then: the one-pixel resize this
    /// takes reaches the page as `resize`, which closes popups it draws in itself (the iCloud Passwords suggestions,
    /// whose iframe loading, or a route change before it, otherwise looked like a page finishing).
    private var shownWhileLoading = false
    func shownInPane() { if info.isLoading { shownWhileLoading = true } }

    /// Shows the page again if it's on screen: the view re-laid-out at its size.

    private func reviveIfOnScreen() {
        guard info.kind == .web, webUIView == nil else { return }
        for delay in [0.05, 0.4] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self else { return }
                let v = self.contentsView
                guard v.window != nil, !v.isHiddenOrHasHiddenAncestor, v.frame.width > 2 else { return }
                let size = v.frame.size
                v.setFrameSize(NSSize(width: size.width + 1, height: size.height))
                v.setFrameSize(size)
                v.needsDisplay = true
            }
        }
    }

    /// The page's context: its tab's Space and the theme (see MelonEngineProtocol.setPageContext). Read by the engine at
    /// each request, so a change applies from the page's next load.
    func setPageSpace(_ spaceId: String?) {
        var o: [String: String] = ["theme": Prefs.shared.resolvedToolTheme, "language": L10n.language]
        if let spaceId { o["spaceId"] = spaceId }
        let json = (try? JSONSerialization.data(withJSONObject: o)).flatMap { String(data: $0, encoding: .utf8) }
        engine.setPageContext?(json, forView: contentsView)
    }

    /// Adopt an EXISTING engine WebContents view — an extension-created tab (chrome.tabs.create) the engine
    /// already built and registered in its `_tabs`. Unlike the normal init we do NOT call
    /// makeWebContentsView: we wrap the view the engine handed us, so the underlying tab and its
    /// chrome.tabs id are preserved (later chrome.tabs.update / onUpdated keep working). Used for the
    /// Little-Melon peek the shell shows for extension-opened tabs.
    init(adopting adoptedView: NSView, id: UUID, spaceId: String?, url: String) {
        self.info = TabInfo(id: id, kind: .web, spaceId: spaceId, incognito: false)
        self.info.url = url
        self.engine = EngineBridge.shared.engine!
        self.contentsView = adoptedView
        self.profileId = spaceId.flatMap { SpaceProfiles.map[$0] } ?? spaceId ?? "default"
        super.init()
        setPageSpace(spaceId)
        engine.observe(contentsView) { [weak self] state in
            Task { @MainActor in self?.applyEngineState(state) }
        }
    }

    func load(_ url: URL)   { exitWebUIIfNeeded(); engine.load(url, in: contentsView); info.url = url.absoluteString; onChange?(info) }
    func loadHTML(_ html: String, baseURL: URL?) { exitWebUIIfNeeded(); engine.loadHTML(html, baseURL: baseURL, in: contentsView) }
    func loadStartPage()    { exitWebUIIfNeeded(); engine.load(BrowserModel.startPage, in: contentsView) }
    func goBack()           { if let v = webUIView { engine.webUIGoBack?(v) } else { engine.goBack(in: contentsView) } }
    func goForward()        { if let v = webUIView { engine.webUIGoForward?(v) } else { engine.goForward(in: contentsView) } }
    func reload()           { if let v = webUIView { engine.webUIReload?(v) } else { engine.reload(in: contentsView) } }
    func reloadBypassingCache() {
        if let v = webUIView { engine.webUIReload?(v) }
        else if let hard = engine.reloadBypassingCache { hard(contentsView) }
        else { engine.reload(in: contentsView) }
    }
    func stop()             { if webUIView == nil { engine.stop(in: contentsView) } }

    /// Render a Browser-dependent chrome:// page IN this tab. The engine hosts its WebContents in the host
    /// Browser (so FindBrowserWithTab resolves) and hands back the view; we swap it in and observe its
    /// state so the tab behaves like any other tab.
    func enterChromeWebUI(_ url: URL) -> Bool {
        guard let v = (engine.makeWebUIView?(url.absoluteString, profileId: profileId) ?? engine.makeWebUIView?(url.absoluteString)) ?? nil else { return false }
        if let old = webUIView, old !== v { engine.closeWebUIView?(old) }
        webUIView = v
        engine.observeWebUI?(v) { [weak self] state in
            Task { @MainActor in self?.applyEngineState(state) }
        }
        info.url = url.absoluteString
        info.title = Self.chromeTitle(for: url)
        info.isLoading = false
        onChange?(info)
        onViewChange?()          // host view re-displays `view` (now the WebUI view)
        return true
    }

    /// Leave in-tab WebUI mode (navigating to a normal page) — release the host-Browser WebContents and
    /// restore the bare content view.
    private func exitWebUIIfNeeded() {
        guard let v = webUIView else { return }
        engine.closeWebUIView?(v)
        webUIView = nil
        onViewChange?()
    }

    /// A friendly tab title for a chrome:// page until the page's own title arrives ("settings" → "Settings").
    private static func chromeTitle(for url: URL) -> String {
        let host = url.host ?? L10n.t("Settings")
        return host.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }

    /// Tear down this tab's WebContents when the tab closes — destroy the content view (removes it from
    /// the host Browser's tab strip / frees a bare internal view) and any in-tab WebUI view. Hops to the
    /// main actor (engine calls must run there); the views stay alive until the hop since they're captured.
    deinit {
        let e = engine
        let cv = contentsView
        let wv = webUIView
        Task { @MainActor in
            if let wv { e.closeWebUIView?(wv) }
            e.destroyWebContentsView?(cv)
        }
    }

    func historyEntries() -> [HistoryNavEntry] {
        if webUIView != nil { return [] }   // in-tab WebUI: its nav is internal; no back/forward menu
        guard let raw = engine.historyEntries?(in: contentsView) else { return [] }
        return raw.compactMap { d in
            guard let title = d["title"] as? String, let url = d["url"] as? String,
                  let offset = d["offset"] as? Int else { return nil }
            return HistoryNavEntry(title: title, url: url, offset: offset)
        }
    }
    func goToHistoryOffset(_ offset: Int) { engine.goToHistoryOffset?(offset, in: contentsView) }
    func restoreHistory(urls: [String], titles: [String], index: Int) -> Bool {
        guard webUIView == nil, let restore = engine.restoreHistoryURLs else { return false }
        let ok = restore(urls, titles, index, contentsView)
        if ok, urls.indices.contains(index) { info.url = urls[index]; onChange?(info) }
        return ok
    }

    func setMuted(_ muted: Bool) { engine.setAudioMuted?(muted, forView: contentsView); info.muted = muted; onChange?(info) }
    var isMuted: Bool { engine.isAudioMuted?(forView: contentsView) ?? info.muted }
    func securityInfo() -> [String: Any] { engine.securityInfo?(forView: contentsView) ?? [:] }
    func canCast() -> Bool { engine.canCast?(view: contentsView) ?? false }
    func castTab() { engine.castTab?(forView: contentsView) }

    private(set) var zoom: Double = 1.0
    func setZoom(_ z: Double) { zoom = z; engine.setZoom(z, in: contentsView) }
    func setIsolatedZoom(_ z: Double) { engine.setIsolatedZoom?(z, in: contentsView) }
    func find(_ text: String, forward: Bool) { engine.find(text, forward: forward, in: contentsView) }
    func clearFind() { engine.clearFind(in: contentsView) }

    func evaluateJS(_ js: String, _ completion: @escaping (String?) -> Void) {
        if engine.runJavaScript?(js, in: contentsView, completionHandler: completion) == nil {
            completion(nil)   // method not present in this framework build
        }
    }

    func evaluateJSWithGesture(_ js: String, _ completion: @escaping (String?) -> Void) {
        if engine.runJavaScriptWithUserGesture?(js, in: contentsView, completionHandler: completion) == nil {
            evaluateJS(js, completion)   // older framework build: best effort without the gesture
        }
    }

    private var candidateTracker = FaviconCandidateTracker()
    private var lastCandidates: NSArray?
    private var lastFaviconSource: String?

    private func applyEngineState(_ s: [String: Any]) {
        if let t = s["title"] as? String { info.title = t }
        if let u = s["url"] as? String { info.url = u }
        if let f = s["favicon"] as? String { info.faviconURL = f.isEmpty ? nil : f }   // "": the new page has no icon (yet)
        // The page's declared icons (sent again when it changes them from script; [] for a new page): ranked here, so
        // every surface fetches the same sharper icon. Only re-ranked when the list (or Chromium's pick) changes.
        if let raw = s["faviconCandidates"] as? NSArray {
            let source = s["faviconSource"] as? String
            if !raw.isEqual(to: lastCandidates as? [Any] ?? []) || lastCandidates == nil || source != lastFaviconSource {
                lastCandidates = raw; lastFaviconSource = source
                let cs = raw.compactMap { ($0 as? [String: Any]).flatMap(FaviconCandidate.init) }
                let ranked = candidateTracker.update(cs, reason: s["faviconCandidatesReason"] as? String, engineSource: source)
                info.faviconCandidates = ranked.isEmpty ? nil : ranked
            }
        }
        if let l = s["isLoading"] as? Bool {
            let finished = info.isLoading && !l
            info.isLoading = l
            if finished, shownWhileLoading { shownWhileLoading = false; reviveIfOnScreen() }
        }
        if let p = s["progress"] as? Double { info.progress = p }
        if let b = s["canGoBack"] as? Bool { info.canGoBack = b }
        if let f = s["canGoForward"] as? Bool { info.canGoForward = f }
        if let a = s["audible"] as? Bool { info.audible = a }
        if let c = s["capturingCamera"] as? Bool { info.capturingCamera = c }
        if let m = s["capturingMic"] as? Bool { info.capturingMic = m }
        if let d = s["capturingScreen"] as? Bool { info.capturingScreen = d }
        if let d = s["tabShare"] as? [String: Any] {
            let share = (d["text"] as? String).map {
                TabShare(text: $0, stop: d["stop"] as? String ?? L10n.t("Stop sharing"), shareHere: d["shareHere"] as? String ?? "")
            }
            if share != info.tabShare { info.tabShare = share; showTabShare(share) }
        }
        var gone = s["rendererGone"] as? String
        // A page Melon unloaded (Memory Saver, memory pressure) ends its renderer normally: that's not a crash, and the
        // tab reloads in place when opened, so it gets neither the reload screen nor an error report.
        if gone == "exited", engine.isViewDiscarded?(contentsView) == true { gone = nil }
        if gone != info.rendererGone {
            info.rendererGone = gone
            showRendererGone(gone)
            // A renderer that exited normally (its pages went away) isn't a fault worth reporting.
            if let gone, gone != "exited" { Diagnostics.shared.record(.renderer, "Page renderer \(gone)", process: "Melon Helper (Renderer)") }
        }
        onChange?(info)
    }

    private var goneView: NSView?
    private var shareBar: NSView?

    /// Chrome's "Sharing … / Share this tab instead" infobar, floating at the top of the page. A native view over the
    /// page isn't part of the tab's picture, so the people watching don't see it.
    private func showTabShare(_ share: TabShare?) {
        shareBar?.removeFromSuperview(); shareBar = nil
        guard let share else { return }
        let bar = NSHostingView(rootView: TabShareBar(
            share: share,
            stop: { [weak self] in guard let self else { return }; self.engine.stopTabShare?(self.contentsView) },
            shareHere: { [weak self] in guard let self else { return }; self.engine.shareThisTabInstead?(self.contentsView) }))
        // Pinned with constraints: a tab in the background may not have its size yet when the bar is made.
        bar.translatesAutoresizingMaskIntoConstraints = false
        bar.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.addSubview(bar)
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: view.topAnchor, constant: 8),
            bar.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            bar.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -16),
        ])
        shareBar = bar
    }

    /// A dead renderer leaves the page blank; say so and offer a reload, over the page, until it loads again.
    private func showRendererGone(_ reason: String?) {
        goneView?.removeFromSuperview(); goneView = nil
        guard let reason else { return }
        let v = NSHostingView(rootView: RendererGoneView(reason: reason) { [weak self] in self?.reload() })
        v.frame = view.bounds; v.autoresizingMask = [.width, .height]
        view.addSubview(v)
        goneView = v
    }
}

/// Shown over a page whose renderer died.
private struct RendererGoneView: View {
    let reason: String
    let reload: () -> Void
    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle").font(.system(size: 26, weight: .light)).foregroundStyle(.secondary)
            Text(reason == "oom" ? L10n.t("This page ran out of memory") : L10n.t("This page stopped working"))
                .font(.system(size: 15, weight: .semibold))
            Text(reason == "oom" ? L10n.t("It used more memory than it was allowed. Reload to try again.") : L10n.t("Reload to try again."))
                .font(.system(size: 12)).foregroundStyle(.secondary)
            Button(L10n.t("Reload"), action: reload).controlSize(.large).keyboardShortcut("r", modifiers: .command)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .windowBackgroundColor))
    }
}
