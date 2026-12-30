import Foundation
import Observation
import MelonKit

/// The terminal keyboard without its drawing: which keys each layer has and what pressing them does. The iPhone's
/// `TerminalKeyboardView` and Android's draw these rows and report the touches.
///
/// iPad: a MacBook-style ANSI keyboard (function row, number row, modifiers both sides, an inverted-T of arrows) scaled to
/// the width. iPhone: QWERTY with the terminal keys above and navigation below. Fn swaps the function row (iPad) or the top
/// and bottom rows (iPhone). Shift, Ctrl, Alt, Cmd and Fn each tap for the next key, double-tap to lock, or hold to use
/// while held.

// MARK: Key definitions

struct KeyDef {
    enum Action {
        case char                    // types `label` (shifted: `shifted`, or the capital)
        case send(TerminalKey)
        case mod(ModKind)
        case caps                    // Caps Lock, or Ctrl / Esc when remapped
        case page(Int)               // iPhone: 0 letters, 1 symbols, 2 more symbols
        case shortcut(Int)           // a customizable key of the Fn layer
        case space
        case spacer
    }
    var id: String
    var label = ""
    /// Shown small above the label.
    var top: String?
    /// Typed on a flick down.
    var flick: String?
    var shifted: String?
    var symbol: String?
    var action: Action = .char
    var weight: CGFloat = 1
    var isModifier = false
    var repeats = false
    var longPress: TerminalKey?
    /// Two half-height keys, one above the other (the arrow cluster's up and down).
    var stack: [KeyDef] = []
    /// The top text is big and the label small (⌃ over "control").
    var bigTop = false
    var a11y: String?
}

struct TerminalKeyRow {
    var keys: [KeyDef]
    var height: CGFloat = 1
    /// The row scrolls sideways when its keys do not fit (iPhone function keys).
    var scrolls = false
}

// MARK: The keyboard

@MainActor
final class TerminalKeyboardModel {
    nonisolated static let capsActionKey = "terminal.capsAction"
    nonisolated static let shortcutsKey = "terminal.fnShortcuts"
    static let defaultShortcuts = ["^C", "^D", "^Z", "^L", "^R", "copy", "paste", "home", "end", "pgup", "pgdn", "del"]

    let isPad: Bool
    private let onKey: (TerminalKey) -> Void
    /// The keys themselves changed (another layer, another shortcut): take `rows` again.
    var onRebuild: (() -> Void)?
    /// Only how the keys look changed (a modifier).
    var onRefresh: (() -> Void)?
    private var states: [ModKind: ModState] = [:]
    private var lastTap: [ModKind: Date] = [:]
    private var pressActivated: Set<ModKind> = []
    private var page = 0

    init(isPad: Bool, onKey: @escaping (TerminalKey) -> Void) {
        self.isPad = isPad
        self.onKey = onKey
    }

    // MARK: State

    func state(_ k: ModKind) -> ModState { states[k] ?? .off }

    /// Ctrl and Alt are owned by the terminal; it tells the keyboard when they change or are used up.
    func setMod(_ kind: ModKind, _ s: ModState) {
        guard state(kind) != s else { return }
        states[kind] = s
        onRefresh?()
    }

    private func change(_ kind: ModKind, to s: ModState) {
        guard state(kind) != s else { return }
        states[kind] = s
        if kind == .ctrl || kind == .alt { onKey(.setMod(kind, s)) }
        if kind == .fn { onRebuild?() }
        onRefresh?()
    }

    private func modDown(_ k: ModKind) {
        let now = Date()
        switch state(k) {
        case .off:
            pressActivated.insert(k)
            change(k, to: .once)
        case .once:
            if let t = lastTap[k], now.timeIntervalSince(t) < 0.4 { change(k, to: .locked) } else { change(k, to: .off) }
        case .locked:
            change(k, to: .off)
        }
        lastTap[k] = now
    }

    private func modUp(_ k: ModKind, held: TimeInterval) {
        defer { pressActivated.remove(k) }
        // Held: the modifier was only for as long as the finger stayed.
        if held > 0.4, pressActivated.contains(k), state(k) == .once { change(k, to: .off) }
    }

    /// A key was typed: what was on for one key goes off.
    private func used() {
        for k in [ModKind.shift, .cmd, .fn] where state(k) == .once { change(k, to: .off) }
    }

