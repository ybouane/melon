import Foundation
import Testing
@testable import MelonKit

struct ToolParamsTests {
    @Test func toolTabCarriesItsPlace() throws {
        let d: JSON = .object(["spaceId": .string("s1"), "kind": .string("notes"), "title": .string("Notes"),
                               "params": .object(["note": .string("n_abc"), "dir": .string("src"), "empty": .string("")])])
        let t = try #require(SyncMapper.toolTab(id: "t1", data: d))
        #expect(t.toolParam("note") == "n_abc")
        #expect(t.toolParam("dir") == "src")
        #expect(t.toolParam("empty") == nil)
        let plain = try #require(SyncMapper.toolTab(id: "t2", data: .object(["spaceId": .string("s1"), "kind": .string("files")])))
        #expect(plain.toolParams == nil)
    }

    @Test func tabsCachedBeforeParamsStillDecode() throws {
        let old = #"{"id":"t","spaceId":"s","content":{"web":{"url":"https://a.b"}},"title":"","pinned":false,"listPinned":false,"order":0}"#
        let t = try JSONDecoder().decode(SyncedTab.self, from: Data(old.utf8))
        #expect(t.toolParams == nil)
    }
}
