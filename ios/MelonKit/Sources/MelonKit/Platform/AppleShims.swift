import Foundation
import Synchronization

// Stand-ins for the few Apple-only types the kit names, where those frameworks don't exist (Android).

#if !canImport(Network)
struct NWPath: Sendable {
    enum Status: Sendable { case satisfied, unsatisfied }
    var status: Status
}

/// Reports what the app says: it follows the system's connectivity and calls `MelonPlatform.networkChanged`.
final class NWPathMonitor: @unchecked Sendable {
    var pathUpdateHandler: (@Sendable (NWPath) -> Void)?

    private struct Shared: Sendable {
        struct Weak: Sendable { weak var monitor: NWPathMonitor? }
        var monitors: [Weak] = []
        var last: NWPath.Status?
    }

    private static let shared = Mutex(Shared())

    func start(queue: DispatchQueue) {
        let last = Self.shared.withLock { s in
            s.monitors.append(.init(monitor: self))
            return s.last
        }
        if let last { pathUpdateHandler?(NWPath(status: last)) }
    }

    func cancel() { Self.shared.withLock { s in s.monitors.removeAll { $0.monitor === self || $0.monitor == nil } } }

    fileprivate static func report(_ status: NWPath.Status) {
        let monitors = shared.withLock { s in
            s.last = status
            return s.monitors.compactMap(\.monitor)
        }
        for m in monitors { m.pathUpdateHandler?(NWPath(status: status)) }
    }
}

public extension MelonPlatform {
    /// The default network changed (another one took over, or there is none).
    static func networkChanged(online: Bool) { NWPathMonitor.report(online ? .satisfied : .unsatisfied) }
}
#endif

#if !canImport(os)
import Android

enum LogPrivacy { case `public`, `private` }

/// `os.Logger`'s shape, over logcat.
struct Logger: Sendable {
    struct Message: ExpressibleByStringInterpolation {
        struct StringInterpolation: StringInterpolationProtocol {
            var text = ""
            init(literalCapacity: Int, interpolationCount: Int) {}
            mutating func appendLiteral(_ literal: String) { text += literal }
            mutating func appendInterpolation<T>(_ value: T, privacy: LogPrivacy = .private) { text += "\(value)" }
        }
        var text: String
        init(stringLiteral value: String) { text = value }
        init(stringInterpolation: StringInterpolation) { text = stringInterpolation.text }
    }

    let category: String
    init(subsystem: String, category: String) { self.category = category }

    private func write(_ priority: android_LogPriority, _ message: Message) {
        _ = __android_log_write(Int32(priority.rawValue), "Melon." + category, message.text)
    }

    func info(_ m: Message) { write(ANDROID_LOG_INFO, m) }
    func warning(_ m: Message) { write(ANDROID_LOG_WARN, m) }
    func error(_ m: Message) { write(ANDROID_LOG_ERROR, m) }
}
#endif
