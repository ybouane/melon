import AppKit
import SwiftUI

// Dev: --melon-test-multi-select selects several sidebar tabs the way ⌘-click and ⇧-click do (through the same
// `sidebarClick` the rows call) and moves them with the sidebar's own drop code, logging the sidebar after each step to
// MELON_TEST_OUT and capturing the window to MELON_TEST_SHOT (-selected / -folder / -pinned / -today suffixes).
extension MainWindowController {
    func runMultiSelectTest() {
        let env = ProcessInfo.processInfo.environment
        let out = env["MELON_TEST_OUT"] ?? "/tmp/melon-multi-select.txt"
        let shot = env["MELON_TEST_SHOT"]
        var text = ""
        let sidebar = SidebarView(browser: browser, model: model, openCommandBar: { _ in }, onNewSpace: {})
        @MainActor func log(_ s: String) {
            text += s + "\n"
            try? text.write(toFile: out, atomically: true, encoding: .utf8)
            NSLog("%@", "[Melon] multi-select: \(s)")
        }
        @MainActor func name(_ id: UUID) -> String { browser.info(id)?.displayTitle ?? "?" }
        @MainActor func dump(_ step: String) {
            log("== \(step)\n" + sidebar.testDescribe { $0.displayTitle }.split(separator: "\n").map { "   " + $0 }.joined(separator: "\n"))
            log("   selected: \(browser.selectedTabsInOrder.map(name))")
        }
        @MainActor func capture(_ suffix: String) {
            guard let shot else { return }
            WindowCapture.capture(to: shot.replacingOccurrences(of: ".png", with: "-\(suffix).png"))
        }
        var ids: [String: UUID] = [:]
        var folder = UUID()
        let base = env["MELON_TEST_PORT"].map { "http://127.0.0.1:\($0)/" } ?? "https://example.com/"
        let steps: [(Double, () -> Void)] = [
            (7, { [self] in
                @MainActor func make(_ n: String) -> UUID {
                    let id = browser.newTab(url: URL(string: "\(base)?\(n)"), activate: false)
                    browser.renameTab(id, to: n); ids[n] = id
                    return id
                }
                folder = browser.newFolder(named: "Work", edit: false)
                browser.setFolder(make("W1"), folder)
                browser.setListPinned(make("P1"), true)
                for n in ["T1", "T2", "T3", "T4"] { _ = make(n) }
                let s1 = make("S1"), s2 = make("S2")
                _ = make("T5")
                browser.select(s1); browser.splitWithTab(s2, onEdgeOf: s1, edge: .right)
                for t in browser.visibleTabs where t.customTitle == nil { browser.requestCloseTab(t.id, force: true) }
                browser.select(ids["T1"]!)
                NSApp.activate(ignoringOtherApps: true); window?.orderFrontRegardless()
                dump("start")
            }),
            (2, { [self] in
                // ⌘-click T3 and the split's pill (by one of its tabs), then ⇧-click T5: T3…T5 from the anchor (the split).
                log("cmd-click T3 handled: \(browser.sidebarClick(ids["T3"]!, .toggle))")
                log("cmd-click S2 handled: \(browser.sidebarClick(ids["S2"]!, .toggle))")
                dump("T1 active, T3 and the split ⌘-clicked")
                log("shift-click T5 handled: \(browser.sidebarClick(ids["T5"]!, .range))")
                dump("⇧-click T5")
                log("active still T1: \(browser.activeTabId == ids["T1"])")
            }),
            (1.5, { capture("selected") }),
            (0.5, { [self] in
                let sel = browser.selectedTabsInOrder
                log("drop selection into Work: \(sidebar.testDrop(.tabs(sel), on: folder, zone: .middle))")
                dump("selection dropped into the Work folder")
                let wSplit = browser.info(ids["S1"]!)?.splitId
                log("split kept: \(wSplit != nil && wSplit == browser.info(ids["S2"]!)?.splitId) in Work: \(browser.info(ids["S1"]!)?.folderId == folder)")
            }),
            (1.5, { capture("folder") }),
            (0.5, { [self] in
                // A plain click ends it; then ⌘-click two Today tabs and drop them on the Pinned line.
                log("plain click T2 handled: \(browser.sidebarClick(ids["T2"]!, .plain))"); browser.select(ids["T2"]!)
                log("selection after plain click: \(browser.selectedTabsInOrder.map(name))")
                browser.sidebarClick(ids["T4"]!, .toggle)
                sidebar.testDropOnDivider(.tabs(browser.selectedTabsInOrder))
                dump("T2 + T4 dropped on the Pinned line")
                // Reorder in the Pinned section: the pair before P1 (dropping on a selected row is refused).
                log("drop on own row refused: \(!sidebar.testDrop(.tabs(browser.selectedTabsInOrder), on: ids["T4"]!, zone: .before))")
                log("drop before P1: \(sidebar.testDrop(.tabs(browser.selectedTabsInOrder), on: ids["P1"]!, zone: .before))")
                dump("pair moved above P1")
            }),
            (1.5, { capture("pinned") }),
            (0.5, { [self] in
                // Back to Today, out of the folder too: ⇧-click across the Pinned section, drop at the end of Today.
                browser.clearSidebarSelection()
                browser.sidebarClick(ids["W1"]!, .toggle)
                browser.sidebarClick(ids["T3"]!, .range)
                dump("W1 ⌘-clicked, ⇧-click T3 (across the Pinned section)")
                sidebar.testDropAtEnd(.tabs(browser.selectedTabsInOrder))
                dump("dropped at the end of Today")
                browser.sidebarClick(ids["T1"]!, .toggle)
                log("Esc-equivalent clear: \(browser.selectedTabsInOrder.count) -> "); browser.clearSidebarSelection()
                log("  \(browser.selectedTabsInOrder.count)")
            }),
            (1.5, { capture("today") }),
            (0.5, { [self] in browser.toggleFolder(folder) }),
            (1, { [self] in browser.toggleFolder(folder) }),
            (1.5, { capture("reopened"); log("done") }),
        ]
        var t = 0.0
        for (delay, step) in steps { t += delay; DispatchQueue.main.asyncAfter(deadline: .now() + t, execute: step) }
    }
}
