import CryptoKit
import Foundation
import MelonVault
import Synchronization

// The Melon secure session (docs/REMOTE-PROTOCOL.md §1, §3–4), client side: a Noise XX handshake over one WebSocket that
// binds both sides' long-term Ed25519 identities, then an encrypted frame stream (control / rpc / event / stream-*) with
// fragmentation, rekeying and heartbeats. The Swift twin of core/src/secure/session.ts; the wire format is identical.
// The transport (LAN, Quick Tunnel, SSH forward) is never trusted.

// MARK: - Identities, IDs, canonical JSON

public enum MelonSecure {
    public static let protocolVersion = 2
    /// The WebSocket close code a server answers message 1 with when it speaks none of the offered versions.
    public static let versionCloseCode = 4426
    public static let wsPath = "/v2/connect"
    public static let wsSubprotocol = "melon.v2"

    /// `ms2_` + 32 base32 chars of SHA-256("melon-server-id/v1" ‖ edPub). Always recomputed from the key, never trusted
    /// as given. nil when `edPub` isn't base64url.
    public static func serverId(of edPubB64u: String) -> String? {
        guard let raw = B64U.decode(edPubB64u) else { return nil }
        return "ms2_" + String(base32(Noise.sha256(Data("melon-server-id/v1".utf8), raw)).prefix(32))
    }

    /// RFC 4648 alphabet, lowercase, no padding (session.ts `base32`).
    public static func base32(_ data: Data) -> String {
        let alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")
        var bits = 0
        var value: UInt32 = 0
        var out = ""
        for byte in data {
            value = (value << 8) | UInt32(byte)
            bits += 8
            while bits >= 5 {
                out.append(alphabet[Int((value >> UInt32(bits - 5)) & 31)])
                bits -= 5
            }
            value &= (1 << UInt32(bits)) - 1
        }
        if bits > 0 { out.append(alphabet[Int((value << UInt32(5 - bits)) & 31)]) }
        return out
    }

    /// Human-comparable fingerprint: 8 groups of 4 base32 chars of SHA-256(edPub).
    public static func displayFingerprint(_ edPubB64u: String) -> String? {
        guard let raw = B64U.decode(edPubB64u) else { return nil }
        let s = Array(base32(Noise.sha256(raw)).prefix(32))
        return stride(from: 0, to: 32, by: 4).map { String(s[$0..<$0 + 4]) }.joined(separator: "-")
    }

    public enum Role: String, Sendable { case server, device }

    /// `"melon-static/1\n" ‖ role ‖ "\n" ‖ id ‖ "\n" ‖ x25519StaticPub`
    public static func staticCertMessage(role: Role, id: String, staticPub: Data) -> Data {
        Data("melon-static/1\n\(role.rawValue)\n\(id)\n".utf8) + staticPub
    }

    /// `b64u(HMAC-SHA256(inviteSecret, "melon-invite/1\n" ‖ h2 ‖ utf8(edPub b64u)))`
    public static func inviteProof(secret: Data, h2: Data, edPub: String) -> String {
        B64U.encode(Noise.hmac(secret, Data("melon-invite/1\n".utf8), h2, Data(edPub.utf8)))
    }

    public static func prologue(serverId: String) -> Data { Data("melon-secure/2\n\(serverId)".utf8) }

    public static func b64u(_ d: Data) -> String { B64U.encode(d) }
    public static func fromB64u(_ s: String) -> Data? { B64U.decode(s) }

    /// `canon(x)`: JSON with object keys sorted recursively (UTF-16 order, like JS `sort()`), no whitespace, UTF-8, and
    /// strings/numbers formatted exactly as `JSON.stringify` does. `null` members are kept (Node only drops `undefined`,
    /// which is a missing key here).
    public static func canonicalJSON(_ value: JSON) -> String {
        var out = ""
        writeCanon(value, into: &out)
        return out
    }

