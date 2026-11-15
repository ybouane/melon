import Testing
import Foundation
@testable import MelonKit

@Test func hostLocalURLs() {
    for u in ["http://localhost:5173", "http://127.0.0.1:3000/x", "http://[::1]:8080", "http://app.localhost", "http://0.0.0.0:4000"] {
        #expect(HostLocalURL.isHostLocal(URL(string: u)!), "\(u)")
    }
    for u in ["https://example.com", "http://192.168.1.4:3000", "http://mac.local:3000", "http://127.example.com"] {
        #expect(!HostLocalURL.isHostLocal(URL(string: u)!), "\(u)")
    }
}

@Test func paneTreeLeavesKeepReadingOrder() {
    let t = PaneTree.split(vertical: false, children: [.leaf(tabId: "a"), .split(vertical: true, children: [.leaf(tabId: "b"), .leaf(tabId: "c")], fractions: [0.5, 0.5])], fractions: [0.5, 0.5])
    #expect(t.leaves == ["a", "b", "c"])
}
