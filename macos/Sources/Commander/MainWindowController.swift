import AppKit
import SwiftUI

/// The main window (PLAN.md §1.3, §16). AppKit-cored NSSplitViewController with three items:
/// native SwiftUI sidebar | web content area | native SwiftUI right rail. The two chrome items
/// are the fixed elements (§1.3); the center is the splittable web content.
@MainActor
final class MainWindowController: NSWindowController {
    private let model = AppModel()
    private var content: WebContentHosting?

    convenience init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Commander"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.center()
        window.setFrameAutosaveName("CommanderMainWindow")
        self.init(window: window)
        buildUI()
        model.start()
    }

    private func buildUI() {
        let split = NSSplitViewController()

        // 1) Left sidebar — native SwiftUI (§4, §5).
        let sidebar = NSHostingController(rootView: SidebarView(model: model))
        let sidebarItem = NSSplitViewItem(sidebarWithViewController: sidebar)
        sidebarItem.minimumThickness = 200
        sidebarItem.maximumThickness = 360
        sidebarItem.canCollapse = true
        split.addSplitViewItem(sidebarItem)

        // 2) Center — the web content area (engine in prod, WKWebView dev host).
        let content = WebContentFactory.make()
        self.content = content
        let contentVC = NSViewController()
        contentVC.view = content.view
        let contentItem = NSSplitViewItem(viewController: contentVC)
        contentItem.minimumThickness = 480
        split.addSplitViewItem(contentItem)
        content.load(WebContentFactory.contentURL())

        // 3) Right widget rail — native SwiftUI (§4, §13).
        let rail = NSHostingController(rootView: RightRailView(model: model))
        let railItem = NSSplitViewItem(viewController: rail)
        railItem.minimumThickness = 52
        railItem.maximumThickness = 52
        railItem.canCollapse = true
        split.addSplitViewItem(railItem)

        window?.contentViewController = split
    }
}
