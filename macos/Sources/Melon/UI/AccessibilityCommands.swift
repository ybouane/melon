import AppKit

/// Menu-bar entries for shortcuts that already work via the key monitor but were not discoverable in the
/// menus (⌘1…9, ⌃⌘↑/↓, ⌘⇧S), plus the `--melon-dump-ax` accessibility-tree dump.
extension MainWindowController {
    @objc func goToTabNumberCommand(_ sender: NSMenuItem) { browser.selectTab(number: sender.tag) }
    @objc func moveTabUpCommand(_ sender: Any?) { if let a = browser.activeTabId { browser.moveTab(a, by: -1) } }
    @objc func moveTabDownCommand(_ sender: Any?) { if let a = browser.activeTabId { browser.moveTab(a, by: 1) } }
}

enum AccessibilityMenu {
    /// Adds "Go to Tab ▸ 1…9", Move Tab Up/Down to the Window menu, and "Take Screenshot…" to View.
    @MainActor static func install(window: NSMenu, view: NSMenu, target wc: AnyObject) {
        let goItem = NSMenuItem(title: L10n.t("Go to Tab"), action: nil, keyEquivalent: "")
        let go = NSMenu(title: L10n.t("Go to Tab")); goItem.submenu = go
        for n in 1...9 {
            let it = NSMenuItem(title: n == 9 ? L10n.t("Last Tab") : L10n.t("Tab {n}", ["n": n]), action: #selector(MainWindowController.goToTabNumberCommand(_:)), keyEquivalent: "\(n)")
            it.keyEquivalentModifierMask = [.command]; it.tag = n; it.target = wc
            go.addItem(it)
        }
        window.addItem(goItem)
        let up = NSMenuItem(title: L10n.t("Move Tab Up"), action: #selector(MainWindowController.moveTabUpCommand(_:)), keyEquivalent: String(UnicodeScalar(NSUpArrowFunctionKey)!))
        up.keyEquivalentModifierMask = [.command, .control]; up.target = wc
        let down = NSMenuItem(title: L10n.t("Move Tab Down"), action: #selector(MainWindowController.moveTabDownCommand(_:)), keyEquivalent: String(UnicodeScalar(NSDownArrowFunctionKey)!))
        down.keyEquivalentModifierMask = [.command, .control]; down.target = wc
        window.addItem(up); window.addItem(down)
        view.addItem(.separator())
        let shot = NSMenuItem(title: L10n.t("Take Screenshot…"), action: #selector(MainWindowController.screenshotCommand(_:)), keyEquivalent: "s")
        shot.keyEquivalentModifierMask = [.command, .shift]; shot.target = wc
        view.addItem(shot)
    }
}

/// Dev tool: prints the accessibility tree of the main window to stderr (launch with `--melon-dump-ax`,
/// or send SIGUSR2 to a running Melon). Walks AppKit's real AX hierarchy (NSAccessibility), so it shows
/// exactly what VoiceOver sees for the native chrome (SwiftUI hosting views included).
@MainActor enum AXDump {
    private static var usr2: DispatchSourceSignal?

    /// `--melon-dump-ax` dumps ~6 s after launch (and again at ~12 s, once tabs have loaded); SIGUSR2 dumps on demand.
    static func install(for wc: MainWindowController) {
        signal(SIGUSR2, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: SIGUSR2, queue: .main)
        src.setEventHandler { [weak wc] in dump(window: wc?.window, label: "(SIGUSR2)") }
        src.resume(); usr2 = src
        if CommandLine.arguments.contains("--melon-dump-ax") {
            for t in [6.0, 12.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + t) { [weak wc] in dump(window: wc?.window, label: "(+\(Int(t))s)") }
            }
        }
    }

    static func dump(window: NSWindow?, label: String = "") {
        guard let window else { FileHandle.standardError.write(Data("[ax] no window\n".utf8)); return }
        var out = "[ax] ===== accessibility tree \(label) window=\"\(window.title)\" =====\n"
        walk(window, depth: 0, into: &out)
        out += "[ax] ===== end (reduceMotion=\(A11y.reduceMotion) reduceTransparency=\(A11y.reduceTransparency) increaseContrast=\(A11y.increaseContrast) voiceOver=\(NSWorkspace.shared.isVoiceOverEnabled)) =====\n"
        FileHandle.standardError.write(Data(out.utf8))
    }

    private static func walk(_ el: Any, depth: Int, into out: inout String) {
        guard depth < 40, let obj = el as? NSObject else { return }
        func attr(_ a: NSAccessibility.Attribute) -> Any? { obj.accessibilityAttributeValue(a) }
        func str(_ a: NSAccessibility.Attribute) -> String? {
            if let s = attr(a) as? String, !s.isEmpty { return s }
            if let n = attr(a) as? NSNumber { return n.stringValue }
            return nil
        }
        var line = String(repeating: "  ", count: depth)
        let role = (str(.role) ?? "?").replacingOccurrences(of: "AX", with: "")
        line += role
        if let sub = str(.subrole) { line += "/" + sub.replacingOccurrences(of: "AX", with: "") }
        let label = str(.description), title = str(.title)
        if let l = label { line += " label=\"\(l)\"" } else if let t = title { line += " title=\"\(t)\"" }
        if let v = str(.value), v.count < 120 { line += " value=\"\(v)\"" }
        if let h = str(.help) { line += " help=\"\(h)\"" }
        if (attr(.selected) as? Bool) == true { line += " [selected]" }
        if (attr(.enabled) as? Bool) == false { line += " [disabled]" }
        if ["Button", "Image", "CheckBox", "RadioButton", "MenuButton", "PopUpButton"].contains(role), label == nil, title == nil {
            line += "  <-- MISSING LABEL"
        }
        out += line + "\n"
        for k in (attr(.children) as? [Any]) ?? [] { walk(k, depth: depth + 1, into: &out) }
    }
}
