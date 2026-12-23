import Foundation
import Synchronization
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

// The one WebSocket the secure session runs over. Apple platforms use URLSession's; Android plugs in its own
// (swift-corelibs' WebSocket splits messages there, which breaks the Noise framing) through `MelonPlatform`.

public enum MelonSocketMessage: Sendable {
    case data(Data)
    case text(String)
}

public protocol MelonSocket: AnyObject, Sendable {
    /// Queues the message before returning (the session's messages must leave in order).
    func enqueue(_ data: Data, completion: @escaping @Sendable (_ failed: Bool) -> Void)
    /// Throws once the socket is closed or cancelled.
    func receiveMessage() async throws -> MelonSocketMessage
    func shut(code: Int, reason: String?)
    /// The close code once there is one.
    var closedCode: Int? { get }
    var closedReason: String? { get }
}

/// What a platform without a usable URLSession WebSocket provides. Unset on Apple platforms.
public enum MelonPlatform {
    public typealias SocketOpener = @Sendable (_ url: URL, _ subprotocols: [String], _ timeout: Duration) async throws -> any MelonSocket
    private static let opener = Mutex<SocketOpener?>(nil)

    public static var socketOpener: SocketOpener? {
        get { opener.withLock { $0 } }
        set { opener.withLock { $0 = newValue } }
    }
}

extension URLSessionWebSocketTask: MelonSocket, @retroactive @unchecked Sendable {
    public func enqueue(_ data: Data, completion: @escaping @Sendable (Bool) -> Void) {
        if state == .suspended { resume() }   // a send on a task nobody resumed would wait forever
        send(.data(data)) { completion($0 != nil) }
    }

    public func receiveMessage() async throws -> MelonSocketMessage {
        if state == .suspended { resume() }
        switch try await receive() {
        case .data(let d): return .data(d)
        case .string(let s): return .text(s)
        @unknown default: return .text("")
        }
    }

    public func shut(code: Int, reason: String?) {
        cancel(with: CloseCode(rawValue: code) ?? .normalClosure, reason: reason.map { Data($0.utf8) })
    }

    public var closedCode: Int? { closeCode == .invalid ? nil : closeCode.rawValue }
    public var closedReason: String? { closeReason.map { String(decoding: $0, as: UTF8.self) } }
}
