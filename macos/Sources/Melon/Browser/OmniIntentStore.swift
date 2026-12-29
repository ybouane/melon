import Foundation

/// The omnibar's learning, on disk: every navigation the user asked for (or followed a link to), apart from browsing
/// history. Local only, never synced or sent anywhere; nothing is kept for private windows (callers don't record
/// them); and it follows history deletion (`forget`, `clear`).
final class OmniIntentStore {
    static let shared = OmniIntentStore()

    private let lock = NSLock()
    private var events: [IntentEvent] = []
    private let file: URL
    private let config: OmniIntentConfig
    private var saveScheduled = false
    /// Tests turn this off to read what was recorded without waiting for the write.
    var writesToDisk = true

    init(file: URL? = nil, config: OmniIntentConfig = .standard) {
        self.file = file ?? AppPaths.support.appendingPathComponent("omnibox-intent.json")
        self.config = config
        if let data = try? Data(contentsOf: self.file),
           let list = Log.attempt("decode \(self.file.lastPathComponent)", { try JSONDecoder().decode([IntentEvent].self, from: data) }) {
            events = list
        }
    }

    /// Counts a navigation. Searches (no page) and addresses that aren't web pages aren't recorded.
    func record(input: String, url: String, source: IntentSource, space: String?, profile: String? = nil,
                now: Double = Date().timeIntervalSince1970) {
        guard let u = URL(string: url), u.scheme == "http" || u.scheme == "https" else { return }
        let host = OmniRanking.host(url)
        guard !host.isEmpty else { return }
        let e = IntentEvent(input: source == .link ? "" : OmniIntentSnapshot.normalizeInput(input), url: url, host: host,
                            time: now, space: space, source: source, profile: profile)
        lock.lock()
        // The same link followed twice in a row is one click, not two (a page that re-reports itself).
        if source == .link, let last = events.last, last.source == .link, last.url == url, last.profile == profile, now - last.time < 5 { lock.unlock(); return }
        events.append(e)
        trim(now: now)
        lock.unlock()
        scheduleSave()
    }

    /// What the bar ranks with: the decayed scores as of `now`, in `space`, from what was learned in `profile`.
    func snapshot(space: String?, profile: String? = nil, spaceProfile: (String) -> String = { $0 },
                  now: Double = Date().timeIntervalSince1970) -> OmniIntentSnapshot {
        lock.lock(); let list = events; lock.unlock()
        return OmniIntentSnapshot(events: list.filter { $0.belongs(to: profile, spaceProfile: spaceProfile) },
                                  space: space, now: now, config: config)
    }

    var count: Int { lock.lock(); defer { lock.unlock() }; return events.count }

    /// History for these pages was deleted: what was learned about them goes too.
    func forget(urls: [String], profile: String? = nil, spaceProfile: (String) -> String = { $0 }) {
        let keys = Set(urls.map(OmniRanking.pageKey))
        guard !keys.isEmpty else { return }
        lock.lock()
        events.removeAll { $0.belongs(to: profile, spaceProfile: spaceProfile) && keys.contains(OmniRanking.pageKey($0.url)) }
        lock.unlock()
        scheduleSave()
    }

    /// History was cleared: everything learned (in that profile) goes.
    func clear(profile: String? = nil, spaceProfile: (String) -> String = { $0 }) {
        lock.lock(); events.removeAll { $0.belongs(to: profile, spaceProfile: spaceProfile) }; lock.unlock()
        scheduleSave()
    }

    /// Old events go; past the cap the weak ones (link clicks) go first, then the oldest.
    private func trim(now: Double) {
        let cutoff = now - config.retentionDays * 86_400
        if let first = events.first, first.time < cutoff { events.removeAll { $0.time < cutoff } }
        guard events.count > config.maxEvents else { return }
        var excess = events.count - config.maxEvents
        events.removeAll { e in
            guard excess > 0, e.source == .link else { return false }
            excess -= 1; return true
        }
        if excess > 0 { events.removeFirst(excess) }
    }

    private func scheduleSave() {
        guard writesToDisk else { return }
        lock.lock()
        if saveScheduled { lock.unlock(); return }
        saveScheduled = true
        lock.unlock()
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1) { [self] in
            lock.lock(); saveScheduled = false; let list = events; lock.unlock()
            Log.attempt("save \(file.lastPathComponent)") { try JSONEncoder().encode(list).write(to: file, options: .atomic) }
        }
    }

    /// Writes now (quit).
    func flush() {
        guard writesToDisk else { return }
        lock.lock(); let list = events; lock.unlock()
        Log.attempt("save \(file.lastPathComponent)") { try JSONEncoder().encode(list).write(to: file, options: .atomic) }
    }
}
