import AppKit
import SwiftUI

// Dev: --melon-test-split-dnd drives splits through the sidebar's own drop code (the RowDrops the rows run when a drag is
// let go) and the split view menu's actions, logging the sidebar after each step to MELON_TEST_OUT. MELON_TEST_PHASE:
//   build  (default) makes splits, moves them into the Pinned section and a folder, reorders and drags them back out,
//          runs the menu actions, then leaves "S1" pinned and "S2" in a folder for the next launch; also dumps the split
//          pill's right-click menu (right-clicks in this window only) to MELON_TEST_MENU.
//   verify logs the sidebar as restored (relaunch with the same data dirs).
extension MainWindowController {
    func runSplitDnDTest() {
        let env = ProcessInfo.processInfo.environment
        let out = env["MELON_TEST_OUT"] ?? "/tmp/melon-split-dnd.txt"
        var text = ""
        let sidebar = SidebarView(browser: browser, model: model, openCommandBar: { _ in }, onNewSpace: {})
        @MainActor func log(_ s: String) {
            text += s + "\n"
            try? text.write(toFile: out, atomically: true, encoding: .utf8)
            NSLog("%@", "[Melon] split-dnd: \(s)")
        }
        @MainActor func dump(_ step: String) {
            log("== \(step)\n" + sidebar.testDescribe { $0.displayTitle }.split(separator: "\n").map { "   " + $0 }.joined(separator: "\n"))
        }
        @MainActor func tab(_ name: String) -> UUID? { browser.visibleTabs.first { $0.customTitle == name }?.id }
        @MainActor func gid(_ name: String) -> UUID? { tab(name).flatMap { browser.info($0)?.splitId } }
        @MainActor func folder(_ name: String) -> UUID? { browser.visibleFolders.first { $0.name == name }?.id }

        if env["MELON_TEST_PHASE"] == "verify" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 7) {
                dump("restored")
                if let g = gid("A") { self.browser.select(self.browser.splitGroupTabs(g)[0]) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                    log("shown panes: \(self.browser.paneOrder.compactMap { self.browser.info($0)?.displayTitle })")
                    if let shot = env["MELON_TEST_SHOT"] { WindowCapture.capture(to: shot) }
                }
            }
            return
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 7) { [self] in
            @MainActor func make(_ name: String) -> UUID {
                let id = browser.newTab(url: URL(string: "https://example.com/?\(name)"), activate: false)
                browser.renameTab(id, to: name)
                return id
            }
            let a = make("A"), b = make("B")
            browser.select(a); browser.splitWithTab(b, onEdgeOf: a, edge: .right)            // S1 = A | B
            let c = make("C"), d = make("D"), e = make("E")
            browser.select(c); browser.splitWithTab(d, onEdgeOf: c, edge: .right)
            browser.splitWithTab(e, onEdgeOf: d, edge: .bottom)                               // S2 = C | (D / E)
            let p = make("P"); browser.setListPinned(p, true)
            _ = make("G"); _ = make("H")
            browser.newFolder(named: "Folder F", edit: false)
            dump("start")
            guard let s1 = gid("A"), let s2 = gid("C"), let f = folder("Folder F") else { log("FAIL setup"); return }

            sidebar.testDropOnDivider(.group(s1)); dump("S1 dropped on the Pinned line")
            log("drop S2 into folder: \(sidebar.testDrop(.group(s2), on: f, zone: .middle))"); dump("S2 dropped into Folder F")
            log("drop S1 before P: \(sidebar.testDrop(.group(s1), on: p, zone: .before))"); dump("S1 reordered before P")
            log("drop P before S1: \(sidebar.testDrop(.tab(p), on: s1, zone: .before))"); dump("P dropped on S1's pill")
            log("drop S2 after P: \(sidebar.testDrop(.group(s2), on: p, zone: .after))"); dump("S2 moved out of the folder, after P")
            log("drop S2 back into folder: \(sidebar.testDrop(.group(s2), on: f, zone: .middle))"); dump("S2 back in Folder F")
            log("drop S1 onto itself: \(sidebar.testDrop(.group(s1), on: s1, zone: .before))")
            if let g = tab("G") {
                log("drop G on P's middle: \(sidebar.testDrop(.tab(g), on: p, zone: .middle))"); dump("G split with pinned P")
                if let s3 = browser.info(g)?.splitId {
                    sidebar.testDropAtEnd(.group(s3)); dump("P|G split dragged to the end of Today")
                    browser.separateSplitGroup(s3); dump("P|G: Separate All Tabs")
                }
            }
            // The side of the row a tab is dropped on picks its side of the split.
            let l1 = make("L1"), l2 = make("L2"), r1 = make("R1"), r2 = make("R2")
            log("drop L2 on L1's left half: \(sidebar.testDrop(.tab(l2), on: l1, zone: .middle, leading: true))")
            log("  panes L: \(browser.paneOrder.compactMap { self.browser.info($0)?.displayTitle })"); dump("L2 left of L1")
            log("drop R2 on R1's right half: \(sidebar.testDrop(.tab(r2), on: r1, zone: .middle, leading: false))")
            log("  panes R: \(browser.paneOrder.compactMap { self.browser.info($0)?.displayTitle })"); dump("R2 right of R1")
            for id in [l1, l2, r1, r2] { browser.requestCloseTab(id, force: true) }
            // A single pane dragged out of a pinned split by its icon, then back in.
            sidebar.testDropAtEnd(.tab(b)); dump("B dragged out of S1 to Today")
            log("drop B on A's row middle (split again): \(sidebar.testDrop(.tab(b), on: a, zone: .middle))")
            log("A in pinned? \(browser.isListPinned(a)) B in pinned? \(browser.isListPinned(b))")
            dump("B split with A again")

            // The split view menu's actions.
            guard let s1b = gid("A") else { log("FAIL no S1"); return }
            log("axis S2 before: \(String(describing: browser.splitGroupAxis(s2)))")
            browser.transposeSplitGroup(s2); dump("S2 converted")
            browser.transposeSplitGroup(s2); dump("S2 converted back")
            browser.renameSplitGroup(s1b, to: "Research"); browser.setSplitGroupIcon(s1b, "🔬"); dump("S1 renamed + icon")
            browser.duplicateSplitGroup(s1b); dump("S1 duplicated")
            if let copy = browser.visibleTabs.first(where: { $0.customTitle == "A" && $0.id != a })?.splitId {
                browser.archiveSplitGroup(copy); dump("the copy archived")
            }
            log("can add to S1: \(browser.canAddTabToSplitGroup(s1b))")
            if let n = browser.addTabToSplitGroup(s1b) { browser.renameTab(n, to: "N") }
            dump("S1 Add Tab…")
            log("name kept after adding a tab: \(String(describing: gid("A").flatMap(browser.splitGroupName)))")
            if let n = tab("N") { browser.separateTabFromSplitView(n); dump("N separated from split view") }
            if let s1c = gid("A") {
                // Out to Today and back: still a split, named.
                sidebar.testDropAtEnd(.group(s1c)); dump("S1 dragged to Today")
                let top = browser.visibleTabs.first { !$0.pinned && !$0.listPinned && $0.folderId == nil }?.id
                log("drop S1 before Today's first tab: \(sidebar.testDrop(.group(s1c), on: top ?? s1c, zone: .before))")
                dump("S1 at the top of Today")
                log("archive-below candidates under S1: \(browser.todayTabs(belowSplit: s1c).map(\.displayTitle))")
                sidebar.testDropOnDivider(.group(s1c)); dump("S1 dragged back to the Pinned line")
                browser.select(a)
            }
            if let n = tab("N") { browser.requestCloseTab(n, force: true) }
            // Move to ▸ another Space: the split goes whole and stays a split.
            let x = make("X"), y = make("Y")
            browser.select(x); browser.splitWithTab(y, onEdgeOf: x, edge: .right)
            if let sx = browser.info(x)?.splitId {
                browser.moveSplitGroup(sx, toSpace: "test-other-space")
                log("moved X|Y: spaces=\([x, y].map { self.browser.info($0)?.spaceId ?? "nil" }) sameSplit=\(self.browser.info(x)?.splitId != nil && self.browser.info(x)?.splitId == self.browser.info(y)?.splitId) visibleHere=\(self.browser.visibleTabs.contains { $0.id == x })")
                browser.requestCloseTab(x, force: true); browser.requestCloseTab(y, force: true)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                dump("final (persisted for verify)")
                if let shot = env["MELON_TEST_SHOT"] { WindowCapture.capture(to: shot) }
                if let menuOut = env["MELON_TEST_MENU"] { self.dumpSidebarMenu(to: menuOut) }
            }
        }
    }

    /// Right-click down the sidebar until a split pill's menu opens ("Separate All Tabs"), then write it out (submenus
    /// indented) and close it. Events go to this window only.
    fileprivate func dumpSidebarMenu(to out: String) {
        guard let window, let content = window.contentView else { return }
        var text = "", found = false
        @MainActor func dump(_ m: NSMenu, _ depth: Int) {
            for item in m.items {
                text += String(repeating: "    ", count: depth)
                    + (item.isSeparatorItem ? "---" : item.title + (item.isEnabled ? "" : "  (disabled)") + (item.image == nil ? "  [no icon]" : ""))
                    + "\n"
                if let sub = item.submenu {
                    sub.update()
                    dump(sub, depth + 1)
                }
            }
        }
        let token = NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: nil) { note in
            guard let m = note.object as? NSMenu, m.supermenu == nil else { return }
            MainActor.assumeIsolated {
                if !found, m.items.contains(where: { $0.title == "Separate All Tabs" }) { found = true; dump(m, 0) }
            }
            let t = Timer(timeInterval: 0.15, repeats: false) { _ in m.cancelTracking() }
            RunLoop.current.add(t, forMode: .eventTracking)
        }
        var y = content.bounds.height - 60
        while y > 40 && !found {
            for type in [NSEvent.EventType.rightMouseDown, .rightMouseUp] {
                if let e = NSEvent.mouseEvent(with: type, location: NSPoint(x: 110, y: y), modifierFlags: [],
                                              timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                              context: nil, eventNumber: 0, clickCount: 1, pressure: 1) {
                    window.sendEvent(e)
                }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
            if found { text = "== at y=\(Int(y))\n" + text }
            y -= 12
        }
        NotificationCenter.default.removeObserver(token)
        try? (found ? text : "no split menu found\n").write(toFile: out, atomically: true, encoding: .utf8)
    }
}
