#if canImport(Network)
import Foundation
import Network

/// One video or audio file served over HTTP while it is being AirPlayed: the TV plays an address, so it can't read a
/// stream that only the app can (`AVAssetResourceLoader`). The address holds a random token, only that one path answers,
/// and `stop` closes everything.
public final class MediaServer: @unchecked Sendable {
    public typealias Read = @Sendable (_ offset: Int64, _ length: Int) async throws -> Data

    private let size: Int64
    private let contentType: String
    private let path: String
    private let read: Read
    private let listener: NWListener
    private let queue = DispatchQueue(label: "melon.media-server")
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    private static let chunk = 256 * 1024

    /// `loopbackOnly` listens to this device alone (tests: a Mac's firewall asks about anything listening to the network).
    public init(name: String, size: Int64, contentType: String, loopbackOnly: Bool = false, read: @escaping Read) throws {
        self.size = size
        self.contentType = contentType
        self.read = read
        let token = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let ext = (name as NSString).pathExtension.filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        path = "/\(token)/media" + (ext.isEmpty ? "" : ".\(ext)")
        let parameters = NWParameters.tcp
        if loopbackOnly { parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any) }
        listener = try NWListener(using: parameters)
    }

    /// Starts listening and returns the file's address at `host` (this device's address on the network).
    public func start(host: String) async throws -> URL {
        listener.newConnectionHandler = { [weak self] c in self?.accept(c) }
        let port: UInt16 = try await withCheckedThrowingContinuation { done in
            let once = Once()
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: if once.first() { done.resume(returning: listener.port?.rawValue ?? 0) }
                case .failed(let e): if once.first() { done.resume(throwing: e) }
                case .cancelled: if once.first() { done.resume(throwing: CancellationError()) }
                default: break
                }
            }
            listener.start(queue: queue)
        }
        guard let url = URL(string: "http://\(host):\(port)\(path)") else { throw URLError(.badURL) }
        return url
    }

    public func stop() {
        queue.async { [self] in
            listener.cancel()
            connections.values.forEach { $0.cancel() }
            connections.removeAll()
        }
    }

    /// This device's IPv4 address on Wi-Fi or Ethernet, which a TV on the same network can reach.
    public static func localAddress() -> String? {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0 else { return nil }
        defer { freeifaddrs(list) }
        var found: [String: String] = [:]
        for p in sequence(first: list, next: { $0?.pointee.ifa_next }) {
            guard let p, let a = p.pointee.ifa_addr, a.pointee.sa_family == UInt8(AF_INET) else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(a, socklen_t(a.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            found[String(cString: p.pointee.ifa_name)] = String(decoding: host.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
        }
        // en0 is Wi-Fi on a phone; another en* is Ethernet; bridge100 is the phone's own hotspot.
        return found["en0"] ?? found.filter { $0.key.hasPrefix("en") && !$0.value.hasPrefix("169.254.") }.values.first ?? found["bridge100"]
    }

    private func accept(_ c: NWConnection) {
        connections[ObjectIdentifier(c)] = c
        c.stateUpdateHandler = { [weak self, weak c] state in
            guard let self, let c else { return }
            switch state {
            case .failed, .cancelled: connections[ObjectIdentifier(c)] = nil
            default: break
            }
        }
        c.start(queue: queue)
        receive(c, Data())
    }

    private func receive(_ c: NWConnection, _ buffer: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, complete, error in
            guard let self else { return }
            var buffer = buffer
            buffer.append(data ?? Data())
            if buffer.range(of: Data("\r\n\r\n".utf8)) != nil {
                answer(c, String(decoding: buffer, as: UTF8.self))
            } else if complete || error != nil || buffer.count > 16 * 1024 {
                c.cancel()
            } else {
                receive(c, buffer)
            }
        }
    }

    private func answer(_ c: NWConnection, _ request: String) {
        let lines = request.components(separatedBy: "\r\n")
        let first = lines[0].split(separator: " ")
        guard first.count >= 2, first[0] == "GET" || first[0] == "HEAD", String(first[1]) == path else {
            return reply(c, "404 Not Found", ["Content-Length": "0"])
        }
        let range = lines.dropFirst().first { $0.lowercased().hasPrefix("range:") }
            .map { String($0.dropFirst(6)).trimmingCharacters(in: .whitespaces) }
        guard let bytes = Self.bytes(range, size: size) else {
            return reply(c, "416 Range Not Satisfiable", ["Content-Range": "bytes */\(size)", "Content-Length": "0"])
        }
        var headers = ["Content-Type": contentType, "Accept-Ranges": "bytes", "Content-Length": String(bytes.count)]
        if range != nil { headers["Content-Range"] = "bytes \(bytes.lowerBound)-\(bytes.upperBound - 1)/\(size)" }
        reply(c, range != nil ? "206 Partial Content" : "200 OK", headers, body: first[0] == "GET" ? bytes : nil)
    }

    /// The bytes a `Range` header asks for (the whole file without one); nil when there are none.
    static func bytes(_ header: String?, size: Int64) -> Range<Int64>? {
        guard let header else { return 0..<size }
        guard header.hasPrefix("bytes="), !header.contains(",") else { return nil }
        let parts = header.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        if parts[0].isEmpty {
            guard let n = Int64(parts[1]), n > 0, size > 0 else { return nil }
            return max(0, size - n)..<size
        }
        guard let from = Int64(parts[0]), from >= 0, from < size else { return nil }
        if parts[1].isEmpty { return from..<size }
        guard let to = Int64(parts[1]), to >= from else { return nil }
        return from..<(min(to, size - 1) + 1)
    }

    private func reply(_ c: NWConnection, _ status: String, _ headers: [String: String], body: Range<Int64>? = nil) {
        let head = "HTTP/1.1 \(status)\r\n" + headers.map { "\($0.key): \($0.value)\r\n" }.joined() + "Connection: close\r\n\r\n"
        c.send(content: Data(head.utf8), completion: .contentProcessed { [weak self] error in
            guard let self, error == nil, let body else { return c.finish() }
            send(c, body)
        })
    }

    /// The body, a chunk at a time: the next one is read once the last has left, so a slow TV doesn't fill memory.
    private func send(_ c: NWConnection, _ body: Range<Int64>) {
        guard !body.isEmpty, connections[ObjectIdentifier(c)] != nil else { return c.finish() }
        let length = Int(min(Int64(Self.chunk), Int64(body.count)))
        Task { [weak self, read] in
            guard let data = try? await read(body.lowerBound, length), !data.isEmpty else { return c.cancel() }
            self?.queue.async { [weak self] in
                c.send(content: data, completion: .contentProcessed { [weak self] error in
                    guard error == nil else { return c.cancel() }
                    self?.send(c, (body.lowerBound + Int64(data.count))..<body.upperBound)
                })
            }
        }
    }

    private final class Once: @unchecked Sendable {
        private var done = false
        private let lock = NSLock()
        func first() -> Bool { lock.withLock { defer { done = true }; return !done } }
    }
}

private extension NWConnection {
    func finish() {
        send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in self.cancel() })
    }
}
#endif
