import AppKit

/// Settings ▸ Language, applied while Melon runs. SwiftUI views redraw by themselves (L10n.Changes); this turns around
/// and re-titles what AppKit, Chromium and the loaded pages hold.
@MainActor
enum LanguageSwitch {
    static func apply(previous: [String: Any]) {
        let language = L10n.language
        EngineBridge.shared.engine?.setUILanguage?(["zh-Hans": "zh-CN", "en": "en-US"][language] ?? language)
        let direction: NSUserInterfaceLayoutDirection = L10n.isRightToLeft ? .rightToLeft : .leftToRight
        for window in NSApp.windows {
            mirror(window, direction)
            if !window.title.isEmpty { window.title = L10n.retranslated(window.title, from: previous) }
        }
        for controller in MainWindowController.all { controller.languageChanged(previous: previous) }
        A11yState.shared.refresh()
    }

    private static func mirror(_ window: NSWindow, _ direction: NSUserInterfaceLayoutDirection) {
        // NSWindow has the setter without declaring it.
        let set = NSSelectorFromString("setUserInterfaceLayoutDirection:")
        if window.responds(to: set) {
            typealias Setter = @convention(c) (AnyObject, Selector, Int) -> Void
            unsafeBitCast(window.method(for: set), to: Setter.self)(window, set, direction.rawValue)
        }
        func walk(_ view: NSView) {
            view.userInterfaceLayoutDirection = direction
            view.needsLayout = true
            view.subviews.forEach(walk)
        }
        if let frame = window.contentView?.superview ?? window.contentView {
            walk(frame)
            frame.layoutSubtreeIfNeeded()
        }
    }
}
