import AppKit
import Dispatch

/// Keeps Melon from filling the Mac's memory (13 GB on a 16 GB Mac, which then fell over; a Mac
/// slowed to a crawl). Chrome's Memory Saver only unloads a tab after hours out of sight, so a long day of tabs across
/// Spaces stayed loaded. Here:
///   • when macOS says memory is getting short, hidden pages are unloaded at once, least recently used first (a warning
///     keeps the few most recent; critical keeps none);
///   • every few minutes, a page out of sight for an hour is unloaded once more than a handful are loaded.
/// An unloaded page keeps its place, title and history and reloads where it was when it's opened (Chrome's discard).
/// Never unloaded: a page on screen, one playing sound, using the camera, microphone or screen, or still loading.
@MainActor
final class MemoryRelief {
    static let shared = MemoryRelief()

    private struct Weak { weak var model: BrowserModel? }
    private var models: [Weak] = []
    private var source: DispatchSourceMemoryPressure?
    private var timer: Timer?

    /// Loaded hidden pages kept on a memory warning, and before an idle one is unloaded.
    static let keptOnWarning = 4
    static let keptLoaded = 8
    static let idleMinutes: Double = 60

    func attach(_ model: BrowserModel) {
        models.removeAll { $0.model == nil || $0.model === model }
        models.append(Weak(model: model))
        start()
    }

    private func start() {
        guard source == nil else { return }
        let s = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .main)
        s.setEventHandler { [weak self] in
            let critical = s.data.contains(.critical)
            MainActor.assumeIsolated { self?.relieve(critical: critical, reason: critical ? "memory critical" : "memory warning") }
        }
        s.resume()
        source = s
        timer = Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.unloadIdle() }
        }
    }

    /// Hidden pages that may be unloaded, across every window, most recently used first.
    private func candidates() -> [(model: BrowserModel, tab: TabInfo)] {
        var out: [(model: BrowserModel, tab: TabInfo)] = []
        for w in models { if let m = w.model { out += m.unloadableTabs().map { (m, $0) } } }
        return out.sorted { $0.tab.lastActiveAt > $1.tab.lastActiveAt }
    }

    func relieve(critical: Bool, reason: String) {
        let list = candidates()
        let n = unload(Array(list.dropFirst(critical ? 0 : Self.keptOnWarning)))
        NSLog("[Melon] memory: %@, unloaded %d of %d hidden pages", reason, n, list.count)
    }

    private func unloadIdle() {
        let list = candidates()
        let cutoff = Date().addingTimeInterval(-Self.idleMinutes * 60)
        let idle = list.dropFirst(Self.keptLoaded).filter { $0.tab.lastActiveAt < cutoff }
        let n = unload(Array(idle))
        if n > 0 { NSLog("[Melon] memory: unloaded %d pages unused for an hour (%d hidden were loaded)", n, list.count) }
    }

    private func unload(_ list: [(model: BrowserModel, tab: TabInfo)]) -> Int {
        list.reduce(0) { $0 + ($1.model.unloadPage($1.tab.id) ? 1 : 0) }
    }
}

extension BrowserModel {
    /// Loaded web pages out of sight that may be unloaded (see MemoryRelief).
    func unloadableTabs() -> [TabInfo] {
        let shown = Set(paneOrder).union(activeTabId.map { [$0] } ?? [])
        let engine = EngineBridge.shared.engine
        return tabs.filter { t in
            guard t.kind == .web, !shown.contains(t.id), !t.audible, !t.isCapturing, !t.isLoading,
                  let h = lifecycleHost(t.id) else { return false }
            return engine?.isViewDiscarded?(h.view) != true
        }
    }

    /// Unload one hidden page through Chrome's discard (it reloads in place when opened). Whether it was unloaded.
    func unloadPage(_ id: UUID) -> Bool {
        guard let h = lifecycleHost(id), let engine = EngineBridge.shared.engine else { return false }
        return engine.discardView?(h.view) == true
    }
}