    /// How a key looks now: its modifier light, whether a letter is shown as a capital, and the symbol of Shift.
    func look(_ def: KeyDef) -> (mod: ModState, uppercase: Bool, symbol: String?) {
        switch def.action {
        case .mod(let k):
            var symbol: String?
            if k == .shift { symbol = state(.shift) == .locked ? "capslock.fill" : state(.shift) == .once ? "shift.fill" : "shift" }
            return (state(k), false, symbol)
        case .caps:
            return (capsAction == "ctrl" ? state(.ctrl) : (state(.shift) == .locked ? .locked : .off), false, nil)
        case .char:
            return (.off, state(.shift) != .off, nil)
        default:
            return (.off, false, nil)
        }
    }

    private var capsAction: String { UserDefaults.standard.string(forKey: Self.capsActionKey) ?? "caps" }

    // MARK: Layouts

    /// The keys to draw, each with an id of its own.
    func rows() -> [TerminalKeyRow] {
        var rows = isPad ? padRows() : phoneRows()
        // The same character can be on two rows (the "/" above and in the symbols): every key needs its own id.
        var seen: [String: Int] = [:]
        func unique(_ d: inout KeyDef) {
            let n = seen[d.id, default: 0]
            seen[d.id] = n + 1
            if n > 0 { d.id += "#\(n)" }
        }
        for r in rows.indices {
            for k in rows[r].keys.indices {
                unique(&rows[r].keys[k])
                for s in rows[r].keys[k].stack.indices { unique(&rows[r].keys[k].stack[s]) }
            }
        }
        return rows
    }

    private static func key(_ c: String, flick: String? = nil, weight: CGFloat = 1) -> KeyDef {
        var k = KeyDef(id: "k." + c, label: c, top: flick, flick: flick, shifted: flick, weight: weight)
        k.a11y = c
        return k
    }

    private static func letters(_ s: String, digits: Bool = false) -> [KeyDef] {
        let nums = Array("1234567890")
        return s.enumerated().map { i, ch in
            var k = KeyDef(id: "k." + String(ch), label: String(ch))
            if digits, i < nums.count { k.top = String(nums[i]); k.flick = String(nums[i]) }
            return k
        }
    }

    private static func send(_ id: String, _ label: String, _ key: TerminalKey, weight: CGFloat = 1, symbol: String? = nil,
                             a11y: String? = nil, repeats: Bool = false, modifier: Bool = true) -> KeyDef {
        var k = KeyDef(id: id, label: symbol == nil ? label : "", symbol: symbol, action: .send(key), weight: weight)
        k.isModifier = modifier
        k.repeats = repeats
        k.a11y = a11y ?? label
        return k
    }

    private static func mod(_ id: String, _ kind: ModKind, label: String, top: String? = nil, symbol: String? = nil,
                            weight: CGFloat, a11y: String) -> KeyDef {
        var k = KeyDef(id: id, label: label, top: top, symbol: symbol, action: .mod(kind), weight: weight)
        k.isModifier = true
        k.bigTop = top != nil
        k.a11y = a11y
        return k
    }

    static func shortcut(_ id: String) -> (label: String, key: TerminalKey) {
        if id.hasPrefix("^"), let c = id.dropFirst().first { return (id, .control(Character(c.lowercased()))) }
        switch id {
        case "copy": return (L("Copy"), .copy)
        case "paste": return (L("Paste"), .paste)
        case "selectall": return (L("Select"), .selectAll)
        case "home": return (L("Home"), .home)
        case "end": return (L("End"), .end)
        case "pgup": return ("PgUp", .pageUp)
        case "pgdn": return ("PgDn", .pageDown)
        case "del": return ("Del", .delete)
        case "tab": return ("Tab", .tab)
        case "esc": return ("Esc", .esc)
        default: return (id, .text(id))
        }
    }

    var shortcuts: [String] {
        let s = UserDefaults.standard.stringArray(forKey: Self.shortcutsKey) ?? []
        return s.count == 12 ? s : Self.defaultShortcuts
    }

    private func makeRows() -> [TerminalKeyRow] {
        isPad ? padRows() : phoneRows()
    }

    private func shortcutKeys() -> [KeyDef] {
        shortcuts.enumerated().map { i, id in
            let s = Self.shortcut(id)
            var k = KeyDef(id: "sc\(i)", label: s.label, action: .shortcut(i))
            k.isModifier = true
            k.a11y = s.label + " shortcut"
            return k
        }
    }

