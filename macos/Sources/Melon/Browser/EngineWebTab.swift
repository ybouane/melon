import AppKit

/// A tab rendered by the Chromium engine framework (PLAN.md §2.1) — full `//extensions` MV3.
/// Selected by `TabFactory` only when `EngineBridge.shared.isAvailable`. It drives the engine's
/// `WebContents` view through `MelonEngineProtocol` and translates its chrome-state callbacks into
/// the same `TabInfo` snapshots `WKWebTab` produces, so the UI is engine-agnostic.
@MainActor
final class EngineWebTab: NSObject, WebTabHosting {
    private(set) var info: TabInfo
    var onChange: ((TabInfo) -> Void)?

    private let engine: MelonEngineProtocol
    private let contentsView: NSView

    var view: NSView { contentsView }

    init(id: UUID, spaceId: String?, kind: TabKind) {
        self.info = TabInfo(id: id, kind: kind, spaceId: spaceId)
        // Guaranteed non-nil by the factory's `isAvailable` check.
        self.engine = EngineBridge.shared.engine!
        self.contentsView = engine.makeWebContentsView(profileId: spaceId ?? "default")
        super.init()
        engine.observe(contentsView) { [weak self] state in
            Task { @MainActor in self?.applyEngineState(state) }
        }
    }

    func load(_ url: URL)   { engine.load(url, in: contentsView); info.url = url.absoluteString; onChange?(info) }
    func loadStartPage()    { engine.load(BrowserModel.startPage, in: contentsView) }
    func goBack()           { engine.goBack(in: contentsView) }
    func goForward()        { engine.goForward(in: contentsView) }
    func reload()           { engine.reload(in: contentsView) }
    func stop()             { engine.stop(in: contentsView) }

    private func applyEngineState(_ s: [String: Any]) {
        if let t = s["title"] as? String { info.title = t }
        if let u = s["url"] as? String { info.url = u }
        if let f = s["favicon"] as? String { info.faviconURL = f }
        if let l = s["isLoading"] as? Bool { info.isLoading = l }
        if let p = s["progress"] as? Double { info.progress = p }
        if let b = s["canGoBack"] as? Bool { info.canGoBack = b }
        if let f = s["canGoForward"] as? Bool { info.canGoForward = f }
        onChange?(info)
    }
}
