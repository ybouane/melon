import CBridge
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import MelonKit
import Synchronization

/// MelonKit's socket over the app's OkHttp one. Java's callbacks arrive on OkHttp threads, so nothing here may be
/// the MainActor's (this target's default): a MainActor entry point traps when called from one of them.
nonisolated final class HostSocket: MelonSocket, Sendable {
    private struct State {
        var opening: CheckedContinuation<Void, Error>?
        var openResult: Result<Void, Error>?
        var inbox: [MelonSocketMessage] = []
        var waiting: CheckedContinuation<MelonSocketMessage, Error>?
        var closed: (code: Int, reason: String)?
    }

    private static let all = Mutex<(next: Int32, map: [Int32: HostSocket])>((1, [:]))
    private let state = Mutex(State())
    let id: Int32

    private init(id: Int32) { self.id = id }

    static func find(_ id: Int32) -> HostSocket? { all.withLock { $0.map[id] } }

    static func open(url: URL, subprotocols: [String], timeout: Duration) async throws -> any MelonSocket {
        let socket = all.withLock { all in
            let s = HostSocket(id: all.next)
            all.next += 1
            all.map[s.id] = s
            return s
        }
        let ms = Int32(timeout.components.seconds * 1000 + timeout.components.attoseconds / 1_000_000_000_000_000)
        melon_host_socket_open(socket.id, url.absoluteString, subprotocols.first ?? "", ms)
        do {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                    let ready: Result<Void, Error>? = socket.state.withLock { s in
                        if s.openResult == nil { s.opening = c }
                        return s.openResult
                    }
                    if let ready { c.resume(with: ready) }
                }
            } onCancel: {
                socket.shut(code: 1001, reason: nil)
            }
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw error
        }
        return socket
    }

    func opened() { finishOpening(.success(())) }

    func failed(_ message: String) {
        let code: URLError.Code = message.contains("UnknownHost") ? .cannotFindHost : .cannotConnectToHost
        finishOpening(.failure(URLError(code)))
        closed(code: 1006, reason: message)
    }

    private func finishOpening(_ result: Result<Void, Error>) {
        let waiter = state.withLock { s -> CheckedContinuation<Void, Error>? in
            guard s.openResult == nil else { return nil }
            s.openResult = result
            defer { s.opening = nil }
            return s.opening
        }
        waiter?.resume(with: result)
    }

    func received(_ message: MelonSocketMessage) {
        let waiter = state.withLock { s -> CheckedContinuation<MelonSocketMessage, Error>? in
            guard let w = s.waiting else { s.inbox.append(message); return nil }
            s.waiting = nil
            return w
        }
        waiter?.resume(returning: message)
    }

    func closed(code: Int, reason: String) {
        let waiter = state.withLock { s -> CheckedContinuation<MelonSocketMessage, Error>? in
            if s.closed == nil { s.closed = (code, reason) }
            defer { s.waiting = nil }
            return s.waiting
        }
        waiter?.resume(throwing: URLError(.networkConnectionLost))
        finishOpening(.failure(URLError(.networkConnectionLost)))
        _ = Self.all.withLock { $0.map.removeValue(forKey: id) }
    }

    func enqueue(_ data: Data, completion: @escaping @Sendable (Bool) -> Void) {
        let sent = data.withUnsafeBytes { melon_host_socket_send(id, $0.bindMemory(to: UInt8.self).baseAddress, Int32($0.count)) }
        completion(!sent)
    }

    func receiveMessage() async throws -> MelonSocketMessage {
        try await withCheckedThrowingContinuation { c in
            let now: Result<MelonSocketMessage, Error>? = state.withLock { s in
                if !s.inbox.isEmpty { return .success(s.inbox.removeFirst()) }
                if s.closed != nil { return .failure(URLError(.networkConnectionLost)) }
                s.waiting = c
                return nil
            }
            if let now { c.resume(with: now) }
        }
    }

    func shut(code: Int, reason: String?) {
        melon_host_socket_shut(id, Int32(code), reason ?? "")
        closed(code: code, reason: reason ?? "")
    }

    var closedCode: Int? { state.withLock { $0.closed?.code } }
    var closedReason: String? { state.withLock { $0.closed?.reason } }
}

@_cdecl("melon_socket_opened") public nonisolated func socketOpened(_ id: Int32) { HostSocket.find(id)?.opened() }

@_cdecl("melon_socket_failed") public nonisolated func socketFailed(_ id: Int32, _ message: UnsafePointer<CChar>) {
    HostSocket.find(id)?.failed(String(cString: message))
}

@_cdecl("melon_socket_data") public nonisolated func socketData(_ id: Int32, _ bytes: UnsafePointer<UInt8>, _ length: Int32, _ text: Bool) {
    let data = Data(bytes: bytes, count: Int(length))
    HostSocket.find(id)?.received(text ? .text(String(decoding: data, as: UTF8.self)) : .data(data))
}

@_cdecl("melon_socket_closed") public nonisolated func socketClosed(_ id: Int32, _ code: Int32, _ reason: UnsafePointer<CChar>) {
    HostSocket.find(id)?.closed(code: Int(code), reason: String(cString: reason))
}
