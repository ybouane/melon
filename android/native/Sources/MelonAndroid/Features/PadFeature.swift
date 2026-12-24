import Foundation
import MelonKit
import Observation

/// The Swift side of the tablet layout (the iPad's PadRootView): the sidebar, split view, command bar and the hardware
/// keyboard. The rules are `AppModel`'s, shared with the iPad.
enum PadFeature {
    private struct Flag: Decodable { var on: Bool }
    private struct WindowSize: Decodable { var width: Double; var height: Double }
    private struct Resize: Decodable { var width: Double; var start: Double }
    private struct Width: Decodable { var width: Double }
    private struct Search: Decodable { var newTab: Bool }
    private struct Key: Decodable {
        /// "t", "[", "1"…
        var key: String
        var ctrl: Bool
        var meta: Bool
        var shift: Bool
    }

    private static var model: AppModel { AppHost.model! }
    private static var lastSpace = ""
    private static var lastRoute: Route?
    private static var lastSpaces: [String] = []

    static func register() {
        Bridge.action("pad.layout") { (p: Flag) in
            remember()
            model.padLayout = p.on
            guard p.on else { return }
            model.isDrawerPresented = false
            model.padSelectListedSpace()
        }
        Bridge.action("pad.window") { (p: WindowSize) in
            model.padPortrait = p.height > p.width
            model.padFloating = p.width < AppModel.padSideBySideWidth
        }
        Bridge.action("pad.dismissSidebar") { model.padDismissSidebarOverlay() }
        // A swipe in from the left edge: the sidebar as a popover over the page.
        Bridge.action("pad.peek") {
            Haptics.tap()
            model.padPeek = true
        }
        Bridge.action("pad.resize") { (p: Resize) in
            model.padSidebarWidth = AppModel.padSidebarDragWidth(p.width)
            if model.padEndSidebarResize(from: p.start) {
                Haptics.tap()
                model.padSidebarVisible = false
            }
        }
        Bridge.action("pad.width") { (p: Width) in
            model.padSidebarWidth = min(AppModel.padSidebarMaxWidth, max(AppModel.padSidebarMinWidth, p.width))
        }
        Bridge.action("pad.split") { model.togglePadSplit() }
        Bridge.action("pad.focusOther") { model.focusOtherPane() }
        Bridge.action("pad.closeSplit") { model.closePadSplit() }
        Bridge.action("pad.search") { (p: Search) in model.showSearch(newTab: p.newTab) }
        // The title of a web pane's strip.
        Bridge.topic("pad.title") { (p: BrowserPageFeature.Ref) -> String in
            let title = model.title(for: p.tab)
            return title.isEmpty ? (model.livePage(p.tab)?.displayHost ?? "") : title
        }
        // Whether a key press is one of the app's (answered at once, so it doesn't also reach what has the keyboard).
        Bridge.immediate("pad.shortcut") { (p: Key) -> Bool in
            guard let shortcut = shortcut(p) else { return false }
            Task { model.perform(shortcut) }
            return true
        }
        watch()
    }

    /// The iPad's ⌘ is Ctrl (or the Search key) here. A terminal keeps every Ctrl key: there the app's are with Shift.
    private static func shortcut(_ p: Key) -> AppShortcut? {
        guard p.ctrl || p.meta else { return nil }
        var terminal = false
        if case .tool(let id)? = model.route { terminal = model.directory.tab(id: id)?.toolKind == .terminal }
        if terminal, !p.meta, !p.shift { return nil }
        // Keys with no shifted meaning of their own.
        let plain = !p.shift || (terminal && !p.meta)
        let page = model.currentRef != nil
        switch p.key {
        case "[": return p.shift ? .previousTab : page ? .back : nil
        case "]": return p.shift ? .nextTab : page ? .forward : nil
        case "s": return p.ctrl && p.meta ? .sidebar : p.shift ? .spaces : nil
        case "\\": return p.shift ? .spaces : .splitView
        case "t": return plain ? .newTab : nil
        case "w": return plain && page ? .closeTab : nil
        case "r": return plain && page ? .reload : nil
        case "l": return plain ? .openLocation : nil
        case "/": return plain ? .sidebar : nil
        default:
            guard plain, let n = Int(p.key), (1...9).contains(n) else { return nil }
            return .tab(n)
        }
    }

    // MARK: What follows the Space and the route (PadRootView's onChange)

    private static func remember() {
        lastSpace = model.selectedSpaceId
        lastRoute = model.route
        lastSpaces = model.spaceIds
    }

    private static func watch() {
        withObservationTracking {
            _ = model.selectedSpaceId
            _ = model.route
            _ = model.spaceIds
        } onChange: {
            Task { @MainActor in
                follow()
                watch()
            }
        }
    }

    private static func follow() {
        guard model.padLayout else { return }
        if model.selectedSpaceId != lastSpace {
            lastSpace = model.selectedSpaceId
            model.padShowRecentTab(of: lastSpace)
        }
        if model.route != lastRoute {
            lastRoute = model.route
            model.padRouteChanged()
        }
        if model.spaceIds != lastSpaces {
            lastSpaces = model.spaceIds
            model.padSelectListedSpace()
        }
    }
}