    private static func writeCanon(_ v: JSON, into out: inout String) {
        switch v {
        case .null: out += "null"
        case .bool(let b): out += b ? "true" : "false"
        case .number(let n): out += jsNumber(n)
        case .string(let s): writeString(s, into: &out)
        case .array(let a):
            out += "["
            for (i, x) in a.enumerated() {
                if i > 0 { out += "," }
                writeCanon(x, into: &out)
            }
            out += "]"
        case .object(let o):
            out += "{"
            for (i, k) in o.keys.sorted(by: { $0.utf16.lexicographicallyPrecedes($1.utf16) }).enumerated() {
                if i > 0 { out += "," }
                writeString(k, into: &out)
                out += ":"
                writeCanon(o[k]!, into: &out)
            }
            out += "}"
        }
    }

    private static func writeString(_ s: String, into out: inout String) {
        out += "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if u.value < 0x20 {
                    out += "\\u" + String(repeating: "0", count: 4 - String(u.value, radix: 16).count) + String(u.value, radix: 16)
                } else {
                    out.unicodeScalars.append(u)
                }
            }
        }
        out += "\""
    }

    /// ECMAScript Number::toString (what JSON.stringify emits), from Swift's shortest round-trip digits.
    static func jsNumber(_ n: Double) -> String {
        guard n.isFinite else { return "null" }
        if n == 0 { return "0" }
        let neg = n < 0
        let desc = "\(abs(n))"
        let parts = desc.split(separator: "e", maxSplits: 1)
        let mantissa = String(parts[0])
        let exp = parts.count > 1 ? Int(parts[1])! : 0
        var digits = Array(mantissa.replacingOccurrences(of: ".", with: ""))
        var intLen = mantissa.firstIndex(of: ".").map { mantissa.distance(from: mantissa.startIndex, to: $0) } ?? mantissa.count
        while digits.first == "0" { digits.removeFirst(); intLen -= 1 }
        while digits.last == "0" { digits.removeLast() }
        let k = digits.count
        let e = intLen + exp // value = 0.d1d2… × 10^e
        let s = String(digits)
        var r: String
        if k <= e && e <= 21 {
            r = s + String(repeating: "0", count: e - k)
        } else if 0 < e && e <= 21 {
            r = String(digits[0..<e]) + "." + String(digits[e...])
        } else if -6 < e && e <= 0 {
            r = "0." + String(repeating: "0", count: -e) + s
        } else {
            let x = e - 1
            let sign = x < 0 ? "-" : "+"
            r = (k == 1 ? s : String(digits[0]) + "." + String(digits[1...])) + "e" + sign + String(abs(x))
        }
        return neg ? "-" + r : r
    }
}

/// A long-term identity able to take part in a session: an Ed25519 identity, the X25519 Noise static it certifies, and
/// (devices) the X25519 encryption key grants are sealed to.
public struct SecureIdentity: Sendable {
    public let role: MelonSecure.Role
    /// Device ID (16 random bytes, b64u) or server ID.
    public let id: String
    public let signing: Curve25519.Signing.PrivateKey
    public let noiseStatic: Curve25519.KeyAgreement.PrivateKey
    public let encryption: Curve25519.KeyAgreement.PrivateKey?
    public var name: String
    public var platform: String

    public init(role: MelonSecure.Role = .device, id: String, signing: Curve25519.Signing.PrivateKey,
                noiseStatic: Curve25519.KeyAgreement.PrivateKey, encryption: Curve25519.KeyAgreement.PrivateKey?,
                name: String, platform: String) {
        self.role = role
        self.id = id
        self.signing = signing
        self.noiseStatic = noiseStatic
        self.encryption = encryption
        self.name = name
        self.platform = platform
    }

    /// A fresh device identity (keys and device ID chosen once; persist the raw representations).
    public static func generateDevice(name: String, platform: String) -> SecureIdentity {
        var id = Data(count: 16)
        id.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
        return SecureIdentity(role: .device, id: B64U.encode(id), signing: .init(), noiseStatic: .init(), encryption: .init(),
                              name: name, platform: platform)
    }

    /// Raw Ed25519 public key, b64u.
    public var edPub: String { B64U.encode(signing.publicKey.rawRepresentation) }
    public var encPub: String? { encryption.map { B64U.encode($0.publicKey.rawRepresentation) } }

    /// Ed25519 signature (b64u) over `message`.
    public func sign(_ message: Data) -> String { B64U.encode((try? signing.signature(for: message)) ?? Data()) }

