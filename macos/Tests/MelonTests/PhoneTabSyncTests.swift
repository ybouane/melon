import XCTest
@testable import Melon

/// Tabs opened, navigated and closed on Melon Mobile reach this Mac like any other device's (the phone is just another
/// device): records as Melon Mobile's SyncService writes them, applied the way CloudSync applies a pull.
@MainActor
final class PhoneTabSyncTests: XCTestCase {
    let sid = "S1"
    var browser: BrowserModel!
    var base: [String: String] = [:]

    override func setUp() {
        browser = BrowserModel()
        base = [:]
    }

    /// Two tabs this Mac already has in Today, agreed with the cloud.
    private func seedToday() -> [UUID] {
        let ids = [UUID(), UUID()]
        for (i, id) in ids.enumerated() {
            browser.insertSyncedTab(id: id, url: "https://mac\(i).test/", title: "Mac \(i)", spaceId: sid, pinned: false, folderId: nil)
        }
        base = CloudSync.browserRecords(browser, space: sid, toolsSync: true, splitsSync: true, agreed: { _ in nil })
        return ids
    }

    private func receive(_ changes: [String: [String: Any]?], ownsSpace: Bool = true) {
        for (k, v) in changes { base[k] = v.map(CloudSync.canonical) }
        let changed = changes.map { k, v -> (col: String, id: String, data: [String: Any]?) in
            let (c, i) = CloudSync.split(k); return (c, i, v)
        }
        let agreed = base.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        CloudSync.applyBrowserRecords(changed, to: browser, order: { agreed[$0] }, record: { CloudSync.object(self.base[$0]) },
                                      opensTool: { CloudSync.opensToolTab($0, ownsSpace: { _ in ownsSpace }) })
    }

    private func snapshot() -> [String: String] {
        let agreed = base.compactMapValues { CloudSync.object($0)?["order"] as? Double }
        return CloudSync.browserRecords(browser, space: sid, toolsSync: true, splitsSync: true, agreed: { agreed[$0] },
                                        prior: { CloudSync.object(self.base[$0]) })
    }

    func testPhoneWebTabLandsAtTheBottomOfTodayAsleepAndIsNotEchoed() throws {
        let mac = seedToday()
        let maxOrder = base.values.compactMap { CloudSync.object($0)?["order"] as? Double }.max() ?? 0
        let id = UUID()
        // SyncService.openWebTab on the phone: after the Space's last row.
        receive(["tabs/\(id.uuidString)": ["spaceId": sid, "url": "https://phone.test/", "title": "phone.test", "pinned": false,
                                            "order": maxOrder.rounded(.down) + 1]])
        let t = try XCTUnwrap(browser.info(id))
        XCTAssertEqual(t.url, "https://phone.test/")
        XCTAssertFalse(t.pinned || t.listPinned)
        XCTAssertTrue(browser.isAsleep(id), "a tab from another device arrives asleep")
        XCTAssertEqual(browser.tabs.filter { $0.spaceId == sid }.map(\.id), mac + [id], "the bottom of Today")
        // This Mac pushes nothing back for it: no echo.
        let snap = snapshot()
        XCTAssertEqual(snap["tabs/\(id.uuidString)"], base["tabs/\(id.uuidString)"])
        XCTAssertEqual(snap.filter { base[$0.key] != $0.value }.count, 0)

        // The phone navigated it (its first page named it), then closed it: this Mac follows, then closes it.
        receive(["tabs/\(id.uuidString)": ["spaceId": sid, "url": "https://phone.test/read", "title": "Read", "pinned": false,
                                            "order": maxOrder.rounded(.down) + 1]])
        XCTAssertEqual(browser.info(id)?.url, "https://phone.test/read")
        XCTAssertEqual(browser.info(id)?.title, "Read")
        receive(["tabs/\(id.uuidString)": nil])
        XCTAssertNil(browser.info(id))
    }

    func testPhoneTerminalOpensOnTheOwnerMacOnTheSameShell() throws {
        _ = seedToday()
        let id = UUID()
        let rec: [String: Any] = ["spaceId": sid, "kind": "terminal", "title": "Terminal", "order": 3.0, "sid": "phone-abc",
                                  "openOnOwner": true]
        receive(["tooltabs/\(id.uuidString)": rec])
        let t = try XCTUnwrap(browser.info(id))
        XCTAssertEqual(t.kind, .tool)
        XCTAssertEqual(t.toolKind, "terminal")
        XCTAssertTrue(browser.isAsleep(id), "asleep until opened")
        let q = URLComponents(string: t.url)?.queryItems ?? []
        XCTAssertEqual(q.first { $0.name == "sid" }?.value, "phone-abc")
        // Its Space is the tab's, never in the address (a URL can't open one Space's tool in another).
        XCTAssertNil(q.first { $0.name == "spaceId" })
        XCTAssertEqual(t.spaceId, sid)
        XCTAssertEqual(browser.tabs.filter { $0.spaceId == sid }.last?.id, id)

        // From now on it's this Mac's tab: its record is the Mac's own (same session, order and title), written once.
        let mine = try XCTUnwrap(CloudSync.object(snapshot()["tooltabs/\(id.uuidString)"]))
        XCTAssertEqual(mine["sid"] as? String, "phone-abc")
        XCTAssertEqual(mine["kind"] as? String, "terminal")
        XCTAssertEqual(mine["order"] as? Double, 3)
        XCTAssertEqual(mine["title"] as? String, "Terminal")
        XCTAssertNil(mine["openOnOwner"])
        // A second delivery of the same record (a re-pull) doesn't open a second tab.
        receive(["tooltabs/\(id.uuidString)": rec])
        XCTAssertEqual(browser.tabs.filter { $0.id == id }.count, 1)
        // Closed on the phone: closed here.
        receive(["tooltabs/\(id.uuidString)": nil])
        XCTAssertNil(browser.info(id))
    }

    func testPhoneToolTabsStayOffMacsThatDontOwnTheSpace() {
        _ = seedToday()
        let id = UUID(), other = UUID()
        receive(["tooltabs/\(id.uuidString)": ["spaceId": sid, "kind": "files", "title": "Files", "order": 3.0, "openOnOwner": true]],
                ownsSpace: false)
        XCTAssertNil(browser.info(id))
        // Another Mac's own tool tab (no openOnOwner) never becomes a tab here, as before.
        receive(["tooltabs/\(other.uuidString)": ["spaceId": sid, "kind": "terminal", "title": "zsh", "order": 4.0, "sid": "s"]])
        XCTAssertNil(browser.info(other))
        XCTAssertFalse(CloudSync.opensToolTab(["spaceId": sid, "kind": "nope", "openOnOwner": true], ownsSpace: { _ in true }))
        XCTAssertTrue(CloudSync.opensToolTab(["spaceId": sid, "kind": "agents", "runId": "r", "openOnOwner": true], ownsSpace: { $0 == "S1" }))
    }
}
