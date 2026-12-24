import CBridge
import Foundation
import Observation

/// The boundary with Kotlin, as JSON:
/// - `action` / `query`: Kotlin calls, Swift does (and answers).
/// - `topic`: state Kotlin watches. It is rebuilt when anything it read changes (Observation) and sent when it differs.
/// - `host` / `ask`: Swift calls Kotlin (the platform: web views, haptics, pickers…).
/// Each feature registers its own names (Features/).
@MainActor
enum Bridge {
    private static var handlers: [String: (Data) async throws -> Data?] = [:]
    private static var builders: [String: (Data) throws -> @MainActor () -> Data] = [:]
    private static var watches: [String: Watch] = [:]
    private static var asks: [Int: CheckedContinuation<Data, Error>] = [:]
    private static var nextAsk = 1

    struct Empty: Codable {}
    struct Failure: LocalizedError {
        var message: String
        var errorDescription: String? { message }
    }

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        // Whole milliseconds: Kotlin reads them as `Long`, and a fraction crashes it.
        e.dateEncodingStrategy = .custom { date, coder in
            var value = coder.singleValueContainer()
            try value.encode(Int64((date.timeIntervalSince1970 * 1000).rounded()))
        }
        return e
    }()
    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .millisecondsSince1970
        return d
    }()

    private static func decode<P: Decodable>(_ data: Data) throws -> P {
        try decoder.decode(P.self, from: data.isEmpty ? Data("{}".utf8) : data)
    }

    // MARK: Registration

    static func action(_ name: String, _ run: @escaping @MainActor () async throws -> Void) {
        register(name) { _ in try await run(); return nil }
    }

    static func action<P: Decodable>(_ name: String, _ run: @escaping @MainActor (P) async throws -> Void) {
        register(name) { try await run(try decode($0)); return nil }
    }

    static func query<R: Encodable>(_ name: String, _ run: @escaping @MainActor () async throws -> R) {
        register(name) { _ in try encoder.encode(try await run()) }
    }

    static func query<P: Decodable, R: Encodable>(_ name: String, _ run: @escaping @MainActor (P) async throws -> R) {
        register(name) { try encoder.encode(try await run(try decode($0))) }
    }

    private static var immediates: [String: (Data) throws -> Data] = [:]

    /// Kotlin asks on the UI thread and has the answer on return: for decisions a platform callback can't wait for (a
    /// navigation's policy, whether a touch is a swipe). No waiting and no calls back into Kotlin.
    static func immediate<P: Decodable, R: Encodable>(_ name: String, _ run: @escaping @MainActor (P) -> R) {
        precondition(immediates[name] == nil, "Bridge: \(name) registered twice")
        immediates[name] = { try encoder.encode(run(try decode($0))) }
    }

    /// Like `immediate`, answering bytes as they are (a terminal frame).
    static func immediateBytes<P: Decodable>(_ name: String, _ run: @escaping @MainActor (P) -> Data) {
        precondition(immediates[name] == nil, "Bridge: \(name) registered twice")
        immediates[name] = { run(try decode($0)) }
    }

    static func answer(_ name: String, _ payload: Data) -> Data? {
        do { return try immediates[name]?(payload) } catch {
            emit(MELON_EVENT_ERROR, name: name, Data(error.localizedDescription.utf8))
            return nil
        }
    }

    private static func register(_ name: String, _ handler: @escaping (Data) async throws -> Data?) {
        precondition(handlers[name] == nil, "Bridge: \(name) registered twice")
        handlers[name] = handler
    }

    static func topic<R: Encodable>(_ name: String, _ build: @escaping @MainActor () -> R) {
        precondition(builders[name] == nil, "Bridge: topic \(name) registered twice")
        builders[name] = { _ in { (try? encoder.encode(build())) ?? Data("null".utf8) } }
    }

    static func topic<P: Decodable, R: Encodable>(_ name: String, _ build: @escaping @MainActor (P) -> R) {
        precondition(builders[name] == nil, "Bridge: topic \(name) registered twice")
        builders[name] = { data in
            let params: P = try decode(data)
            return { (try? encoder.encode(build(params))) ?? Data("null".utf8) }
        }
    }

    // MARK: Calling Kotlin

    static func emit(_ kind: Int, id: Int = 0, name: String, _ data: Data) {
        data.withUnsafeBytes { melon_host_event(Int32(kind), Int32(id), name, $0.bindMemory(to: UInt8.self).baseAddress, Int32($0.count)) }
    }

    /// Fire and forget.
    static func host(_ method: String, _ params: some Encodable = Empty()) {
        emit(MELON_EVENT_HOST, name: method, (try? encoder.encode(params)) ?? Data())
    }

    /// Kotlin answers later (a dialog, a picker, a page script).
    static func ask<R: Decodable>(_ method: String, _ params: some Encodable = Empty()) async throws -> R {
        let id = nextAsk
        nextAsk += 1
        let data: Data = try await withCheckedThrowingContinuation { c in
            asks[id] = c
            emit(MELON_EVENT_HOST, id: id, name: method, (try? encoder.encode(params)) ?? Data())
        }
        return try decoder.decode(R.self, from: data)
    }

    /// Kotlin answers at once, on this thread (values, no UI).
    nonisolated static func sync(_ method: String, _ params: Data = Data()) -> Data? {
        var length: Int32 = 0
        let out = params.withUnsafeBytes { melon_host_sync(method, $0.bindMemory(to: UInt8.self).baseAddress, Int32($0.count), &length) }
        guard let out else { return nil }
        defer { free(out) }
        return Data(bytes: out, count: Int(length))
    }

    /// Bytes for a channel Kotlin listens on (terminal frames, pictures).
    static func binary(_ channel: String, _ data: Data) { emit(MELON_EVENT_BINARY, name: channel, data) }

    // MARK: Commands

    static func receive(kind: Int, id: Int, name: String, payload: Data) {
        switch kind {
        case MELON_COMMAND_CALL:
            guard let handler = handlers[name] else { return fail(id, name, Failure(message: "Unknown call \(name)")) }
            Task {
                do {
                    let result = try await handler(payload)
                    if id != 0 { emit(MELON_EVENT_RESULT, id: id, name: name, result ?? Data("null".utf8)) }
                } catch {
                    fail(id, name, error)
                }
            }
        case MELON_COMMAND_WATCH:
            // `name` is "topic" or "topic|anything": the part after | only tells subscriptions apart.
            let topic = String(name.prefix { $0 != "|" })
            guard watches[name] == nil else { watches[name]?.send(force: true); return }
            guard let make = builders[topic] else { return fail(0, name, Failure(message: "Unknown topic \(topic)")) }
            do {
                let watch = Watch(key: name, build: try make(payload))
                watches[name] = watch
                watch.send(force: true)
            } catch {
                fail(0, name, error)
            }
        case MELON_COMMAND_UNWATCH:
            watches.removeValue(forKey: name)?.cancelled = true
        case MELON_COMMAND_REPLY:
            asks.removeValue(forKey: id)?.resume(returning: payload)
        case MELON_COMMAND_FAIL:
            asks.removeValue(forKey: id)?.resume(throwing: Failure(message: String(decoding: payload, as: UTF8.self)))
        default:
            break
        }
    }

    private static func fail(_ id: Int, _ name: String, _ error: Error) {
        emit(MELON_EVENT_ERROR, id: id, name: name, Data(error.localizedDescription.utf8))
    }

    /// For state Observation can't see (files, UserDefaults): rebuild a topic's subscriptions.
    static func refresh(_ topic: String) {
        for (key, watch) in watches where key == topic || key.hasPrefix(topic + "|") { watch.schedule() }
    }

    @MainActor private final class Watch {
        let key: String
        let build: @MainActor () -> Data
        var last: Data?
        var due = false
        var cancelled = false

        init(key: String, build: @escaping @MainActor () -> Data) {
            self.key = key
            self.build = build
        }

        func send(force: Bool = false) {
            guard !cancelled else { return }
            let data = withObservationTracking { build() } onChange: { [weak self] in
                Task { @MainActor in self?.schedule() }
            }
            if !force && data == last { return }
            last = data
            Bridge.emit(MELON_EVENT_STATE, name: key, data)
        }

        /// At most one rebuild a frame, however fast the state changes.
        func schedule() {
            guard !due, !cancelled else { return }
            due = true
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(16))
                due = false
                send()
            }
        }
    }
}
