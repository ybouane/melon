import AppKit
import Dispatch

/// Keeps Melon from filling the Mac's memory (13 GB on a 16 GB Mac, which then fell over; a Mac
/// slowed to a crawl). Chrome's Memory Saver only unloads a tab after hours out of sight, so a long day of tabs across
/// Spaces stayed loaded. Here:
///   • when macOS says memory is getting short, hidden pages are unloaded at once, least recently used first (a warning
///     keeps the few most recent; critical keeps none);
///   • every few minutes, a page out of sight for an hour is unloaded once more than a handful are loaded.
/// An unloaded page keeps its place, title and history and reloads where it was when it's opened (Chrome's discard).
/// Never unloaded: a page on screen, or one the engine gives a reason to keep (sound, camera, microphone or screen,
/// typed input, a submitted form's result, an unload warning, a download, a live connection, Picture in Picture,
/// DevTools…: melon_tab_awake.h).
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
        let n = unload(Array(list.dropFirst(critical ? 0 : Self.keptOnWarning)), .pressure)
        NSLog("[Melon] memory: %@, unloaded %d of %d hidden pages", reason, n, list.count)
    }

    private func unloadIdle() {
        let list = candidates()
        let cutoff = Date().addingTimeInterval(-Self.idleMinutes * 60)
        let idle = list.dropFirst(Self.keptLoaded).filter { $0.tab.lastActiveAt < cutoff }
        let n = unload(Array(idle), .idle)
        if n > 0 { NSLog("[Melon] memory: unloaded %d pages unused for an hour (%d hidden were loaded)", n, list.count) }
    }

    private func unload(_ list: [(model: BrowserModel, tab: TabInfo)], _ trigger: UnloadTrigger) -> Int {
        list.reduce(0) { $0 + ($1.model.unloadPage($1.tab.id, trigger) ? 1 : 0) }
    }
}

/// What an unload is for (melon::UnloadTrigger).
enum UnloadTrigger: Int { case idle = 0, pressure, user }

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
    func unloadPage(_ id: UUID, _ trigger: UnloadTrigger) -> Bool {
        guard let h = lifecycleHost(id), let engine = EngineBridge.shared.engine else { return false }
        return engine.unloadView?(h.view, trigger: trigger.rawValue) == true
    }

    /// Why this tab's page is loaded and would stay so, in words; empty when it can be hibernated.
    func awakeReasons(_ id: UUID) -> [String] {
        if paneOrder.contains(id) || activeTabId == id { return [L10n.t("It's on screen")] }
        guard let h = lifecycleHost(id), let engine = EngineBridge.shared.engine else { return [] }
        return engine.awakeReasons?(forView: h.view, trigger: UnloadTrigger.user.rawValue) ?? []
    }

    func isHibernated(_ id: UUID) -> Bool {
        guard let h = lifecycleHost(id) else { return true }
        return EngineBridge.shared.engine?.isViewDiscarded?(h.view) == true
    }

    /// Hibernate Tab: unload it now, or say what keeps it awake.
    func hibernatePage(_ id: UUID) {
        let reasons = awakeReasons(id)
        if reasons.isEmpty, unloadPage(id, .user) { return }
        showAwake(id, reasons.isEmpty ? [L10n.t("Melon couldn't unload it")] : reasons, title: L10n.t("This tab is staying awake"))
    }

    /// Hibernate Other Tabs: every other web page of the Space that nothing keeps awake.
    func hibernateOtherPages(_ id: UUID) {
        for t in visibleTabs where t.id != id && t.kind == .web && !isHibernated(t.id) && awakeReasons(t.id).isEmpty {
            _ = unloadPage(t.id, .user)
        }
    }

    func explainAwake(_ id: UUID) {
        if isHibernated(id) { return showAwake(id, [L10n.t("It reloads when you open it")], title: L10n.t("This tab is hibernated")) }
        let reasons = awakeReasons(id)
        showAwake(id, reasons.isEmpty ? [L10n.t("Nothing is keeping it: Melon may unload it when it needs memory")] : reasons,
                  title: reasons.isEmpty ? L10n.t("This tab can be hibernated") : L10n.t("Why this tab is awake"))
    }

    private func showAwake(_ id: UUID, _ reasons: [String], title: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = reasons.map { "• " + $0 }.joined(separator: "\n")
        a.addButton(withTitle: L10n.t("OK"))
        a.runModal()
    }
}
