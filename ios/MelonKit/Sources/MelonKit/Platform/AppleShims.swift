import Foundation

// Stand-ins for the few Apple-only types the kit names, where those frameworks don't exist (Android).

#if !canImport(Network)
struct NWPath: Sendable {
    enum Status: Sendable { case satisfied, unsatisfied }
    var status: Status
}

/// Never reports: the Android app tells the kit about network changes itself.
final class NWPathMonitor: @unchecked Sendable {
    var pathUpdateHandler: (@Sendable (NWPath) -> Void)?
    func start(queue: DispatchQueue) {}
    func cancel() {}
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
