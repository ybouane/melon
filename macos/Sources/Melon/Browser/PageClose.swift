import AppKit

/// Asking pages before they close, as every browser does: closing a tab, closing a window and quitting run each
/// page's beforeunload, so a page with unsaved work can show "Leave site?". Pages are asked one at a time, so their
/// dialogs never stack. Choosing Stay on any of them cancels the whole close.
///
/// A page can't hold Melon hostage: Chromium answers for a page stuck in its handler after a short timeout, a page
/// that keeps opening dialogs can be told to stop (the engine offers that from its second dialog), and if a page
/// still hasn't answered after a few seconds Melon says which one and offers to close anyway.
@MainActor
enum PageCloser {
    /// How long a page may take to answer before Melon offers to close it anyway.
    static var patience: TimeInterval = 4

    /// Ask `pages` in turn; `done(true)` when every one agreed (or was closed anyway). `done` runs synchronously
    /// when no page has anything to say, so a caller can tell that apart from waiting.
    static func ask(_ pages: [(view: NSView, title: String)], done: @escaping (Bool) -> Void) {
        guard let engine = EngineBridge.shared.engine, engine.requestClose != nil else { done(true); return }
        var queue = pages[...]
        func next() {
            guard let page = queue.popFirst() else { done(true); return }
            var answered = false
            engine.requestClose?(page.view) { ok in
                guard !answered else { return }
                answered = true
                if ok { next() } else { done(false) }
            }
            if !answered { watch(page) { answered } close: { ok in
                guard !answered else { return }
                answered = true
                if ok { next() } else { done(false) }
            } }
        }
        next()
    }

    /// If the page hasn't answered within `patience`, offer to close it anyway. While a dialog is up (the page's own
    /// "Leave site?", or ours) the clock waits, so the user is never rushed.
    private static func watch(_ page: (view: NSView, title: String), answered: @escaping () -> Bool,
                              close: @escaping (Bool) -> Void) {
        DispatchQueue.main.asyncAfter(deadline: .now() + patience) {
            guard !answered() else { return }
            if NSApp.modalWindow != nil { watch(page, answered: answered, close: close); return }
            let a = NSAlert()
            a.alertStyle = .warning
            a.messageText = t("“{title}” isn’t responding", ["title": page.title])
            a.informativeText = t("Melon is waiting for this page before it can close. You can close it anyway; changes on the page may be lost.")
            a.addButton(withTitle: t("Close Anyway"))
            a.addButton(withTitle: t("Wait"))
            a.addButton(withTitle: t("Cancel"))
            switch a.runModal() {
            case .alertFirstButtonReturn: close(true)
            case .alertSecondButtonReturn: watch(page, answered: answered, close: close)
            default: close(false)
            }
        }
    }
}

/// Chrome's Page Unresponsive: when the page in front stops answering, a sheet names it and offers to exit it (its
/// renderer is ended and the tab shows that it stopped) or wait. It goes away by itself if the page recovers.
@MainActor
final class HungPageController {
    static let shared = HungPageController()
    private var alerts: [ObjectIdentifier: NSAlert] = [:]

    func update(view: NSView, hung: Bool) {
        let key = ObjectIdentifier(view)
        if !hung {
            if let a = alerts.removeValue(forKey: key), let w = a.window.sheetParent { w.endSheet(a.window, returnCode: .abort) }
            return
        }
        guard alerts[key] == nil, let window = view.window ?? NSApp.keyWindow, window.attachedSheet == nil else { return }
        let title = (window.windowController as? MainWindowController)?.browser.loadedPages.first { $0.view === view }?.title
        let a = NSAlert()
        a.alertStyle = .warning
        a.messageText = title.map { t("“{value}” isn’t responding", ["value": $0]) } ?? t("This page isn’t responding")
        a.informativeText = t("You can wait for it, or exit the page. Exiting loses anything unsaved on it.")
        a.addButton(withTitle: t("Exit Page"))
        a.addButton(withTitle: t("Wait"))
        alerts[key] = a
        A11y.announce(a.messageText)
        a.beginSheetModal(for: window) { [weak self, weak view] r in
            self?.alerts[key] = nil
            guard let view else { return }
            switch r {
            case .alertFirstButtonReturn: EngineBridge.shared.engine?.terminateRenderer?(view)
            case .alertSecondButtonReturn: EngineBridge.shared.engine?.waitForUnresponsive?(view)
            default: break   // the page recovered
            }
        }
    }
}
