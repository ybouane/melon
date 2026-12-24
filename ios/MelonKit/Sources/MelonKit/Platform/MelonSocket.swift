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

/// Small secrets where there is no Keychain (Android: the Keystore). Called from any thread.
public protocol MelonSecureValues: Sendable {
    func value(for account: String) -> Data?
    /// Nil removes it.
    func setValue(_ data: Data?, for account: String)
}

/// A Melon Server's advertisement found on the local network.
public struct MelonNearbyService: Hashable, Sendable {
    /// The TXT record's `v` and `sid` (`NearbyServers`).
    public var version: String
    public var sid: String
    public var host: String
    public var port: UInt16

    public init(version: String, sid: String, host: String, port: UInt16) {
        self.version = version
        self.sid = sid
        self.host = host
        self.port = port
    }
}

/// Looking for `_melon._tcp` where there is no Network framework. `found` gets the whole list each time it changes.
@MainActor
public protocol MelonNearbySearch: AnyObject {
    func start(found: @escaping @MainActor ([MelonNearbyService]) -> Void)
    func stop()
}

/// What a platform without the Apple frameworks provides. All unset on Apple platforms; set before `MelonServices()`.
public enum MelonPlatform {
    public typealias SocketOpener = @Sendable (_ url: URL, _ subprotocols: [String], _ timeout: Duration) async throws -> any MelonSocket
    /// One HTTP request (Melon Cloud, a server's `/v2/hello`), honoring the request's `timeoutInterval`.
    public typealias HTTPSender = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    /// A signed-in WebSocket upgrade with the request's headers (Melon Cloud's live socket), open when it returns.
    public typealias LiveSocketOpener = @Sendable (URLRequest) async throws -> any MelonSocket

    private struct Hooks: Sendable {
        var socketOpener: SocketOpener?
        var httpSender: HTTPSender?
        var liveSocketOpener: LiveSocketOpener?
        var secureValues: (any MelonSecureValues)?
        var deviceName: String?
    }

    private static let hooks = Mutex(Hooks())

    public static var socketOpener: SocketOpener? {
        get { hooks.withLock { $0.socketOpener } }
        set { hooks.withLock { $0.socketOpener = newValue } }
    }

    public static var httpSender: HTTPSender? {
        get { hooks.withLock { $0.httpSender } }
        set { hooks.withLock { $0.httpSender = newValue } }
    }

    public static var liveSocketOpener: LiveSocketOpener? {
        get { hooks.withLock { $0.liveSocketOpener } }
        set { hooks.withLock { $0.liveSocketOpener = newValue } }
    }

    public static var secureValues: (any MelonSecureValues)? {
        get { hooks.withLock { $0.secureValues } }
        set { hooks.withLock { $0.secureValues = newValue } }
    }

    /// The name this device pairs and signs in with.
    public static var deviceName: String? {
        get { hooks.withLock { $0.deviceName } }
        set { hooks.withLock { $0.deviceName = newValue } }
    }

    @MainActor public static var nearbySearch: (any MelonNearbySearch)?

    /// What this device calls itself to servers and Melon Cloud.
    public static var name: String {
        #if os(Android)
        "android"
        #else
        "ios"
        #endif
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
