import Foundation

/// Portless transport to the Core for NATIVE shell components (PLAN.md §2.3). Speaks the same
/// length-prefixed framing the engine's melon:// URLLoaderFactory and the Core's unix-socket server
/// use (core/src/sync/server.ts), so the native side talks to the Core with NO TCP port:
///
///   request:  [u32be headLen][head JSON {method,url,headers,bodyLen}][body bytes]
///   response: [u32be headLen][head JSON {status,headers}] then [u32be len][bytes]… ; [u32be 0] ends.
///
/// Two modes: one-shot `request()` (RPC, /shot, /clip) and a long-lived `streamEvents()` downlink
/// (newline-delimited-JSON ServerFrames). The socket path comes from $MELON_SOCK (set in main.swift).
enum CoreSocket {
    /// The Core's unix socket path ($MELON_SOCK). Uses live getenv (not ProcessInfo.environment, which
    /// is a launch-time snapshot) because main.swift sets it at runtime. nil → not configured.
    static var sockPath: String? {
        guard let c = getenv("MELON_SOCK") else { return nil }
        let s = String(cString: c)
        return s.isEmpty ? nil : s
    }

    struct Response { let status: Int; let body: Data }

    // MARK: - Low-level framing over a connected fd

    private static func connectFD(_ socketPath: String) -> Int32? {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        if fd < 0 { return nil }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        let cap = MemoryLayout.size(ofValue: addr.sun_path)
        if pathBytes.count >= cap { close(fd); return nil }
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for (i, b) in pathBytes.enumerated() { raw[i] = b }
            raw[pathBytes.count] = 0 // null terminator
        }
        let len = socklen_t(MemoryLayout<sockaddr_un>.size)
        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in connect(fd, sa, len) }
        }
        if rc != 0 { close(fd); return nil }
        return fd
    }

    private static func writeAll(_ fd: Int32, _ data: Data) -> Bool {
        var sent = 0
        let total = data.count
        return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
            guard let base = raw.baseAddress else { return total == 0 }
            while sent < total {
                let n = write(fd, base + sent, total - sent)
                if n <= 0 { return false }
                sent += n
            }
            return true
        }
    }

    /// Read exactly `n` bytes (blocking). Returns nil on EOF/error before n bytes.
    private static func readN(_ fd: Int32, _ n: Int) -> Data? {
        if n == 0 { return Data() }
        var buf = Data(count: n)
        var got = 0
        let ok = buf.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) -> Bool in
            guard let base = raw.baseAddress else { return false }
            while got < n {
                let r = read(fd, base + got, n - got)
                if r <= 0 { return false }
                got += r
            }
            return true
        }
        return ok ? buf : nil
    }

    private static func u32be(_ v: Int) -> Data {
        let x = UInt32(v)
        return Data([UInt8((x >> 24) & 0xff), UInt8((x >> 16) & 0xff), UInt8((x >> 8) & 0xff), UInt8(x & 0xff)])
    }
    private static func readU32be(_ fd: Int32) -> Int? {
        guard let d = readN(fd, 4) else { return nil }
        return (Int(d[0]) << 24) | (Int(d[1]) << 16) | (Int(d[2]) << 8) | Int(d[3])
    }

    private static func writeRequest(_ fd: Int32, method: String, url: String, headers: [String: String], body: Data) -> Bool {
        var head: [String: Any] = ["method": method, "url": url, "bodyLen": body.count]
        if !headers.isEmpty { head["headers"] = headers }
        guard let headData = try? JSONSerialization.data(withJSONObject: head) else { return false }
        var frame = u32be(headData.count)
        frame.append(headData)
        return writeAll(fd, frame) && writeAll(fd, body)
    }

    /// Read the response head + accumulate the full body (all chunks until the 0-length terminator).
    private static func readFullResponse(_ fd: Int32) -> Response? {
        guard let headLen = readU32be(fd), let headData = readN(fd, headLen),
              let head = try? JSONSerialization.jsonObject(with: headData) as? [String: Any] else { return nil }
        let status = (head["status"] as? Int) ?? 200
        var body = Data()
        while true {
            guard let len = readU32be(fd) else { return nil }
            if len == 0 { break }
            guard let chunk = readN(fd, len) else { return nil }
            body.append(chunk)
        }
        return Response(status: status, body: body)
    }

    // MARK: - Public API

    /// One-shot request/response over a fresh connection (off the main thread). Calls back on main.
    static func request(method: String, path: String, contentType: String? = nil, body: Data = Data(),
                        completion: @escaping (Response?) -> Void) {
        guard let socketPath = sockPath else { DispatchQueue.main.async { completion(nil) }; return }
        DispatchQueue.global(qos: .userInitiated).async {
            var headers: [String: String] = [:]
            if let contentType { headers["content-type"] = contentType }
            guard let fd = connectFD(socketPath) else { DispatchQueue.main.async { completion(nil) }; return }
            defer { close(fd) }
            guard writeRequest(fd, method: method, url: path, headers: headers, body: body),
                  let resp = readFullResponse(fd) else { DispatchQueue.main.async { completion(nil) }; return }
            DispatchQueue.main.async { completion(resp) }
        }
    }

    /// async/await wrapper around `request`.
    static func request(method: String, path: String, contentType: String? = nil, body: Data = Data()) async -> Response? {
        await withCheckedContinuation { cont in
            request(method: method, path: path, contentType: contentType, body: body) { cont.resume(returning: $0) }
        }
    }

    /// A cancellable handle for a long-lived event downlink.
    final class EventStream {
        fileprivate var cancelled = false
        fileprivate var fd: Int32 = -1
        func cancel() { cancelled = true; if fd >= 0 { close(fd) } }
    }

    /// Open the `GET /__melon/events` downlink and call `onLine` (on main) for each ndjson frame, and
    /// `onState(false)` when it drops. Reconnects are the caller's responsibility (re-open on drop).
    @discardableResult
    static func streamEvents(onState: @escaping (Bool) -> Void, onLine: @escaping (Data) -> Void) -> EventStream {
        let handle = EventStream()
        guard let socketPath = sockPath else { DispatchQueue.main.async { onState(false) }; return handle }
        DispatchQueue.global(qos: .userInitiated).async {
            guard let fd = connectFD(socketPath) else { DispatchQueue.main.async { onState(false) }; return }
            handle.fd = fd
            if handle.cancelled { close(fd); return }
            // Send the framed GET and read the response head.
            guard writeRequest(fd, method: "GET", url: "/__melon/events", headers: [:], body: Data()),
                  let headLen = readU32be(fd), readN(fd, headLen) != nil else {
                close(fd); DispatchQueue.main.async { onState(false) }; return
            }
            DispatchQueue.main.async { onState(true) }
            // Read body chunks forever; split on newlines into ndjson frames.
            var buf = Data()
            while !handle.cancelled {
                guard let len = readU32be(fd) else { break }
                if len == 0 { continue } // shouldn't happen for the infinite stream
                guard let chunk = readN(fd, len) else { break }
                buf.append(chunk)
                while let nl = buf.firstIndex(of: 0x0a) {
                    let line = buf.subdata(in: buf.startIndex..<nl)
                    buf.removeSubrange(buf.startIndex...nl)
                    if !line.isEmpty { let l = line; DispatchQueue.main.async { onLine(l) } }
                }
            }
            close(fd)
            handle.fd = -1
            if !handle.cancelled { DispatchQueue.main.async { onState(false) } }
        }
        return handle
    }
}
