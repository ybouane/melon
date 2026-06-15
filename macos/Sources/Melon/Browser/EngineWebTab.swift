import AppKit
import WebKit

/// A tab rendered by the Chromium engine framework (PLAN.md §2.1) — full `//extensions` MV3.
/// Selected by `TabFactory` only when `EngineBridge.shared.isAvailable`. It drives the engine's
/// `WebContents` view through `MelonEngineProtocol` and translates its chrome-state callbacks into
/// the same `TabInfo` snapshots `WKWebTab` produces, so the UI is engine-agnostic.
@MainActor
final class EngineWebTab: NSObject, WebTabHosting {
    private(set) var info: TabInfo
    var onChange: ((TabInfo) -> Void)?
    var onHover: ((String) -> Void)?

    private let engine: MelonEngineProtocol
    private let contentsView: NSView

    var view: NSView { contentsView }
    var underlyingWebView: WKWebView? { nil }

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
        // Tool views (terminal/screenshot/editor/…) are internal, trusted, chromeless views — no
        // extension injection, no Web Store, permissions auto-allow. Fall back to a regular view if the
        // engine predates the internal variant.
        if kind == .tool, let v = engine.makeInternalWebContentsView?(profileId: profileId) {
            self.contentsView = v
        } else {
            self.contentsView = engine.makeWebContentsView(profileId: profileId)
        }
        super.init()
        engine.observe(contentsView) { [weak self] state in
            Task { @MainActor in self?.applyEngineState(state) }
        }
    }

    func load(_ url: URL)   { engine.load(url, in: contentsView); info.url = url.absoluteString; onChange?(info) }
    func loadHTML(_ html: String, baseURL: URL?) { engine.loadHTML(html, baseURL: baseURL, in: contentsView) }
    func loadStartPage()    { engine.load(BrowserModel.startPage, in: contentsView) }
    func goBack()           { engine.goBack(in: contentsView) }
    func goForward()        { engine.goForward(in: contentsView) }
    func reload()           { engine.reload(in: contentsView) }
    func stop()             { engine.stop(in: contentsView) }

    func historyEntries() -> [HistoryNavEntry] {
        guard let raw = engine.historyEntries?(in: contentsView) else { return [] }
        return raw.compactMap { d in
            guard let title = d["title"] as? String, let url = d["url"] as? String,
                  let offset = d["offset"] as? Int else { return nil }
            return HistoryNavEntry(title: title, url: url, offset: offset)
        }
    }
    func goToHistoryOffset(_ offset: Int) { engine.goToHistoryOffset?(offset, in: contentsView) }

    func setMuted(_ muted: Bool) { engine.setAudioMuted?(muted, forView: contentsView); info.muted = muted; onChange?(info) }
    var isMuted: Bool { engine.isAudioMuted?(forView: contentsView) ?? info.muted }
    func securityInfo() -> [String: Any] { engine.securityInfo?(forView: contentsView) ?? [:] }
    func canCast() -> Bool { engine.canCast?(view: contentsView) ?? false }
    func castTab() { engine.castTab?(forView: contentsView) }

    private(set) var zoom: Double = 1.0
    func setZoom(_ z: Double) { zoom = z; engine.setZoom(z, in: contentsView) }
    func find(_ text: String, forward: Bool) { engine.find(text, forward: forward, in: contentsView) }
    func clearFind() { engine.clearFind(in: contentsView) }

    func evaluateJS(_ js: String, _ completion: @escaping (String?) -> Void) {
        if engine.runJavaScript?(js, in: contentsView, completionHandler: completion) == nil {
            completion(nil)   // method not present in this framework build
        }
    }

    private func applyEngineState(_ s: [String: Any]) {
        if let t = s["title"] as? String { info.title = t }
        if let u = s["url"] as? String { info.url = u }
        if let f = s["favicon"] as? String { info.faviconURL = f }
        if let l = s["isLoading"] as? Bool { info.isLoading = l }
        if let p = s["progress"] as? Double { info.progress = p }
        if let b = s["canGoBack"] as? Bool { info.canGoBack = b }
        if let f = s["canGoForward"] as? Bool { info.canGoForward = f }
        if let a = s["audible"] as? Bool { info.audible = a }
        onChange?(info)
    }
}