    private func padRows() -> [TerminalKeyRow] {
        let fnOn = state(.fn) != .off
        var fRow: [KeyDef] = [Self.send("esc", "esc", .esc, weight: 1.5, a11y: L("Escape"))]
        if fnOn {
            fRow += shortcutKeys()
        } else {
            for n in 1...12 {
                var k = Self.send("F\(n)", "F\(n)", .fn(n), a11y: "F\(n)")
                k.isModifier = true
                fRow.append(k)
            }
        }
        var board = Self.send("board", "", .systemKeyboard, weight: 1.5, symbol: "keyboard", a11y: L("Letters keyboard, hold to hide"))
        board.longPress = .hide
        fRow.append(board)

        let numbers: [(String, String)] = [("`", "~"), ("1", "!"), ("2", "@"), ("3", "#"), ("4", "$"), ("5", "%"), ("6", "^"), ("7", "&"),
                                           ("8", "*"), ("9", "("), ("0", ")"), ("-", "_"), ("=", "+")]
        var r1 = numbers.map { Self.key($0.0, flick: $0.1) }
        r1.append(Self.send("delete", "", .backspace, weight: 2, symbol: "delete.left", a11y: L("Delete"), repeats: true))

        var r2: [KeyDef] = [Self.send("tab", "tab", .tab, weight: 1.5, a11y: L("Tab"))]
        r2 += Self.letters("qwertyuiop")
        r2 += [Self.key("[", flick: "{"), Self.key("]", flick: "}"), Self.key("\\", flick: "|", weight: 1.5)]

        var caps = KeyDef(id: "caps", label: capsLabel, action: .caps, weight: 1.75)
        caps.isModifier = true
        caps.a11y = L("Caps lock")
        var r3: [KeyDef] = [caps]
        r3 += Self.letters("asdfghjkl")
        r3 += [Self.key(";", flick: ":"), Self.key("'", flick: "\"")]
        r3.append(Self.send("return", "return", .enter, weight: 2.25, a11y: L("Return")))

        var r4: [KeyDef] = [Self.mod("shift.l", .shift, label: "", symbol: "shift", weight: 2.25, a11y: L("Shift"))]
        r4 += Self.letters("zxcvbnm")
        r4 += [Self.key(",", flick: "<"), Self.key(".", flick: ">"), Self.key("/", flick: "?")]
        r4.append(Self.mod("shift.r", .shift, label: "", symbol: "shift", weight: 2.75, a11y: L("Shift")))

        var space = KeyDef(id: "space", label: "", action: .space, weight: 5.5)
        space.a11y = L("Space")
        var up = Self.send("up", "", .up, symbol: "chevron.up", a11y: L("Up arrow"), repeats: true)
        var down = Self.send("down", "", .down, symbol: "chevron.down", a11y: L("Down arrow"), repeats: true)
        up.isModifier = false; down.isModifier = false
        var cluster = KeyDef(id: "ud", label: "", action: .spacer, weight: 1)
        cluster.stack = [up, down]
        var left = Self.send("left", "", .left, symbol: "chevron.left", a11y: L("Left arrow"), repeats: true)
        var right = Self.send("right", "", .right, symbol: "chevron.right", a11y: L("Right arrow"), repeats: true)
        left.isModifier = false; right.isModifier = false
        let r5: [KeyDef] = [
            Self.mod("fn", .fn, label: "fn", weight: 1, a11y: L("Function layer")),
            Self.mod("ctrl", .ctrl, label: "control", top: "⌃", weight: 1, a11y: L("Control")),
            Self.mod("alt.l", .alt, label: "option", top: "⌥", weight: 1, a11y: L("Option")),
            Self.mod("cmd.l", .cmd, label: "command", top: "⌘", weight: 1.25, a11y: L("Command")),
            space,
            Self.mod("cmd.r", .cmd, label: "command", top: "⌘", weight: 1.25, a11y: L("Command")),
            Self.mod("alt.r", .alt, label: "option", top: "⌥", weight: 1, a11y: L("Option")),
            left, cluster, right,
        ]
        return [TerminalKeyRow(keys: fRow, height: 0.62), TerminalKeyRow(keys: r1), TerminalKeyRow(keys: r2), TerminalKeyRow(keys: r3), TerminalKeyRow(keys: r4), TerminalKeyRow(keys: r5)]
    }

