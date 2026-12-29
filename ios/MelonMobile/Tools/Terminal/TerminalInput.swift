import Foundation
import MelonKit

/// What the terminal's keys send, whatever draws them: the accessory row, the terminal keyboard, a system keyboard and
/// hardware keys, on the iPhone and on Android.

/// A modifier of the terminal keyboard. Ctrl and Alt are applied by the terminal surface (so they also work for the system
/// keyboard and hardware keys); the others live in the keyboard.
enum ModKind: Hashable { case shift, ctrl, alt, cmd, fn }

/// Off; on for the next key; on until switched off.
enum ModState { case off, once, locked }

/// A key of the accessory row or the terminal keyboard.
enum TerminalKey: Equatable {
    case esc, tab, ctrl, alt, up, down, left, right, home, end, pageUp, pageDown, backspace, enter, paste, hide
    case control(Character)
    case text(String)
    case fn(Int), delete, copy, selectAll
    case setMod(ModKind, ModState)
    case systemKeyboard, terminalKeyboard

    /// Held down, it repeats (arrows, delete).
    var repeats: Bool { [.up, .down, .left, .right, .backspace].contains(self) }
}

/// A key of a hardware keyboard that needs a sequence of its own.
enum TerminalHardwareKey {
    case up, down, left, right, escape, tab, home, end, pageUp, pageDown, deleteForward, enter, other
}

/// The latched Ctrl and Alt, and the bytes each kind of input becomes.
struct TerminalEncoder {
    var ctrl = ModState.off
    var alt = ModState.off

    /// Text from a keyboard, with the latched modifiers applied (and used up).
    mutating func typed(_ text: String) -> String {
        var t = text.replacingOccurrences(of: "\n", with: "\r")
        if ctrl != .off, let c = t.unicodeScalars.first, t.unicodeScalars.count == 1, let code = Self.controlCode(for: Character(c)) {
            t = code
            if ctrl == .once { ctrl = .off }
        }
        if alt != .off {
            t = "\u{1B}" + t
            if alt == .once { alt = .off }
        }
        return t
    }

    mutating func deleteBackward() -> String {
        let out = alt != .off ? "\u{1B}\u{7F}" : "\u{7F}"
        if alt == .once { alt = .off }
        return out
    }

    /// A Ctrl combination as one key (a shortcut): uses up a latched Ctrl.
    mutating func control(_ ch: Character) -> String? {
        guard let code = Self.controlCode(for: ch) else { return nil }
        if ctrl == .once { ctrl = .off }
        return code
    }

    /// The sequence of a key that only sends one; nil for keys that do something else (type, copy, hide…).
    static func sequence(_ key: TerminalKey, applicationCursorKeys app: Bool) -> String? {
        switch key {
        case .esc: "\u{1B}"
        case .tab: "\t"
        case .fn(let n): functionKey(n)
        case .delete: "\u{1B}[3~"
        case .up: arrow("A", app)
        case .down: arrow("B", app)
        case .left: arrow("D", app)
        case .right: arrow("C", app)
        case .home: "\u{1B}[H"
        case .end: "\u{1B}[F"
        case .pageUp: "\u{1B}[5~"
        case .pageDown: "\u{1B}[6~"
        default: nil
        }
    }

    /// What a hardware key sends; nil leaves it to the keyboard (which types it). `characters` ignores the modifiers.
    static func hardware(_ key: TerminalHardwareKey, characters: String, shift: Bool, control: Bool, alternate: Bool,
                         applicationCursorKeys app: Bool) -> String? {
        switch key {
        case .up: return arrow("A", app)
        case .down: return arrow("B", app)
        case .right: return alternate ? "\u{1B}f" : arrow("C", app)
        case .left: return alternate ? "\u{1B}b" : arrow("D", app)
        case .escape: return "\u{1B}"
        case .tab: return shift ? "\u{1B}[Z" : "\t"
        case .home: return "\u{1B}[H"
        case .end: return "\u{1B}[F"
        case .pageUp: return "\u{1B}[5~"
        case .pageDown: return "\u{1B}[6~"
        case .deleteForward: return "\u{1B}[3~"
        case .enter, .other: break
        }
        if control, let ch = characters.first { return controlCode(for: ch) }
        if alternate, !characters.isEmpty, key != .enter { return "\u{1B}" + characters }   // Meta
        return nil
    }

