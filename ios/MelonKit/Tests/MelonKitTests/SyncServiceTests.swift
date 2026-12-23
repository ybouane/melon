import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Synchronization
import Testing
@testable import MelonKit

/// A scripted Melon Cloud behind URLProtocol: records every request, answers by method + path.
final class MockCloud: URLProtocol, @unchecked Sendable {
    struct Seen: Sendable { var host: String; var method: String; var path: String; var headers: [String: String]; var body: JSON?; var query: String? = nil }
    static let seen = Mutex<[Seen]>([])
    /// host → "GET /v1/shares" → answer (each test uses its own host, so tests can run in parallel).
    static let routes = Mutex<[String: [String: JSON]]>([:])
    /// host → "GET /v1/sync/pull" → answers given once each, in order, before `routes` (scripted sequences).
    static let queued = Mutex<[String: [String: [JSON]]]>([:])

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host?.hasSuffix(".test") == true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let r = request
        var body: Data? = r.httpBody
        if body == nil, let s = r.httpBodyStream {
            s.open()
            var d = Data()
            let buf = UnsafeMutablePointer<UInt8>.allocate(capacity: 65536)
            while s.hasBytesAvailable { let n = s.read(buf, maxLength: 65536); if n <= 0 { break }; d.append(buf, count: n) }
            buf.deallocate()
            s.close()
            body = d
        }
        let path = r.url!.path, host = r.url!.host!
        Self.seen.withLock {
            $0.append(Seen(host: host, method: r.httpMethod ?? "GET", path: path, headers: r.allHTTPHeaderFields ?? [:],
                           body: body.flatMap { try? JSON.parse($0) }, query: r.url!.query))
        }
        let route = "\(r.httpMethod ?? "GET") \(path)"
        var answer = Self.queued.withLock { q -> JSON? in
            guard var list = q[host]?[route], !list.isEmpty else { return nil }
            let first = list.removeFirst()
            q[host]![route] = list
            return first
        }
        if answer == nil { answer = Self.routes.withLock { $0[host]?[route] } }
        if answer == nil, path.hasPrefix("/v1/purges/") { answer = [:] }
        if answer == nil, path == "/v1/sync/push", let ops = body.flatMap({ try? JSON.parse($0) })?["ops"]?.array {
            answer = ["results": .array(ops.map { ["collection": $0["collection"]!, "id": $0["id"]!, "accepted": true, "seq": 9] }), "cursor": 9]
        }
        let status = answer == nil ? 404 : 200
        let data = (answer ?? ["error": ["code": "not_found", "message": "no route"]]).data()
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: r.url!, statusCode: status, httpVersion: "HTTP/1.1",
                                                              headerFields: ["Content-Type": "application/json"])!,
                            cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@MainActor @Test func syncPullsFiltersPurgesAndPushesPhoneTabs() async throws {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("melonkit-sync-\(UUID().uuidString.prefix(6))")
    defer { try? FileManager.default.removeItem(at: home) }
    let cache = home.appendingPathComponent("sync-cache.json")

    let rec = { (c: String, id: String, d: JSON, h: String) -> JSON in
        ["collection": .string(c), "id": .string(id), "data": d, "hlc": .string(h), "deviceId": "dev_mac", "seq": 1]
    }
    MockCloud.routes.withLock {
        $0["cloud.test"] = [:]
        $0["cloud.test"]!["GET /v1/sync/pull"] = ["cursor": 5, "more": false, "collections": ["spaces", "tabs", "tooltabs", "splits", "folders"], "records": [
            rec("spaces", "S1", ["name": "Melon", "order": 0, "ownerDeviceId": "dev_mac", "environment": ["kind": "local"]], "001-0000-dev_mac"),
            rec("spaces", "D", ["name": "Detached", "order": 1], "001-0000-dev_mac"),
            rec("spaces", "P", ["name": "Purged", "order": 2], "001-0000-dev_mac"),
            rec("tabs", "T1", ["spaceId": "S1", "url": "https://a.dev", "title": "A", "pinned": false, "order": 3], "001-0000-dev_mac"),
            rec("tooltabs", "X1", ["spaceId": "S1", "kind": "terminal", "title": "zsh", "order": 4, "sid": "s1"], "001-0000-dev_mac"),
            rec("tabs", "TD", ["spaceId": "D", "url": "https://d", "title": "", "order": 0], "001-0000-dev_mac"),
            rec("tabs", "TP", ["spaceId": "P", "url": "https://p", "title": "", "order": 0], "001-0000-dev_mac"),
            rec("history", "h1", ["url": "https://x"], "001-0000-dev_mac"),
        ]]
        $0["cloud.test"]!["GET /v1/shares"] = ["shares": [["spaceId": "S1", "ownerDeviceId": "dev_mac", "environmentId": "env-1", "state": "active", "epoch": 1],
                                           ["spaceId": "D", "ownerDeviceId": "dev_mac", "state": "detached", "epoch": 2]],
                                "grants": [], "purges": [["spaceId": "P", "deviceId": "dev_phone"]], "pending": []]
        $0["cloud.test"]!["GET /v1/account"] = ["account": ["id": "acc_1", "email": "a@b.c"], "devices": [["id": "dev_mac", "name": "Studio"]]]
    }
    let secure = SecureStore(.memory)
    secure.setCodable(CloudTokens(accessToken: "acc-tok", refreshToken: "ref", expiresAt: Date().addingTimeInterval(3600),
                                  accountId: "acc_1", email: "a@b.c", deviceId: "dev_phone"), for: "cloud-session")
    let conf = URLSessionConfiguration.ephemeral
    conf.protocolClasses = [MockCloud.self]
    let api = CloudAPI(config: CloudConfig(baseURL: URL(string: "https://cloud.test")!, buildKey: "test-build-key", version: "ios-0.1"),
                       store: secure, configuration: conf)
    let store = SyncedSpacesStore()
    let sync = SyncService(api: api, store: store, cacheFile: cache)
    store.impl = sync
    await sync.accountChanged()
    await sync.syncNow()

    // Detached ("keep existing copies") stays as an independent copy, marked; purged is dropped.
    #expect(store.spaces.map(\.id) == ["S1", "D"])
    #expect(store.spaces.first { $0.id == "D" }?.isDetached == true)
    #expect(store.spaces.first { $0.id == "S1" }?.isDetached == false)
    #expect(store.tabs(in: "D").map(\.id) == ["TD"])
    #expect(store.spaces.first?.environment == .local)
    #expect(store.tabs(in: "S1").map(\.id) == ["T1", "X1"])
    #expect(store.ownerName(of: store.spaces[0]) == "Studio")
    let seen = MockCloud.seen.withLock { $0 }.filter { $0.host == "cloud.test" }
    #expect(seen.contains { $0.method == "POST" && $0.path == "/v1/purges/P/ack" })
    let pull = try #require(seen.first { $0.path == "/v1/sync/pull" })
    #expect(pull.headers["Authorization"] == "Bearer acc-tok")
    let ts = Int(pull.headers["X-Melon-Timestamp"] ?? "") ?? 0
    #expect(pull.headers["X-Melon-Signature"] == cloudBuildSignature(key: "test-build-key", version: "ios-0.1", timestamp: ts, method: "GET", path: "/v1/sync/pull"))

    // The phone opens, edits and closes a web tab: each pushes one `tabs` record.
    let tab = try #require(store.openWebTab(spaceId: "S1", url: "https://new.dev", title: "New"))
    #expect(tab.id == tab.id.uppercased() && UUID(uuidString: tab.id) != nil)
    #expect(tab.order == 5)                       // after the last item (order 4)
    #expect(store.tabs(in: "S1").last?.id == tab.id)
    await sync.syncNow()
    store.updateWebTab(id: tab.id, url: "https://new.dev/2", title: "New 2")
    await sync.syncNow()
    store.closeTab(id: tab.id)
    await sync.syncNow()
    let pushes = MockCloud.seen.withLock { $0 }.filter { $0.host == "cloud.test" && $0.path == "/v1/sync/push" }.flatMap { $0.body?["ops"]?.array ?? [] }
    #expect(pushes.allSatisfy { $0["collection"]?.string == "tabs" && $0["id"]?.string == tab.id })
    #expect(pushes.count == 3)
    #expect(pushes.first?["data"]?["url"]?.string == "https://new.dev")
    #expect(pushes[1]["data"]?["url"]?.string == "https://new.dev/2")
    #expect(pushes.last?["data"] == .null)
    let hlcs = pushes.compactMap { $0["hlc"]?.string }
    #expect(hlcs == hlcs.sorted() && hlcs.allSatisfy { $0.hasSuffix("-dev_phone") && $0.count == 15 + 1 + 4 + 1 + 9 })
    #expect(!store.tabs.contains { $0.id == tab.id } && store.tabs.contains { $0.id == "X1" })

    // Mobile is just another device: a terminal opened on the phone is a `tooltabs` record the owner computer opens
    // too (same shell, by its sid), at the bottom of Today; closing it closes it everywhere, the desktop's own too.
    let term = try #require(store.openToolTab(spaceId: "S1", kind: .terminal, sid: "phone-abc", title: "Terminal"))
    #expect(UUID(uuidString: term.id) != nil && term.content == .tool(kind: .terminal, sid: "phone-abc", runId: nil, path: nil))
    #expect(term.order == 5)                      // after the Space's last row (X1, order 4): the bottom of Today
    #expect(store.tabs(in: "S1").last?.id == term.id)
    await sync.syncNow()
    let allOps: [JSON] = MockCloud.seen.withLock { $0 }.filter { $0.host == "cloud.test" && $0.path == "/v1/sync/push" }
        .flatMap { $0.body?["ops"]?.array ?? [] }
    let toolPush = try #require(allOps.last)
    #expect(toolPush["collection"]?.string == "tooltabs" && toolPush["id"]?.string == term.id)
    #expect(toolPush["data"] == ["spaceId": "S1", "kind": "terminal", "title": "Terminal", "order": 5, "sid": "phone-abc", "openOnOwner": true])
    store.closeTab(id: "X1")                      // the desktop's terminal: closed on every device
    store.closeTab(id: term.id)
    await sync.syncNow()
    let closes = MockCloud.seen.withLock { $0 }.filter { $0.host == "cloud.test" && $0.path == "/v1/sync/push" }
        .flatMap { $0.body?["ops"]?.array ?? [] }.suffix(2)
    #expect(Set(closes.compactMap { $0["id"]?.string }) == ["X1", term.id])
    #expect(closes.allSatisfy { $0["collection"]?.string == "tooltabs" && $0["data"] == .null })
    #expect(!store.tabs.contains { $0.id == term.id })
    // A kept copy (its owner stopped syncing it) takes no new tabs: the phone keeps them on itself instead.
    #expect(store.openToolTab(spaceId: "D", kind: .files, title: "Files") == nil)
    #expect(store.openWebTab(spaceId: "D", url: "https://x.dev", title: "") == nil)

    // The cache survives a restart (the drawer works offline).
    sync.stop(clear: false)
    let store2 = SyncedSpacesStore()
    let sync2 = SyncService(api: api, store: store2, cacheFile: cache)
    MockCloud.routes.withLock { $0["cloud.test"] = [:] }        // every call fails now
    await sync2.accountChanged()
    #expect(store2.tabs(in: "S1").first?.id == "T1" && !store2.tabs.contains { $0.id == term.id })
    #expect(store2.spaces.first { $0.id == "D" }?.isDetached == true)     // the kept copy survives offline restarts too
    sync2.stop(clear: true)
}