    private var capsLabel: String {
        switch capsAction { case "ctrl": return "control"; case "esc": return "esc"; default: return L("caps lock") }
    }

    private func phoneRows() -> [TerminalKeyRow] {
        let fnOn = state(.fn) != .off
        func spacer(_ w: CGFloat, _ id: String) -> KeyDef { KeyDef(id: id, action: .spacer, weight: w) }
        var top: [KeyDef]
        if fnOn {
            top = (1...12).map { n in
                var k = Self.send("F\(n)", "F\(n)", .fn(n), a11y: "F\(n)")
                k.isModifier = true
                return k
            }
        } else {
            top = [Self.send("esc", "esc", .esc, a11y: L("Escape")), Self.send("tab", "tab", .tab, a11y: L("Tab")),
                   Self.mod("ctrl", .ctrl, label: "ctrl", weight: 1, a11y: L("Control")),
                   Self.mod("alt", .alt, label: "alt", weight: 1, a11y: L("Alt")),
                   Self.key("/"), Self.key("|"), Self.key("~")]
            for i in top.indices where i >= 4 { top[i].isModifier = true }
        }
        var rowsOut: [TerminalKeyRow] = [TerminalKeyRow(keys: top, scrolls: true)]
        let del = Self.send("delete", "", .backspace, weight: 1.5, symbol: "delete.left", a11y: L("Delete"), repeats: true)
        switch page {
        case 1:
            rowsOut.append(TerminalKeyRow(keys: "1234567890".map { Self.key(String($0)) }))
            rowsOut.append(TerminalKeyRow(keys: ["-", "/", ":", ";", "(", ")", "$", "&", "@", "\""].map { Self.key($0) }))
            var more = KeyDef(id: "shift", label: "#+=", action: .page(2), weight: 1.5)
            more.isModifier = true
            rowsOut.append(TerminalKeyRow(keys: [more] + [".", ",", "?", "!", "'"].map { Self.key($0, weight: 1.4) } + [del]))
        case 2:
            rowsOut.append(TerminalKeyRow(keys: ["[", "]", "{", "}", "#", "%", "^", "*", "+", "="].map { Self.key($0) }))
            rowsOut.append(TerminalKeyRow(keys: [spacer(1.5, "sp1")] + ["_", "\\", "|", "~", "<", ">", "`"].map { Self.key($0) } + [spacer(1.5, "sp2")]))
            var back = KeyDef(id: "shift", label: "123", action: .page(1), weight: 1.5)
            back.isModifier = true
            rowsOut.append(TerminalKeyRow(keys: [back] + [".", ",", "?", "!", "'"].map { Self.key($0, weight: 1.4) } + [del]))
        default:
            rowsOut.append(TerminalKeyRow(keys: Self.letters("qwertyuiop", digits: true)))
            rowsOut.append(TerminalKeyRow(keys: [spacer(0.5, "sp1")] + Self.letters("asdfghjkl") + [spacer(0.5, "sp2")]))
            let shift = Self.mod("shift", .shift, label: "", symbol: "shift", weight: 1.5, a11y: L("Shift"))
            rowsOut.append(TerminalKeyRow(keys: [shift] + Self.letters("zxcvbnm") + [del]))
        }
        var layer = KeyDef(id: "page", label: page == 0 ? "123" : "ABC", action: .page(page == 0 ? 1 : 0), weight: 1.4)
        layer.isModifier = true
        var space = KeyDef(id: "space", label: "space", action: .space, weight: 4.4)
        space.a11y = L("Space")
        let ret = Self.send("return", "return", .enter, weight: 2.2, a11y: L("Return"))
        var comma = Self.key(","); comma.isModifier = true
        var dot = Self.key("."); dot.isModifier = true
        rowsOut.append(TerminalKeyRow(keys: [layer, comma, space, dot, ret]))

        var nav: [KeyDef] = [Self.mod("fn", .fn, label: "fn", weight: fnOn ? 1 : 1.6, a11y: L("Function layer"))]
        if fnOn {
            nav += [Self.send("home", L("Home"), .home), Self.send("end", L("End"), .end), Self.send("pgup", "PgUp", .pageUp, a11y: L("Page up")),
                    Self.send("pgdn", "PgDn", .pageDown, a11y: L("Page down")), Self.send("del", "Del", .delete, a11y: L("Forward delete"))]
        } else {
            var board = Self.send("board", "", .systemKeyboard, weight: 2, symbol: "keyboard", a11y: L("Letters keyboard, hold to hide"))
            board.longPress = .hide
            let arrows: [KeyDef] = [Self.send("left", "", .left, weight: 1.6, symbol: "chevron.left", a11y: L("Left arrow"), repeats: true),
                                    Self.send("down", "", .down, weight: 1.6, symbol: "chevron.down", a11y: L("Down arrow"), repeats: true),
                                    Self.send("up", "", .up, weight: 1.6, symbol: "chevron.up", a11y: L("Up arrow"), repeats: true),
                                    Self.send("right", "", .right, weight: 1.6, symbol: "chevron.right", a11y: L("Right arrow"), repeats: true)]
            nav += arrows + [board]
        }
        rowsOut.append(TerminalKeyRow(keys: nav))
        return rowsOut
    }