    static func controlCode(for ch: Character) -> String? {
        let s = ch.lowercased()
        guard let v = s.unicodeScalars.first?.value, s.unicodeScalars.count == 1 else { return nil }
        switch v {
        case 0x61...0x7A: return String(UnicodeScalar(UInt8(v - 0x60)))   // a–z → ^A–^Z
        case 0x40, 0x32: return "\u{00}"                                  // @ / 2 → NUL
        case 0x5B, 0x33: return "\u{1B}"                                  // [ → ESC
        case 0x5C, 0x34: return "\u{1C}"
        case 0x5D, 0x35: return "\u{1D}"
        case 0x5E, 0x36: return "\u{1E}"
        case 0x5F, 0x2D, 0x37: return "\u{1F}"
        case 0x3F, 0x38: return "\u{7F}"
        default: return nil
        }
    }

    /// xterm's F1–F12.
    static func functionKey(_ n: Int) -> String {
        switch n {
        case 1...4: return "\u{1B}O" + ["P", "Q", "R", "S"][n - 1]
        case 5: return "\u{1B}[15~"
        case 6...8: return "\u{1B}[\(11 + n)~"
        case 9, 10: return "\u{1B}[\(11 + n)~"
        case 11, 12: return "\u{1B}[\(12 + n)~"
        default: return ""
        }
    }

    static func paste(_ text: String, bracketed: Bool) -> String {
        let t = text.replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r")
        return bracketed ? "\u{1B}[200~\(t)\u{1B}[201~" : t
    }

    private static func arrow(_ c: String, _ applicationCursorKeys: Bool) -> String {
        applicationCursorKeys ? "\u{1B}O\(c)" : "\u{1B}[\(c)"
    }
}

/// One key of the row above the system keyboard.
struct TerminalAccessoryKey {
    var label: String
    var key: TerminalKey
    var a11y: String

    init(_ label: String, _ key: TerminalKey, _ a11y: String) {
        self.label = label
        self.key = key
        self.a11y = a11y
    }

    /// The row, in groups (a wide screen spreads them across). A label with a dot is an SF Symbol name.
    static func groups(pad: Bool) -> [[TerminalAccessoryKey]] {
        typealias K = TerminalAccessoryKey
        let modes = [K("command.square", .terminalKeyboard, L("Terminal keyboard")),
                     K("esc", .esc, L("Escape")), K("tab", .tab, L("Tab")), K("ctrl", .ctrl, L("Control")), K("alt", .alt, L("Alt"))]
        if pad {
            // Full width: modes and modifiers left, the symbols a shell needs in the middle, arrows, paste and hide right.
            return [modes,
                    [K("|", .text("|"), L("Pipe")), K("~", .text("~"), L("Tilde")), K("/", .text("/"), L("Slash")), K("\\", .text("\\"), L("Backslash")),
                     K("-", .text("-"), L("Dash")), K("_", .text("_"), L("Underscore")), K("$", .text("$"), L("Dollar")),
                     K("[", .text("["), L("Open bracket")), K("]", .text("]"), L("Close bracket"))],
                    [K("arrow.left", .left, L("Left arrow")), K("arrow.down", .down, L("Down arrow")), K("arrow.up", .up, L("Up arrow")),
                     K("arrow.right", .right, L("Right arrow"))],
                    [K("doc.on.clipboard", .paste, L("Paste")), K("keyboard.chevron.compact.down", .hide, L("Hide keyboard"))]]
        }
        return [modes + [K("arrow.up", .up, L("Up arrow")), K("arrow.down", .down, L("Down arrow")), K("arrow.left", .left, L("Left arrow")),
                         K("arrow.right", .right, L("Right arrow")),
                         K("|", .text("|"), L("Pipe")), K("~", .text("~"), L("Tilde")), K("/", .text("/"), L("Slash")), K("-", .text("-"), L("Dash")),
                         K("doc.on.clipboard", .paste, L("Paste")), K("keyboard.chevron.compact.down", .hide, L("Hide keyboard"))]]
    }
}

extension TerminalSelection {
    /// Long press then drag: the selection grows from the pressed word towards the finger, either way.
    static func dragged(from word: TerminalSelection, to at: Position) -> TerminalSelection {
        if at > word.end { return TerminalSelection(anchor: word.start, head: at) }
        if at < word.start { return TerminalSelection(anchor: word.end, head: at) }
        return word
    }

    /// An end is grabbed: it becomes the one that moves, the other stays put.
    func grabbing(start grabStart: Bool) -> TerminalSelection {
        TerminalSelection(anchor: grabStart ? end : start, head: grabStart ? start : end)
    }

    static func all(lines: Int, cols: Int) -> TerminalSelection {
        TerminalSelection(anchor: .init(line: 0, col: 0), head: .init(line: lines - 1, col: max(0, cols - 1)))
    }

    /// A terminal line as selections read it: nil for the right half of a wide character.
    static func characters(_ cells: [TermCell]) -> [Character?] { cells.map { $0.continuation ? nil : $0.ch } }
}
