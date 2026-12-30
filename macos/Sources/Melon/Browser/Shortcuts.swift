import AppKit
import Combine

/// Melon's keyboard shortcuts, editable in Settings ▸ Shortcuts the way Arc's are: each command can be given a new
/// key or none, and each says who wins when the page in front wants the same key.
/// - Prefer Melon: the shortcut always runs; the page never sees the key.
/// - Prefer Websites: the page gets the key first; the shortcut runs only if the page doesn't use it.
/// - Use Both: one press goes to the page, a quick second press runs the shortcut.
/// "Doesn't use it" means the page didn't call preventDefault(): the engine hands such keys back (see
/// `MainWindowController.handleUnhandledKey`). When focus is outside a page (sidebar, address field) the
/// shortcut always runs.
enum WebPriority: String, Codable, CaseIterable, Identifiable {
    case melon, website, both
    var id: String { rawValue }
    var title: String {
        switch self {
        case .melon: return t("Prefer Melon")
        case .website: return t("Prefer Websites")
        case .both: return t("Use Both")
        }
    }
    var detail: String {
        switch self {
        case .melon: return t("Melon always handles this shortcut.")
        case .website: return t("The page gets the key first; Melon handles it only if the page doesn't.")
        case .both: return t("Press once for the page, twice quickly for Melon.")
        }
    }
}

/// A key plus modifiers, independent of Shift's effect on the character (⇧⌘[ stays "[").
struct KeyCombo: Codable, Hashable {
    var key: String
    var mods: UInt

    static let relevant: NSEvent.ModifierFlags = [.command, .shift, .option, .control]

    init(_ key: String, _ mods: NSEvent.ModifierFlags = [.command]) {
        self.key = key
        self.mods = mods.intersection(Self.relevant).rawValue
    }

    init?(event: NSEvent) {
        guard event.type == .keyDown else { return nil }
        let flags = event.modifierFlags.intersection(Self.relevant)
        if let special = Self.specialKeys[event.keyCode] {
            key = special
        } else if let c = event.characters(byApplyingModifiers: [])?.lowercased(), !c.isEmpty,
                  c.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) {
            key = c
        } else {
            return nil
        }
        mods = flags.rawValue
    }

    var flags: NSEvent.ModifierFlags { NSEvent.ModifierFlags(rawValue: mods) }

    /// A shortcut needs ⌘, ⌃ or ⌥ (or a function key), so plain typing is never taken.
    var isAssignable: Bool {
        !flags.intersection([.command, .control, .option]).isEmpty || key.hasPrefix("F")
    }

    var display: String {
        var s = ""
        if flags.contains(.control) { s += "⌃" }
        if flags.contains(.option) { s += "⌥" }
        if flags.contains(.shift) { s += "⇧" }
        if flags.contains(.command) { s += "⌘" }
        return s + (key.count == 1 ? Self.shown(key, flags).uppercased() : key == Self.spaceKey ? t("Space") : key)
    }

    /// The same combo as an NSMenuItem key equivalent (empty for keys a menu can't show).
    var menuEquivalent: String {
        switch key {
        case "↑": return String(UnicodeScalar(NSUpArrowFunctionKey)!)
        case "↓": return String(UnicodeScalar(NSDownArrowFunctionKey)!)
        case "←": return String(UnicodeScalar(NSLeftArrowFunctionKey)!)
        case "→": return String(UnicodeScalar(NSRightArrowFunctionKey)!)
        case "⇥": return "\t"
        case "↩": return "\r"
        case Self.spaceKey: return " "
        default: return key.count == 1 ? Self.shown(key, flags) : ""
        }
    }

    /// ⌘= is zoom's key, but Chrome, Safari and Arc all call it ⌘+ (the key's other face), so it's shown as +.
    private static func shown(_ key: String, _ flags: NSEvent.ModifierFlags) -> String {
        key == "=" && !flags.contains(.shift) ? "+" : key
    }

    /// Stored as it is, in every language; shown translated.
    private static let spaceKey = "Space"

    private static let specialKeys: [UInt16: String] = [
        126: "↑", 125: "↓", 123: "←", 124: "→", 48: "⇥", 36: "↩", 76: "↩", 53: "⎋", 51: "⌫", 117: "⌦", 49: Self.spaceKey,
        122: "F1", 120: "F2", 99: "F3", 118: "F4", 96: "F5", 97: "F6", 98: "F7", 100: "F8", 101: "F9", 109: "F10",
        103: "F11", 111: "F12",
    ]
}