    /// The static-key certificate binding `noiseStatic` to this identity.
    public var certificate: String {
        sign(MelonSecure.staticCertMessage(role: role, id: id, staticPub: noiseStatic.publicKey.rawRepresentation))
    }
}

// MARK: - Errors

public enum SecureSessionError: Error, Equatable, Sendable {
    case timeout
    case closed(code: Int, reason: String)
    case version(String)
    case wrongServer(String)
    /// The server presented a different identity key than the pinned one: stop and require explicit re-verification.
    case keyChanged(presented: String)
    case badCertificate
    case denied(reason: String)
    case protocolError(String)

    /// The SessionError code session.ts uses.
    public var code: String {
        switch self {
        case .timeout: "timeout"
        case .closed: "closed"
        case .version: "version"
        case .wrongServer: "wrong-server"
        case .keyChanged: "key-changed"
        case .badCertificate: "bad-certificate"
        case .denied: "denied"
        case .protocolError: "protocol"
        }
    }
}

// MARK: - Frames

public struct FrameType: RawRepresentable, Hashable, Sendable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }
    public static let control = FrameType(rawValue: 0x01)
    public static let rpc = FrameType(rawValue: 0x02)
    public static let event = FrameType(rawValue: 0x03)
    public static let streamOpen = FrameType(rawValue: 0x04)
    public static let streamData = FrameType(rawValue: 0x05)
    public static let streamCtl = FrameType(rawValue: 0x06)
}

public struct Frame: Sendable, Equatable {
    public let type: FrameType
    public let channel: UInt32
    public let body: Data

    public init(type: FrameType, channel: UInt32, body: Data) {
        self.type = type
        self.channel = channel
        self.body = body
    }

    public var json: JSON? { try? JSON.parse(body) }

    static let fin: UInt8 = 0x01
    static let headerLen = 6
    /// Largest frame body that fits one Noise message.
    public static let maxBody = Noise.maxMessage - Noise.tagLen - headerLen
    /// Largest reassembled message (fragments) we accept. Larger than what the server accepts from us (16 MB): what it
    /// sends (an agent thread's snapshot, a file) is bounded by the server, and refusing it only made the phone drop the
    /// link, reconnect and ask for the same answer again.
    static let maxAssembled = 64 * 1024 * 1024

    /// `type:u8 ‖ flags:u8 ‖ channel:u32 BE ‖ body`
    static func encode(type: FrameType, flags: UInt8, channel: UInt32, body: Data) -> Data {
        var d = Data([type.rawValue, flags])
        withUnsafeBytes(of: channel.bigEndian) { d.append(contentsOf: $0) }
        return d + body
    }

    static func decode(_ plain: Data) -> (type: FrameType, flags: UInt8, channel: UInt32, body: Data)? {
        let p = Data(plain)
        guard p.count >= headerLen else { return nil }
        let ch = p[2..<6].reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
        return (FrameType(rawValue: p[0]), p[1], ch, p.subdata(in: headerLen..<p.count))
    }
}

// MARK: - The encrypted channel