    // MARK: Presses

    /// What the key does, with Caps Lock remapped.
    private func action(of def: KeyDef) -> KeyDef.Action {
        if case .caps = def.action {
            switch capsAction {
            case "ctrl": return .mod(.ctrl)
            case "esc": return .send(.esc)
            default: return def.action
            }
        }
        return def.action
    }

    /// A finger landed on a key.
    func down(_ def: KeyDef) {
        let action = action(of: def)
        if case .mod(let k) = action { modDown(k) }
        if case .caps = action { change(.shift, to: state(.shift) == .locked ? .off : .locked) }
    }

    /// It left, after `held` seconds.
    func up(_ def: KeyDef, held: TimeInterval) {
        if case .mod(let k) = action(of: def) { modUp(k, held: held) }
    }

    /// A repeating key fires: on touch down, then while held.
    func repeatTick(_ def: KeyDef) {
        if case .send(let k) = action(of: def) { fire(k) }
    }

    /// The space bar was dragged by so many cursor steps.
    func drag(dx: Int, dy: Int) {
        for _ in 0..<abs(dx) { fire(dx > 0 ? .right : .left, consume: false) }
        for _ in 0..<abs(dy) { fire(dy > 0 ? .down : .up, consume: false) }
    }

    func long(_ def: KeyDef) {
        if let k = def.longPress { onKey(k) }
    }

    func flick(_ def: KeyDef) {
        if case .char = action(of: def), let f = def.flick { type(f) }
    }

    func tap(_ def: KeyDef) {
        switch action(of: def) {
        case .char: type(shifted: def)
        case .space: type(" ")
        case .send(let k):
            if def.repeats { break }   // sent on touch down
            fire(k)
        case .shortcut(let i):
            let s = Self.shortcut(shortcuts[i])
            fire(s.key)
        case .page(let n):
            page = n
            onRebuild?()
        default: break
        }
    }

    private func fire(_ key: TerminalKey, consume: Bool = true) {
        onKey(key)
        if consume { used() }
    }

    private func type(shifted d: KeyDef) {
        let on = state(.shift) != .off
        type(on ? (d.shifted ?? d.label.uppercased()) : d.label)
    }

    private func type(_ text: String) {
        if state(.cmd) != .off {
            // Command is for the app, not the shell: copy, paste and select all.
            switch text.lowercased() {
            case "c": onKey(.copy)
            case "v": onKey(.paste)
            case "a": onKey(.selectAll)
            default: break
            }
            used()
            return
        }
        onKey(.text(text))
        used()
    }

    // MARK: Fn shortcuts

    func setShortcut(_ index: Int, to id: String) {
        var s = shortcuts
        guard s.indices.contains(index) else { return }
        s[index] = id
        UserDefaults.standard.set(s, forKey: Self.shortcutsKey)
        onRebuild?()
    }

    func resetShortcuts() {
        UserDefaults.standard.removeObject(forKey: Self.shortcutsKey)
        onRebuild?()
    }

    /// What a shortcut key can be set to: the groups of its menu, as (id, title).
    static var clipboardChoices: [(String, String)] { [("copy", L("Copy")), ("paste", L("Paste")), ("selectall", L("Select All"))] }
    static var navigationChoices: [(String, String)] { [("home", L("Home")), ("end", L("End")), ("pgup", L("Page Up")), ("pgdn", L("Page Down")), ("del", L("Delete")),
                                    ("tab", L("Tab")), ("esc", L("Escape"))] }
    static let controlChoices = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".map { ("^\($0)", "Ctrl-\($0)") }
}
