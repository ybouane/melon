import Foundation

/// Built-in ad and tracker blocking. The engine blocks requests to known ad and tracker domains when a page loads them
/// from another site (Chromium's declarativeNetRequest engine, run by a hidden built-in extension); the Core keeps the
/// domain list fresh (`MELON_ADBLOCK_FILE`). On by default (Settings ▸ Privacy); a site can be exempted from the
/// Site Information panel when blocking breaks it.
@MainActor
final class ContentBlocker: ObservableObject {
    static let shared = ContentBlocker()

    private static let exceptionsKey = "contentBlockerExceptions"
    /// Sites (hosts, without "www.") where nothing is blocked.
    @Published private(set) var exceptions: Set<String>
    private var listDate: Date?
    private var watch: Timer?

    private var listFile: String { ProcessInfo.processInfo.environment["MELON_ADBLOCK_FILE"] ?? "" }

    private init() {
        exceptions = Set(UserDefaults.standard.stringArray(forKey: Self.exceptionsKey) ?? [])
    }

    /// Push the current state to the engine, and re-push whenever the Core rewrites the list.
    func start() {
        apply()
        watch = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { _ in
            MainActor.assumeIsolated {
                let shared = ContentBlocker.shared
                let date = shared.modified()
                if date != shared.listDate { shared.apply() }
            }
        }
    }

    func apply() {
        listDate = modified()
        EngineBridge.shared.engine?.setContentBlocking?(Prefs.shared.blockAds, domainsFile: listFile,
                                                        exceptions: Array(exceptions).flatMap { [$0, "www." + $0] })
    }

    func isBlocking(on host: String) -> Bool { Prefs.shared.blockAds && !exceptions.contains(Self.site(host)) }

    func setBlocking(_ on: Bool, for host: String) {
        let site = Self.site(host)
        guard !site.isEmpty else { return }
        if on { exceptions.remove(site) } else { exceptions.insert(site) }
        UserDefaults.standard.set(Array(exceptions).sorted(), forKey: Self.exceptionsKey)
        apply()
    }

    static func site(_ host: String) -> String {
        let h = host.lowercased()
        return h.hasPrefix("www.") ? String(h.dropFirst(4)) : h
    }

    private func modified() -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: listFile))?[.modificationDate] as? Date
    }
}