/// One command a shortcut can run. `id` is stable (it keys the saved customizations).
struct ShortcutCommand: Identifiable {
    let id: String
    let title: String
    let group: String
    let combo: KeyCombo?
    let priority: WebPriority
    /// The menu item that shows this shortcut, so a customized key shows there too.
    var selector: Selector? = nil
}

@MainActor
final class Shortcuts: ObservableObject {
    static let shared = Shortcuts()

    private struct Custom: Codable {
        var combo: KeyCombo?      // nil with `removed` = no shortcut
        var removed = false
        var priority: WebPriority?
    }

    private static let defaultsKey = "shortcuts.v1"
    @Published private var custom: [String: Custom] = [:]
    /// True while Settings is recording a new key, so the key isn't also run as a shortcut.
    var isRecording = false

    private(set) var commands: [ShortcutCommand] = []

    /// The titles again, in the language now spoken.
    func retitle() { objectWillChange.send(); commands = Self.allCommands() }

    private static func allCommands() -> [ShortcutCommand] {
        typealias W = MainWindowController
        let cmd: NSEvent.ModifierFlags = [.command]
        let cs: NSEvent.ModifierFlags = [.command, .shift]
        let co: NSEvent.ModifierFlags = [.command, .option]
        let cc: NSEvent.ModifierFlags = [.command, .control]
        func c(_ id: String, _ title: String, _ group: String, _ key: String?, _ mods: NSEvent.ModifierFlags = [.command],
               _ p: WebPriority = .melon, _ sel: Selector? = nil) -> ShortcutCommand {
            ShortcutCommand(id: id, title: title, group: group, combo: key.map { KeyCombo($0, mods) }, priority: p, selector: sel)
        }
        var list: [ShortcutCommand] = [
            c("newTab", t("New Tab"), t("Tabs"), "t", cmd, .melon, #selector(W.newTabCommand(_:))),
            c("reopenTab", t("Reopen Closed Tab"), t("Tabs"), "t", cs, .melon, #selector(W.reopenClosedTabCommand(_:))),
            c("closeTab", t("Close Tab"), t("Tabs"), "w", cmd, .melon, #selector(W.closeTabCommand(_:))),
            c("pinTab", t("Pin or Unpin Tab"), t("Tabs"), "d", cmd, .website, #selector(W.togglePinCommand(_:))),
            c("nextTab", t("Next Tab"), t("Tabs"), "↓", co, .melon, #selector(W.selectNextTabCommand(_:))),
            c("previousTab", t("Previous Tab"), t("Tabs"), "↑", co, .melon, #selector(W.selectPrevTabCommand(_:))),
            c("nextTabAlt", t("Next Tab (Alternate)"), t("Tabs"), "]", cs),
            c("previousTabAlt", t("Previous Tab (Alternate)"), t("Tabs"), "[", cs),
            c("moveTabUp", t("Move Tab Up"), t("Tabs"), "↑", cc),
            c("moveTabDown", t("Move Tab Down"), t("Tabs"), "↓", cc),
            c("openLocation", t("Open Location"), t("Tabs"), "l", cmd, .melon, #selector(W.focusAddressCommand(_:))),
            c("openClipboard", t("Open Clipboard URL or Search"), t("Tabs"), "v", co),
            c("copyURL", t("Copy URL"), t("Tabs"), "c", cs, .melon, #selector(W.copyURLCommand(_:))),
            c("newWindow", t("New Window"), t("Windows"), "n", cmd, .melon, #selector(W.newWindowCommand(_:))),
            c("newPrivateWindow", t("New Private Window"), t("Windows"), "n", cs, .melon, #selector(W.newPrivateWindowCommand(_:))),
            c("blankWindow", t("New Blank Window"), t("Windows"), "n", cc),
            c("taskManager", t("Task Manager"), t("Windows"), nil, cmd, .melon, #selector(W.taskManagerCommand(_:))),
            c("closeWindow", t("Close Window"), t("Windows"), "w", cs, .melon, #selector(NSWindow.performClose(_:))),
            c("minimize", t("Minimize"), t("Windows"), "m", cmd, .melon, #selector(NSWindow.performMiniaturize(_:))),
            c("fullScreen", t("Enter Full Screen"), t("Windows"), "f", cc, .melon, #selector(NSWindow.toggleFullScreen(_:))),
            c("newSpace", t("New Space"), t("Spaces"), "n", [.control, .shift], .melon, #selector(W.newSpaceCommand(_:))),
            c("nextSpace", t("Next Space"), t("Spaces"), "→", co, .melon, #selector(W.nextSpaceCommand(_:))),
            c("previousSpace", t("Previous Space"), t("Spaces"), "←", co, .melon, #selector(W.previousSpaceCommand(_:))),
            c("back", t("Back"), t("Page"), "[", cmd, .website, #selector(W.goBackCommand(_:))),
            c("forward", t("Forward"), t("Page"), "]", cmd, .website, #selector(W.goForwardCommand(_:))),
            c("backAlt", t("Back (Alternate)"), t("Page"), "←", cmd, .website),
            c("forwardAlt", t("Forward (Alternate)"), t("Page"), "→", cmd, .website),
            c("reload", t("Reload Page"), t("Page"), "r", cmd, .melon, #selector(W.reloadCommand(_:))),
            c("forceReload", t("Force Reload"), t("Page"), "r", cs, .melon, #selector(W.forceReloadCommand(_:))),
            c("stop", t("Stop"), t("Page"), ".", cmd, .website, #selector(W.stopLoadingCommand(_:))),
            c("find", t("Find…"), t("Page"), "f", cmd, .website, #selector(W.findCommand(_:))),
            c("findNext", t("Find Next"), t("Page"), "g", cmd, .website, #selector(W.findNextCommand(_:))),
            c("findPrevious", t("Find Previous"), t("Page"), "g", cs, .website, #selector(W.findPrevCommand(_:))),
            c("print", t("Print…"), t("Page"), "p", cmd, .website, #selector(W.printCommand(_:))),
            c("save", t("Save"), t("Page"), "s", cmd, .melon, #selector(W.saveCommand(_:))),
            c("openFile", t("Open File…"), t("Page"), "o", cmd, .website, #selector(W.openFileCommand(_:))),
            c("zoomReset", t("Actual Size"), t("Page"), "0", cmd, .website, #selector(W.zoomResetCommand(_:))),
            c("zoomIn", t("Zoom In"), t("Page"), "=", cmd, .website, #selector(W.zoomInCommand(_:))),
            c("zoomOut", t("Zoom Out"), t("Page"), "-", cmd, .website, #selector(W.zoomOutCommand(_:))),
            c("readerMode", t("Reader Mode"), t("Page"), "r", co, .melon, #selector(W.readerModeCommand(_:))),
            c("translatePage", t("Translate Page"), t("Page"), "t", co, .melon, #selector(W.translatePageCommand(_:))),
            c("toggleSidebar", t("Toggle Sidebar"), t("View"), "/", cmd, .both, #selector(W.toggleSidebarCommand(_:))),
            c("toggleSplit", t("Toggle Split View"), t("View"), "\\", cmd, .website, #selector(W.toggleSplitCommand(_:))),
            c("addSplit", t("Add Split View"), t("View"), "=", [.control, .shift]),
            c("screenshot", t("Take Screenshot"), t("View"), "s", cs, .melon, #selector(W.screenshotCommand(_:))),
            c("settings", t("Settings…"), "Melon", ",", cmd, .melon, #selector(W.showSettingsCommand(_:))),
            c("quit", t("Quit Melon"), "Melon", "q", cmd, .melon, #selector(AppDelegate.quitCommand(_:))),
            c("home", t("Home"), t("History"), "h", cs, .melon, #selector(W.homeCommand(_:))),
            c("history", t("Show All History"), t("History"), "y", cmd, .melon, #selector(W.showAllHistoryCommand(_:))),
            c("devTools", t("Toggle Developer Tools"), t("Developer"), "i", co, .melon, #selector(W.toggleDevToolsCommand(_:))),
            c("viewSource", t("View Source"), t("Developer"), "u", co, .melon, #selector(W.viewSourceCommand(_:))),
        ]
        for n in 1...9 {
            list.append(c("tab\(n)", n == 9 ? t("Go to Last Tab") : t("Go to Tab {n}", ["n": n]), t("Tabs"), "\(n)"))
        }
        for n in 1...9 {
            list.append(c("space\(n)", n == 9 ? t("Go to Last Space") : t("Go to Space {n}", ["n": n]), t("Spaces"), "\(n)", [.control]))
        }
        return list
    }

    private init() {
        commands = Self.allCommands()
        if let data = UserDefaults.standard.data(forKey: Self.defaultsKey),
           let saved = try? JSONDecoder().decode([String: Custom].self, from: data) {
            custom = saved
        }
    }

    // MARK: Reading

    func command(_ id: String) -> ShortcutCommand? { commands.first { $0.id == id } }

    func combo(for id: String) -> KeyCombo? {
        if let c = custom[id] { return c.removed ? nil : (c.combo ?? command(id)?.combo) }
        return command(id)?.combo
    }

    /// " (⌘/)" for a tooltip, following what the person chose; empty when the command has no key.
    func hint(_ id: String) -> String { combo(for: id).map { " (\($0.display))" } ?? "" }

    func priority(for id: String) -> WebPriority {
        custom[id]?.priority ?? command(id)?.priority ?? .melon
    }

    func isCustomized(_ id: String) -> Bool {
        guard let c = custom[id], let def = command(id) else { return false }
        return c.removed || (c.combo != nil && c.combo != def.combo) || (c.priority != nil && c.priority != def.priority)
    }

    /// The command a key runs. When two share a key (a conflict Settings flags), the first in the list wins.
    func command(for combo: KeyCombo) -> ShortcutCommand? {
        if let c = commands.first(where: { self.combo(for: $0.id) == combo }) { return c }
        // ⌘+ means the same as ⌘=: on US-style keyboards it's typed as ⇧⌘=, and on layouts where + has its own key
        // (French, Swiss, Nordic…) the key itself reads "+", with or without ⇧.
        if combo.key == "=", combo.flags.contains(.shift) { return command(for: KeyCombo("=", combo.flags.subtracting(.shift))) }
        if combo.key == "+" { return command(for: KeyCombo("=", combo.flags.subtracting(.shift))) }
        return nil
    }

    /// Other commands bound to the same key as `id`.
    func conflicts(for id: String) -> [ShortcutCommand] {
        guard let mine = combo(for: id) else { return [] }
        return commands.filter { $0.id != id && combo(for: $0.id) == mine }
    }

    // MARK: Changing

    func setCombo(_ combo: KeyCombo, for id: String) {
        var c = custom[id] ?? Custom()
        c.combo = combo; c.removed = false
        custom[id] = c
        save()
    }

    func remove(_ id: String) {
        var c = custom[id] ?? Custom()
        c.combo = nil; c.removed = true
        custom[id] = c
        save()
    }

    func setPriority(_ p: WebPriority, for id: String) {
        var c = custom[id] ?? Custom()
        c.priority = p
        custom[id] = c
        save()
    }

    func reset(_ id: String) {
        custom[id] = nil
        save()
    }

    func resetAll() {
        custom = [:]
        save()
    }

    private func save() {
        if let data = try? JSONEncoder().encode(custom) { UserDefaults.standard.set(data, forKey: Self.defaultsKey) }
        applyToMenu()
    }

    /// Show the current keys in the menu bar (menu items only display them; the key monitor runs them).
    func applyToMenu() {
        guard let main = NSApp.mainMenu else { return }
        var bySelector: [Selector: ShortcutCommand] = [:]
        for c in commands { if let s = c.selector { bySelector[s] = c } }
        func walk(_ menu: NSMenu) {
            for item in menu.items {
                if let sub = item.submenu { walk(sub) }
                guard let action = item.action else { continue }
                // Window ▸ Go to Tab ▸ 1…9 share one action; the tag says which "tab<n>" shortcut each one shows.
                let id: String
                if action == #selector(MainWindowController.goToTabNumberCommand(_:)) { id = "tab\(item.tag)" }
                else if action == #selector(MainWindowController.goToSpaceNumberCommand(_:)) { id = "space\(item.tag)" }
                else if let c = bySelector[action] { id = c.id }
                else { continue }
                let combo = self.combo(for: id)
                item.keyEquivalent = combo?.menuEquivalent ?? ""
                item.keyEquivalentModifierMask = combo?.flags ?? []
            }
        }
        walk(main)
    }

    // MARK: Use Both

    private var lastPress: (combo: KeyCombo, at: Date)?
    /// For Use Both: true when this press follows the same key quickly enough to be the "second press".
    func isSecondPress(_ combo: KeyCombo) -> Bool {
        if let last = lastPress, last.combo == combo, Date().timeIntervalSince(last.at) < 0.45 {
            lastPress = nil   // a third press starts over
            return true
        }
        lastPress = (combo, Date())
        return false
    }
    func clearPress() { lastPress = nil }
}