/// One authenticated session over a WebSocket. Every binary WebSocket message is one Noise transport message. Control
/// frames `rekey` / `ping` / `pong` / `close` are handled here; every other frame (including other control frames) is
/// delivered on `frames`, which finishes when the channel closes.
public actor SecureChannel {
    public struct Options: Sendable {
        /// Rekey after this many messages per direction.
        public var rekeyMessages: Int = 1 << 20
        /// …or after this long.
        public var rekeyInterval: Duration = .seconds(30 * 60)
        /// Send a ping this often (nil = never).
        public var pingInterval: Duration? = .seconds(15)
        /// Close when nothing has arrived for this long.
        public var idleTimeout: Duration = .seconds(45)
        /// Close when bytes handed to the socket but not yet sent exceed this.
        public var maxBuffered: Int = 8 * 1024 * 1024
        public init() {}
    }

    public nonisolated let frames: AsyncStream<Frame>
    /// The Noise handshake hash: unique per session (channel binding).
    public nonisolated let sessionHash: Data
    public let options: Options

    private let continuation: AsyncStream<Frame>.Continuation
    private let task: URLSessionWebSocketTask
    private let tx: CipherState
    private let rx: CipherState
    private var sentSinceRekey = 0
    private var lastRekey = ContinuousClock.now
    private var lastRx = ContinuousClock.now
    private var partial: [String: (parts: [Data], bytes: Int)] = [:]
    private var outstanding = 0
    private var closed = false
    private var closing = false
    private var timers: [Task<Void, Never>] = []
    private var started = false
    /// While set, control frames are queued for `nextControl` instead of `frames` (the handshake's welcome/pending phase).
    private var holdingControl = true
    private var heldControl: [JSON] = []
    private var waiter: (id: Int, cont: CheckedContinuation<JSON, Error>)?
    private var waiterSeq = 0
    public private(set) var closeInfo: (code: Int, reason: String)?
    /// Counters for diagnostics and tests.
    public private(set) var rekeysSent = 0
    public private(set) var rekeysReceived = 0
    public private(set) var pongsReceived = 0
    /// Round trips of this side's pings (the peer echoes the ping's `at`): the last one and a smoothed one (like TCP's
    /// SRTT, 1/8 per sample), in milliseconds. Nil until the first pong.
    public private(set) var lastRttMs: Double?
    public private(set) var smoothedRttMs: Double?

    init(task: URLSessionWebSocketTask, send: CipherState, recv: CipherState, sessionHash: Data, options: Options) {
        self.task = task
        tx = send
        rx = recv
        self.sessionHash = sessionHash
        self.options = options
        (frames, continuation) = AsyncStream.makeStream(of: Frame.self)
    }

    /// A short, non-secret id for logs: the first 12 hex chars of SHA-256(handshake hash).
    public nonisolated var id: String { String(Noise.sha256(sessionHash).hex.prefix(12)) }
    public var isOpen: Bool { !closed }
    /// Bytes handed to the socket and not yet confirmed sent.
    public var buffered: Int { outstanding }
    /// Messages sent with the current send key (rekey policy; for tests).
    public var sendNonce: UInt64 { tx.nonce }

    func start() {
        guard !started else { return }
        started = true
        timers.append(Task { [weak self] in await self?.receiveLoop() })
        if let ping = options.pingInterval {
            timers.append(Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: ping)
                    guard let self, !Task.isCancelled else { return }
                    await self.control(["t": "ping", "at": .number((Date().timeIntervalSince1970 * 1000).rounded())])
                }
            })
        }
        let idle = options.idleTimeout
        let every = min(Duration.seconds(5), idle)
        timers.append(Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: every)
                guard let self, !Task.isCancelled else { return }
                await self.checkIdle()
            }
        })
    }

    private func checkIdle() {
        if ContinuousClock.now - lastRx > options.idleTimeout { close(code: 4408, reason: "idle") }
    }

    // MARK: sending

    /// Sends one message, fragmented into FIN-terminated frames when larger than one Noise message.
    public func send(type: FrameType, channel: UInt32 = 0, body: Data) {
        guard !closed else { return }
        if outstanding > options.maxBuffered {
            // A peer that stopped reading must not grow our memory: drop the session; it reconnects and resumes by sequence.
            close(code: 4409, reason: "send queue full")
            return
        }
        let data = Data(body)
        var off = 0
        repeat {
            let end = min(off + Frame.maxBody, data.count)
            let chunk = data.subdata(in: off..<end)
            off = end
            write(type: type, flags: off >= data.count ? Frame.fin : 0, channel: channel, body: chunk)
        } while off < data.count && !closed
    }

    public func send(type: FrameType, channel: UInt32 = 0, json: JSON) {
        send(type: type, channel: channel, body: Data(MelonSecure.canonicalJSON(json).utf8))
    }

    public func control(_ msg: JSON) { send(type: .control, channel: 0, json: msg) }

    private func write(type: FrameType, flags: UInt8, channel: UInt32, body: Data) {
        guard let ct = try? tx.encryptWithAd(Data(), Frame.encode(type: type, flags: flags, channel: channel, body: body)) else {
            return close(code: 4400, reason: "nonce exhausted")
        }
        wire(ct)
        sentSinceRekey += 1
        if sentSinceRekey >= options.rekeyMessages || ContinuousClock.now - lastRekey > options.rekeyInterval {
            // Tell the peer first (under the old key), then switch.
            let marker = Frame.encode(type: .control, flags: Frame.fin, channel: 0, body: Data(#"{"t":"rekey"}"#.utf8))
            guard let m = try? tx.encryptWithAd(Data(), marker) else { return close(code: 4400, reason: "nonce exhausted") }
            wire(m)
            tx.rekey()
            rekeysSent += 1
            sentSinceRekey = 0
            lastRekey = .now
        }
    }

    private func wire(_ ct: Data, then: (@Sendable () -> Void)? = nil) {
        outstanding += ct.count
        let n = ct.count
        task.send(.data(ct)) { [weak self] err in
            then?()
            Task { await self?.sent(n, failed: err != nil) }
        }
    }

    private func sent(_ n: Int, failed: Bool) {
        outstanding -= n
        if failed && !closed { finish(code: 1006, reason: "socket error") }
    }

    /// Sends `{"t":"close"}` (best effort), closes the WebSocket and ends `frames`.
    public func close(code: Int = 1000, reason: String = "") {
        guard !closed, !closing else { return }
        closing = true
        let wsCode = code < 1000 || code > 4999 ? 1000 : code
        let task = self.task
        let r = Data(String(reason.prefix(120)).utf8)
        let cancel: @Sendable () -> Void = { task.cancel(with: .init(rawValue: wsCode) ?? .normalClosure, reason: r) }
        var farewell: Data?
        if outstanding <= options.maxBuffered {
            let msg: JSON = ["t": "close", "code": .number(Double(code)), "reason": .string(reason)]
            farewell = try? tx.encryptWithAd(Data(), Frame.encode(type: .control, flags: Frame.fin, channel: 0,
                                                                  body: Data(MelonSecure.canonicalJSON(msg).utf8)))
        }
        // Close the socket once the farewell has left (or right away).
        if let farewell { wire(farewell, then: cancel) } else { cancel() }
        finish(code: code, reason: reason, cancelSocket: false)
    }

    // MARK: receiving

    private func receiveLoop() async {
        while !closed {
            do {
                switch try await task.receive() {
                case .data(let d): onWire(d, binary: true)
                case .string: onWire(Data(), binary: false)
                @unknown default: onWire(Data(), binary: false)
                }
            } catch {
                let code = task.closeCode == .invalid ? 1006 : task.closeCode.rawValue
                finish(code: code, reason: task.closeReason.map { String(decoding: $0, as: UTF8.self) } ?? "connection closed")
                return
            }
        }
    }

    private func onWire(_ data: Data, binary: Bool) {
        guard !closed else { return }
        guard binary else { return close(code: 4400, reason: "text frame") }
        // Forged, replayed, reordered or corrupted: the session can't continue (nonces are strictly sequential).
        guard let plain = try? rx.decryptWithAd(Data(), data) else { return close(code: 4400, reason: "bad frame") }
        lastRx = .now
        guard let f = Frame.decode(plain) else { return close(code: 4400, reason: "short frame") }
        var body = f.body
        let key = "\(f.type.rawValue):\(f.channel)"
        if f.flags & Frame.fin == 0 {
            var p = partial[key] ?? ([], 0)
            p.bytes += body.count
            // A sender finishes one message before the next, so only a hostile one holds many open.
            let others = partial.reduce(0) { $1.key == key ? $0 : $0 + $1.value.bytes }
            if p.bytes + others > Frame.maxAssembled || (partial[key] == nil && partial.count >= 8) {
                return close(code: 4413, reason: "message too large")
            }
            p.parts.append(body)
            partial[key] = p
            return
        }
        if let p = partial.removeValue(forKey: key) { body = p.parts.reduce(Data(), +) + body }
        if f.type == .control {
            guard let msg = try? JSON.parse(body), msg.object != nil else { return close(code: 4400, reason: "bad control frame") }
            switch msg["t"]?.string {
            case "rekey":
                rekeysReceived += 1
                return rx.rekey()
            case "ping":
                var pong: JSON = ["t": "pong"]
                if let at = msg["at"] { pong[set: "at"] = at }
                return control(pong)
            case "pong":
                pongsReceived += 1
                if let at = msg["at"]?.number {
                    // `at` was rounded to the millisecond: a very short round trip can come out a fraction below 0.
                    let rtt = max(0, Date().timeIntervalSince1970 * 1000 - at)
                    // A pong for an `at` this side didn't send recently (a clock jump, a peer echoing junk) is ignored.
                    if Date().timeIntervalSince1970 * 1000 - at > -1, rtt < 60_000 {
                        lastRttMs = rtt
                        smoothedRttMs = smoothedRttMs.map { $0 + (rtt - $0) / 8 } ?? rtt
                    }
                }
                return
            case "close":
                return finish(code: msg["code"]?.int ?? 1000, reason: msg["reason"]?.string ?? "")
            default:
                if holdingControl {
                    if let w = waiter {
                        waiter = nil
                        w.cont.resume(returning: msg)
                    } else {
                        heldControl.append(msg)
                    }
                    return
                }
            }
        }
        continuation.yield(Frame(type: f.type, channel: f.channel, body: body))
    }

    /// The next control frame while holding (handshake: welcome / pending / denied).
    func nextControl(timeout: Duration) async throws -> JSON {
        if !heldControl.isEmpty { return heldControl.removeFirst() }
        if let info = closeInfo { throw Self.closeError(info) }
        waiterSeq += 1
        let id = waiterSeq
        return try await withCheckedThrowingContinuation { cont in
            waiter = (id, cont)
            Task { [weak self] in
                try? await Task.sleep(for: timeout)
                await self?.expireWaiter(id)
            }
        }
    }

    private func expireWaiter(_ id: Int) {
        guard let w = waiter, w.id == id else { return }
        waiter = nil
        w.cont.resume(throwing: SecureSessionError.timeout)
    }

    /// Ends the handshake phase: later control frames go to `frames`.
    func releaseControl() {
        holdingControl = false
        for m in heldControl { continuation.yield(Frame(type: .control, channel: 0, body: Data(MelonSecure.canonicalJSON(m).utf8))) }
        heldControl = []
    }

    private static func closeError(_ info: (code: Int, reason: String)) -> SecureSessionError {
        info.reason == "denied" ? .denied(reason: "denied") : .closed(code: info.code, reason: info.reason)
    }

    private func finish(code: Int, reason: String, cancelSocket: Bool = true) {
        guard !closed else { return }
        closed = true
        closeInfo = (code, reason)
        for t in timers { t.cancel() }
        timers = []
        tx.destroy()
        rx.destroy()
        partial = [:]
        if let w = waiter {
            waiter = nil
            w.cont.resume(throwing: Self.closeError((code, reason)))
        }
        if cancelSocket && !closing { task.cancel(with: .goingAway, reason: nil) }
        continuation.finish()
    }
}

// MARK: - Hellos and the client handshake

public struct ServerHello: Sendable, Equatable {
    public let v: Int
    public let serverId: String
    public let edPub: String
    public let cert: String
    public let app: String
    public let name: String?
    public let features: [String]
    public let raw: JSON
}

public struct ClientSession: Sendable {
    public enum Status: String, Sendable { case welcome, pending }
    public let channel: SecureChannel
    public let serverHello: ServerHello
    public let status: Status
    /// The first control frame after the handshake (welcome / pending).
    public let statusMessage: JSON
    /// When pending (invitation): resolves with the welcome once approved, throws `.denied` / `.timeout` otherwise.
    public let approval: Task<JSON, Error>?
}

/// Account access (docs/ACCOUNT-ACCESS.md §3): the account's access key for this server and epoch
/// (`Vault.accountAccessKey`). Its ClientHello proof is bound to the session (`h2`) and this device's key.
public struct SecureAccountProof: Sendable {
    public let epoch: Int
    public let key: Curve25519.Signing.PrivateKey
    public init(epoch: Int, key: Curve25519.Signing.PrivateKey) {
        self.epoch = epoch
        self.key = key
    }

    /// `b64u(Ed25519.sign(accessPriv, "melon-account-access/1\n" ‖ h2 ‖ utf8(edPub b64u)))`
    public func proof(h2: Data, edPub: String) -> String {
        B64U.encode((try? key.signature(for: Vault.accountProofMessage(h2: h2, edPub: edPub))) ?? Data())
    }

    /// The ClientHello `account` member.
    func hello(h2: Data, edPub: String) -> JSON {
        ["epoch": .number(Double(epoch)), "proof": .string(proof(h2: h2, edPub: edPub))]
    }
}

public struct SecureInvite: Sendable {
    public let id: String
    public let secret: Data
    public init(id: String, secret: Data) {
        self.id = id
        self.secret = secret
    }
}

/// Thrown by `receiveHandshakeMessage` on a text frame (session.ts treats it as a Noise failure).
private struct TextFrameDuringHandshake: Error {}

private final class TimeoutFlag: Sendable {
    let fired = Mutex(false)
}

extension MelonSecure {
    /// Runs the initiator side over `task` (resumed here if needed; it should be opened with subprotocol `melon.v2`).
    /// The checks and error codes are session.ts `clientHandshake`'s; on any failure the socket is closed.
    public static func clientHandshake(task: URLSessionWebSocketTask, identity: SecureIdentity, serverId: String,
                                       pinnedEdPub: String? = nil, app: String, invite: SecureInvite? = nil,
                                       account: SecureAccountProof? = nil, resume: JSON? = nil, timeout: Duration = .seconds(15),
                                       options: SecureChannel.Options = .init()) async throws -> ClientSession {
        var channel: SecureChannel?
        do {
            return try await clientHandshakeInner(task: task, identity: identity, serverId: serverId, pinnedEdPub: pinnedEdPub,
                                                  app: app, invite: invite, account: account, resume: resume, timeout: timeout,
                                                  options: options, channelOut: &channel)
        } catch {
            // Never leave a half-open socket behind a refused server: close it so neither side waits out a timeout.
            let code = (error as? SecureSessionError)?.code ?? "handshake"
            if let channel { await channel.close(code: 4400, reason: code) }
            task.cancel(with: .init(rawValue: 4400) ?? .protocolError, reason: Data(code.utf8))
            throw error
        }
    }

    private static func clientHandshakeInner(task: URLSessionWebSocketTask, identity: SecureIdentity, serverId: String,
                                             pinnedEdPub: String?, app: String, invite: SecureInvite?, account: SecureAccountProof?, resume: JSON?,
                                             timeout: Duration, options: SecureChannel.Options,
                                             channelOut: inout SecureChannel?) async throws -> ClientSession {
        if task.state == .suspended { task.resume() }
        let hs = XXHandshake(initiator: true, staticKey: identity.noiseStatic, prologue: prologue(serverId: serverId))
        let m1: JSON = ["v": [.number(Double(protocolVersion))], "app": .string(app)]
        try await sendWS(task, try hs.writeMessage(Data(canonicalJSON(m1).utf8)))

        let shPayload: Data
        do {
            shPayload = try hs.readMessage(try await receiveWS(task, timeout: timeout))
        } catch is NoiseError {
            throw SecureSessionError.wrongServer("the server did not prove it is \(serverId)")
        } catch is TextFrameDuringHandshake {
            throw SecureSessionError.wrongServer("the server did not prove it is \(serverId)")
        } catch SecureSessionError.closed(let code, _) where code == versionCloseCode {
            // The server read message 1 and doesn't speak any version this client offered (session.ts serverHandshake).
            throw SecureSessionError.version("the server doesn't speak protocol \(protocolVersion)")
        }
        guard let sh = try? JSON.parse(shPayload), sh.object != nil else {
            throw SecureSessionError.protocolError("malformed handshake payload")
        }
        let v = sh["v"]?.number
        guard v == Double(protocolVersion) else { throw SecureSessionError.version("server speaks protocol \(v.map { jsNumber($0) } ?? "?")") }
        guard let shServerId = sh["serverId"]?.string, let edPub = sh["edPub"]?.string, let cert = sh["cert"]?.string else {
            throw SecureSessionError.wrongServer("reached a different server")
        }
        guard Self.serverId(of: edPub) == serverId, shServerId == serverId else {
            throw SecureSessionError.wrongServer("reached a different server")
        }
        if let pinnedEdPub, edPub != pinnedEdPub { throw SecureSessionError.keyChanged(presented: edPub) }
        guard let rs = hs.remoteStatic, verify(edPub: edPub, message: staticCertMessage(role: .server, id: shServerId, staticPub: rs),
                                               signature: cert) else {
            throw SecureSessionError.badCertificate
        }
        let hello = ServerHello(v: protocolVersion, serverId: shServerId, edPub: edPub, cert: cert, app: sh["app"]?.string ?? "",
                                name: sh["name"]?.string, features: sh["features"]?.array?.compactMap(\.string) ?? [], raw: sh)

        let h2 = hs.hash
        var ch: [String: JSON] = [
            "deviceId": .string(identity.id), "edPub": .string(identity.edPub), "cert": .string(identity.certificate),
            "name": .string(identity.name), "platform": .string(identity.platform), "app": .string(app),
        ]
        if let encPub = identity.encPub { ch["encPub"] = .string(encPub) }
        if let resume { ch["resume"] = resume }
        if let invite {
            ch["invite"] = ["id": .string(invite.id), "proof": .string(inviteProof(secret: invite.secret, h2: h2, edPub: identity.edPub))]
        }
        if let account { ch["account"] = account.hello(h2: h2, edPub: identity.edPub) }
        try await sendWS(task, try hs.writeMessage(Data(canonicalJSON(.object(ch)).utf8)))
        let r = try hs.finish()

        let channel = SecureChannel(task: task, send: r.send, recv: r.recv, sessionHash: r.handshakeHash, options: options)
        channelOut = channel
        await channel.start()
        let first = try await channel.nextControl(timeout: timeout)
        switch first["t"]?.string {
        case "denied":
            await channel.close(code: 1000, reason: "denied")
            throw SecureSessionError.denied(reason: first["reason"]?.string ?? "denied")
        case "welcome":
            await channel.releaseControl()
            return ClientSession(channel: channel, serverHello: hello, status: .welcome, statusMessage: first, approval: nil)
        case "pending":
            let approval = Task<JSON, Error> {
                let m = try await channel.nextControl(timeout: .seconds(30 * 60))
                if m["t"]?.string == "welcome" {
                    await channel.releaseControl()
                    return m
                }
                await channel.close(code: 1000, reason: "denied")
                throw SecureSessionError.denied(reason: m["reason"]?.string ?? "denied")
            }
            return ClientSession(channel: channel, serverHello: hello, status: .pending, statusMessage: first, approval: approval)
        default:
            throw SecureSessionError.protocolError("unexpected first frame")
        }
    }

    static func verify(edPub: String, message: Data, signature: String) -> Bool {
        guard let raw = B64U.decode(edPub), let pk = try? Curve25519.Signing.PublicKey(rawRepresentation: raw),
              let sig = B64U.decode(signature) else { return false }
        return pk.isValidSignature(sig, for: message)
    }

    private static func sendWS(_ task: URLSessionWebSocketTask, _ data: Data) async throws {
        do { try await task.send(.data(data)) } catch {
            throw SecureSessionError.closed(code: 1006, reason: "connection closed during handshake")
        }
    }

    /// The next WebSocket message (handshake only). On timeout the socket is cancelled, which ends the pending receive.
    private static func receiveWS(_ task: URLSessionWebSocketTask, timeout: Duration) async throws -> Data {
        let flag = TimeoutFlag()
        let timer = Task {
            try await Task.sleep(for: timeout)
            flag.fired.withLock { $0 = true }
            task.cancel(with: .init(rawValue: 4408) ?? .goingAway, reason: nil)
        }
        defer { timer.cancel() }
        let msg: URLSessionWebSocketTask.Message
        do { msg = try await task.receive() } catch {
            if flag.fired.withLock({ $0 }) { throw SecureSessionError.timeout }
            throw SecureSessionError.closed(code: task.closeCode == .invalid ? 1006 : task.closeCode.rawValue,
                                            reason: "connection closed during handshake")
        }
        guard case .data(let d) = msg else { throw TextFrameDuringHandshake() }
        return d
    }
}
