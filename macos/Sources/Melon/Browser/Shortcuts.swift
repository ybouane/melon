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
        case .melon: return "Prefer Melon"
        case .website: return "Prefer Websites"
        case .both: return "Use Both"
        }
    }
    var detail: String {
        switch self {
        case .melon: return "Melon always handles this shortcut."
        case .website: return "The page gets the key first; Melon handles it only if the page doesn't."
        case .both: return "Press once for the page, twice quickly for Melon."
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
        return s + (key.count == 1 ? Self.shown(key, flags).uppercased() : key)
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
        case "Space": return " "
        default: return key.count == 1 ? Self.shown(key, flags) : ""
        }
    }

    /// ⌘= is zoom's key, but Chrome, Safari and Arc all call it ⌘+ (the key's other face), so it's shown as +.
    private static func shown(_ key: String, _ flags: NSEvent.ModifierFlags) -> String {
        key == "=" && !flags.contains(.shift) ? "+" : key
    }

    private static let specialKeys: [UInt16: String] = [
        126: "↑", 125: "↓", 123: "←", 124: "→", 48: "⇥", 36: "↩", 76: "↩", 53: "⎋", 51: "⌫", 117: "⌦", 49: "Space",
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

    let commands: [ShortcutCommand]

    private init() {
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
            c("newTab", "New Tab", "Tabs", "t", cmd, .melon, #selector(W.newTabCommand(_:))),
            c("reopenTab", "Reopen Closed Tab", "Tabs", "t", cs, .melon, #selector(W.reopenClosedTabCommand(_:))),
            c("closeTab", "Close Tab", "Tabs", "w", cmd, .melon, #selector(W.closeTabCommand(_:))),
            c("pinTab", "Pin or Unpin Tab", "Tabs", "d", cmd, .website, #selector(W.togglePinCommand(_:))),
            c("nextTab", "Next Tab", "Tabs", "↓", co, .melon, #selector(W.selectNextTabCommand(_:))),
            c("previousTab", "Previous Tab", "Tabs", "↑", co, .melon, #selector(W.selectPrevTabCommand(_:))),
            c("nextTabAlt", "Next Tab (Alternate)", "Tabs", "]", cs),
            c("previousTabAlt", "Previous Tab (Alternate)", "Tabs", "[", cs),
            c("moveTabUp", "Move Tab Up", "Tabs", "↑", cc),
            c("moveTabDown", "Move Tab Down", "Tabs", "↓", cc),
            c("openLocation", "Open Location", "Tabs", "l", cmd, .melon, #selector(W.focusAddressCommand(_:))),
            c("openClipboard", "Open Clipboard URL or Search", "Tabs", "v", co),
            c("copyURL", "Copy URL", "Tabs", "c", cs, .melon, #selector(W.copyURLCommand(_:))),
            c("newWindow", "New Window", "Windows", "n", cmd, .melon, #selector(W.newWindowCommand(_:))),
            c("newPrivateWindow", "New Private Window", "Windows", "n", cs, .melon, #selector(W.newPrivateWindowCommand(_:))),
            c("blankWindow", "New Blank Window", "Windows", "n", cc),
            c("taskManager", "Task Manager", "Windows", nil, cmd, .melon, #selector(W.taskManagerCommand(_:))),
            c("closeWindow", "Close Window", "Windows", "w", cs, .melon, #selector(NSWindow.performClose(_:))),
            c("minimize", "Minimize", "Windows", "m", cmd, .melon, #selector(NSWindow.performMiniaturize(_:))),
            c("fullScreen", "Enter Full Screen", "Windows", "f", cc, .melon, #selector(NSWindow.toggleFullScreen(_:))),
            c("newSpace", "New Space", "Spaces", "n", [.control, .shift], .melon, #selector(W.newSpaceCommand(_:))),
            c("nextSpace", "Next Space", "Spaces", "→", co, .melon, #selector(W.nextSpaceCommand(_:))),
            c("previousSpace", "Previous Space", "Spaces", "←", co, .melon, #selector(W.previousSpaceCommand(_:))),
            c("back", "Back", "Page", "[", cmd, .website, #selector(W.goBackCommand(_:))),
            c("forward", "Forward", "Page", "]", cmd, .website, #selector(W.goForwardCommand(_:))),
            c("backAlt", "Back (Alternate)", "Page", "←", cmd, .website),
            c("forwardAlt", "Forward (Alternate)", "Page", "→", cmd, .website),
            c("reload", "Reload Page", "Page", "r", cmd, .melon, #selector(W.reloadCommand(_:))),
            c("forceReload", "Force Reload", "Page", "r", cs, .melon, #selector(W.forceReloadCommand(_:))),
            c("stop", "Stop", "Page", ".", cmd, .website, #selector(W.stopLoadingCommand(_:))),
            c("find", "Find…", "Page", "f", cmd, .website, #selector(W.findCommand(_:))),
            c("findNext", "Find Next", "Page", "g", cmd, .website, #selector(W.findNextCommand(_:))),
            c("findPrevious", "Find Previous", "Page", "g", cs, .website, #selector(W.findPrevCommand(_:))),
            c("print", "Print…", "Page", "p", cmd, .website, #selector(W.printCommand(_:))),
            c("save", "Save", "Page", "s", cmd, .melon, #selector(W.saveCommand(_:))),
            c("openFile", "Open File…", "Page", "o", cmd, .website, #selector(W.openFileCommand(_:))),
            c("zoomReset", "Actual Size", "Page", "0", cmd, .website, #selector(W.zoomResetCommand(_:))),
            c("zoomIn", "Zoom In", "Page", "=", cmd, .website, #selector(W.zoomInCommand(_:))),
            c("zoomOut", "Zoom Out", "Page", "-", cmd, .website, #selector(W.zoomOutCommand(_:))),
            c("readerMode", "Reader Mode", "Page", "r", co, .melon, #selector(W.readerModeCommand(_:))),
            c("translatePage", "Translate Page", "Page", "t", co, .melon, #selector(W.translatePageCommand(_:))),
            c("toggleSidebar", "Toggle Sidebar", "View", "/", cmd, .both, #selector(W.toggleSidebarCommand(_:))),
            c("toggleSplit", "Toggle Split View", "View", "\\", cmd, .website, #selector(W.toggleSplitCommand(_:))),
            c("addSplit", "Add Split View", "View", "=", [.control, .shift]),
            c("screenshot", "Take Screenshot", "View", "s", cs, .melon, #selector(W.screenshotCommand(_:))),
            c("settings", "Settings…", "Melon", ",", cmd, .melon, #selector(W.showSettingsCommand(_:))),
            c("quit", "Quit Melon", "Melon", "q", cmd, .melon, #selector(AppDelegate.quitCommand(_:))),
            c("home", "Home", "History", "h", cs, .melon, #selector(W.homeCommand(_:))),
            c("history", "Show All History", "History", "y", cmd, .melon, #selector(W.showAllHistoryCommand(_:))),
            c("devTools", "Toggle Developer Tools", "Developer", "i", co, .melon, #selector(W.toggleDevToolsCommand(_:))),
            c("viewSource", "View Source", "Developer", "u", co, .melon, #selector(W.viewSourceCommand(_:))),
        ]
        for n in 1...9 {
            list.append(c("tab\(n)", n == 9 ? "Go to Last Tab" : "Go to Tab \(n)", "Tabs", "\(n)"))
        }
        for n in 1...9 {
            list.append(c("space\(n)", n == 9 ? "Go to Last Space" : "Go to Space \(n)", "Spaces", "\(n)", [.control]))
        }
        commands = list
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
