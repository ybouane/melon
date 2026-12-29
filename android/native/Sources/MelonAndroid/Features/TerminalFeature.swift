import Foundation
import MelonKit
import Observation

/// One terminal tab while it's on screen: what iOS's TerminalToolView and TerminalSurfaceView keep. Kotlin draws the
/// lines it asks for (`terminal.frame`) and reports touches and typing; the attach loop, the emulator, the sizing, the
/// selection and what every key sends are here, from the iPhone app's own code.
@Observable
final class TerminalTab: TerminalDisplay {
    let tabId: String
    @ObservationIgnored let controller: TerminalController
    @ObservationIgnored private(set) var keyboard: TerminalKeyboardModel!
    @ObservationIgnored var refs = 1
    @ObservationIgnored private let computer: String
    /// The terminal keyboard until the letters are chosen: Android shows none of its own while a hardware keyboard is
    /// attached, and its keys have no Esc, Tab, Ctrl or arrows.
    var keyboardMode = UserDefaults.standard.string(forKey: TerminalMetrics.keyboardModeKey) ?? "terminal" {
        didSet { UserDefaults.standard.set(keyboardMode, forKey: TerminalMetrics.keyboardModeKey); DefaultsStore.save() }
    }
    var capsAction = UserDefaults.standard.string(forKey: TerminalKeyboardModel.capsActionKey) ?? "caps" {
        didSet { UserDefaults.standard.set(capsAction, forKey: TerminalKeyboardModel.capsActionKey); DefaultsStore.save() }
    }
    /// The latched Ctrl and Alt.
    private(set) var encoder = TerminalEncoder() {
        didSet {
            if encoder.ctrl != oldValue.ctrl { keyboard.setMod(.ctrl, encoder.ctrl) }
            if encoder.alt != oldValue.alt { keyboard.setMod(.alt, encoder.alt) }
        }
    }

    @ObservationIgnored private var selection: TerminalSelection?
    /// The word the long press started on, while it is being dragged.
    @ObservationIgnored private var pressWord: TerminalSelection?
    @ObservationIgnored private var isDraggingSelection = false
    @ObservationIgnored private var runTask: Task<Void, Never>?
    @ObservationIgnored private var desired: (cols: Int, rows: Int)?
    /// Kotlin has been told there is something new and hasn't drawn it yet.
    @ObservationIgnored private var dirty = false
    @ObservationIgnored private var jumpToBottom = true

    init(tabId: String, ctx: ToolContext) {
        self.tabId = tabId
        computer = ctx.computer
        controller = TerminalController(ctx: ctx)
        keyboard = TerminalKeyboardModel(isPad: ThisDevice.isPad) { [weak self] key in self?.press(key) }
        keyboard.onRebuild = { Bridge.refresh("terminal.keyboard") }
        keyboard.onRefresh = { Bridge.refresh("terminal.keyboard") }
        controller.surface = self
    }

    private var grid: TerminalGrid { controller.grid }

    var preferredFontSize: Double {
        get {
            let stored = UserDefaults.standard.double(forKey: TerminalMetrics.fontSizeKey)
            return stored > 0 ? stored : TerminalMetrics.defaultFontSize
        }
        set { UserDefaults.standard.set(newValue, forKey: TerminalMetrics.fontSizeKey); DefaultsStore.save() }
    }

    // MARK: The attach loop

    /// The visible area, in dp, and the monospaced font's proportions.
    func layout(width: Double, height: Double, ratio: Double, lineRatio: Double) {
        guard width > 40, height > 40 else { return }
        let size = preferredFontSize
        let fit = TerminalMetrics.fit(width: width, height: height, cellWidth: size * ratio,
                                      lineHeight: TerminalMetrics.lineHeight(fontLineHeight: size * lineRatio))
        if desired.map({ $0 != fit }) ?? true {
            desired = fit
            controller.viewWants(cols: fit.cols, rows: fit.rows)
        }
        if runTask == nil { run() }
    }

    private func run() {
        runTask?.cancel()
        runTask = Task { [weak self, controller] in
            await controller.run { self?.desired ?? (80, 24) }
        }
    }

    func reattach() {
        controller.reattach()
        run()
    }

    func close() {
        runTask?.cancel()
        runTask = nil
        controller.stop()
    }

    // MARK: TerminalDisplay

    func clearSelection() {
        guard selection != nil || isDraggingSelection else { return }
        isDraggingSelection = false
        pressWord = nil
        selection = nil
        contentChanged()
    }

    func relayout(scrollToBottom: Bool) {
        if scrollToBottom { jumpToBottom = true }
        contentChanged()
    }

    func contentChanged() {
        // One signal until the next frame is taken, however fast the output comes.
        guard !dirty else { return }
        dirty = true
        Bridge.binary("terminal.dirty|\(tabId)", Data([1]))
    }

    // MARK: Input

    /// Everything the user sends goes through here.
    private func input(_ text: String) {
        // Mid-selection, keys don't reach the PTY; typing once it's made puts it away and types as usual.
        if isDraggingSelection { return }
        if selection != nil { clearSelection() }
        controller.userActive()
        controller.send(text)
    }

    func typed(_ text: String) { input(encoder.typed(text)) }

    func deleteBackward() { input(encoder.deleteBackward()) }

    /// A key of the accessory row or the terminal keyboard (iOS's `accessoryKey`).
    func press(_ key: TerminalKey) {
        switch key {
        case .ctrl: encoder.ctrl = encoder.ctrl == .off ? .once : .off
        case .alt: encoder.alt = encoder.alt == .off ? .once : .off
        case .setMod(let kind, let s):
            if kind == .ctrl { encoder.ctrl = s } else if kind == .alt { encoder.alt = s }
        case .copy: copy()
        case .selectAll: selectAll()
        case .control(let ch): if let code = encoder.control(ch) { input(code) }
        case .backspace: deleteBackward()
        case .enter: typed("\r")
        case .text(let s): typed(s)
        case .paste: paste()
        case .hide: Bridge.host("terminal.hide", ["tabId": tabId])
        case .systemKeyboard: keyboardMode = "system"
        case .terminalKeyboard: keyboardMode = "terminal"
        default:
            if let out = TerminalEncoder.sequence(key, applicationCursorKeys: grid.applicationCursorKeys) { input(out) }
        }
    }

    func hardware(_ key: TerminalHardwareKey, characters: String, shift: Bool, control: Bool, alternate: Bool) -> Bool {
        guard let out = TerminalEncoder.hardware(key, characters: characters, shift: shift, control: control, alternate: alternate,
                                                 applicationCursorKeys: grid.applicationCursorKeys) else { return false }
        input(out)
        return true
    }

    private func paste() {
        guard let data = Bridge.sync("terminal.clipboard"), !data.isEmpty else { return }
        input(TerminalEncoder.paste(String(decoding: data, as: UTF8.self), bracketed: grid.bracketedPaste))
    }

    // MARK: Selection

    private var selectedText: String? {
        guard let selection else { return nil }
        return selection.text(lines: grid.lineCount) { TerminalSelection.characters(self.grid.line($0)) }
    }

    private func copy() {
        guard let text = selectedText, !text.isEmpty else { return }
        Clipboard.copy(text)
        clearSelection()
    }

    private func selectAll() {
        guard grid.lineCount > 0 else { return }
        selection = .all(lines: grid.lineCount, cols: grid.cols)
        contentChanged()
    }

    /// A touch on the selection, at a cell. Answers whether what is selected changed.
    func select(_ action: String, line: Int, col: Int, start: Bool) -> Bool {
        let before = selection
        let at = TerminalSelection.Position(line: min(max(0, grid.lineCount - 1), max(0, line)),
                                            col: min(max(0, grid.cols - 1), max(0, col)))
        switch action {
        case "press":
            let word = TerminalSelection.word(at: at, in: TerminalSelection.characters(grid.line(at.line)))
            pressWord = word
            isDraggingSelection = true
            selection = word
        case "grab":
            guard let current = selection else { return false }
            selection = current.grabbing(start: start)
            pressWord = nil
            isDraggingSelection = true
        case "drag":
            guard isDraggingSelection else { return false }
            if let word = pressWord {
                selection = .dragged(from: word, to: at)
            } else {
                selection?.head = at
            }
        case "end":
            isDraggingSelection = false
            pressWord = nil
        case "clear":
            clearSelection()
        case "all":
            selectAll()
        default:
            break
        }
        if selection != before { contentChanged() }
        return selection != before
    }

    var hasSelection: Bool { selection != nil }

    // MARK: Drawing

    struct View_ {
        var width: Double
        var height: Double
        var ratio: Double
        var lineRatio: Double
        var scrollTop: Double
        var follow: Bool
        var dark: Bool
    }

    /// The visible lines as Kotlin draws them (big-endian): see `TerminalFrame.kt`.
    func frame(_ v: View_) -> Data {
        dirty = false
        let jumped = jumpToBottom
        jumpToBottom = false
        let cols = grid.cols, lineCount = grid.lineCount
        let preferred = preferredFontSize
        let size = v.width > 40 ? min(preferred, TerminalMetrics.fontSize(fitting: cols, width: v.width, ratio: v.ratio)) : preferred
        let lineHeight = TerminalMetrics.lineHeight(fontLineHeight: size * v.lineRatio)
        let maxTop = max(0, Double(lineCount) * lineHeight + 8 - v.height)
        // While text is selected the view stays where it is, so the selection doesn't scroll away under new output.
        let follow = jumped || (v.follow && selection == nil)
        let top = follow ? maxTop : min(max(0, v.scrollTop), maxTop)
        let first = max(0, Int((top - 4) / lineHeight))
        let last = min(lineCount - 1, Int((top + v.height) / lineHeight) + 1)
        let cursor = grid.cursor

        var out = FrameWriter()
        out.put(Float(size)); out.put(Float(lineHeight)); out.put(Float(top))
        out.put(Int32(lineCount)); out.put(Int32(cols))
        out.put(Int32(first)); out.put(Int32(max(0, last - first + 1)))
        out.put(Int32(cursor.line)); out.put(Int32(cursor.col))
        out.put(UInt8(grid.cursorVisible ? 1 : 0))
        if let s = selection {
            out.put(Int32(s.start.line)); out.put(Int32(s.start.col)); out.put(Int32(s.end.line)); out.put(Int32(s.end.col))
        } else {
            for _ in 0..<4 { out.put(Int32(-1)) }
        }
        if first <= last {
            for index in first...last { out.line(grid.line(index), dark: v.dark) }
        }
        return out.data
    }

    // MARK: What Kotlin watches

    struct State: Encodable {
        var phase: String
        var code: Int?
        var message: String?
        var title: String?
        var foreignSized: Bool
        var computer: String
        var keyboardMode: String
        var capsAction: String
        var ctrl: Bool
        var alt: Bool
    }

    var state: State {
        var s = State(phase: "attaching", title: controller.title, foreignSized: controller.foreignSized, computer: computer,
                      keyboardMode: keyboardMode, capsAction: capsAction, ctrl: encoder.ctrl != .off, alt: encoder.alt != .off)
        switch controller.phase {
        case .attaching: break
        case .live: s.phase = "live"
        case .reconnecting: s.phase = "reconnecting"
        case .exited(let code): s.phase = "exited"; s.code = code
        case .failed(let why): s.phase = "failed"; s.message = why
        }
        return s
    }
}

/// Writes the binary frame: colors resolved to ARGB, cells gathered into runs.
private struct FrameWriter {
    var data = Data(capacity: 4096)

    mutating func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.bigEndian) { data.append(contentsOf: $0) } }
    mutating func put(_ v: Float) { put(v.bitPattern) }

    private struct Run {
        var col: Int
        var cells: Int
        var attrs: TermAttrs
        var text: String
    }

    mutating func line(_ cells: [TermCell], dark: Bool) {
        var runs: [Run] = []
        var col = 0
        while col < cells.count {
            let cell = cells[col]
            if cell.continuation { col += 1; continue }
            var width = 1
            while col + width < cells.count, cells[col + width].continuation { width += 1 }
            // Plain ASCII is drawn as one string; anything else is placed on its own cells, so that another font's
            // advances can't shift the row.
            let plain = width == 1 && cell.ch.asciiValue.map { $0 >= 0x20 && $0 < 0x7F } == true
            if plain, var run = runs.last, run.col + run.cells == col, run.attrs == cell.attrs, run.text.utf8.count == run.cells {
                runs.removeLast()
                run.cells += 1
                run.text.append(cell.ch)
                runs.append(run)
            } else {
                runs.append(Run(col: col, cells: width, attrs: cell.attrs, text: String(cell.ch)))
            }
            col += width
        }
        runs.removeAll { r in
            r.attrs.bg == .default && !r.attrs.inverse && !r.attrs.underline && !r.attrs.strike && r.text.allSatisfy { $0 == " " }
        }
        put(UInt16(runs.count))
        for r in runs {
            let style = TermStyle(r.attrs, dark: dark)
            var fg = argb(style.fg, dark: dark)
            if style.dim { fg = fg & 0x00FF_FFFF | 0x9900_0000 }
            put(UInt16(r.col)); put(UInt16(r.cells))
            put(fg)
            put(style.bg.map { argb($0, dark: dark) } ?? 0)
            put(UInt8((r.attrs.bold ? 1 : 0) | (r.attrs.italic ? 2 : 0) | (r.attrs.underline ? 4 : 0) | (r.attrs.strike ? 8 : 0)))
            let bytes = Array(r.text.utf8)
            put(UInt16(min(bytes.count, Int(UInt16.max))))
            data.append(contentsOf: bytes.prefix(Int(UInt16.max)))
        }
    }

    /// The iPhone's colors: text is white 0.92 in the dark and 0.1 in the light.
    private func argb(_ ink: TermInk, dark: Bool) -> UInt32 {
        switch ink {
        case .foreground: dark ? 0xFFEB_EBEB : 0xFF1A_1A1A
        case .background: dark ? 0xFF00_0000 : 0xFFFF_FFFF
        case .rgb(let v): 0xFF00_0000 | v
        }
    }
}

/// The Swift side of the terminal tool: its topics and actions.
enum TerminalFeature {
    private static var tabs: [String: TerminalTab] = [:]

    fileprivate struct Tab: Decodable { var tabId: String }
    fileprivate struct Layout: Decodable { var tabId: String; var width: Double; var height: Double; var ratio: Double; var lineRatio: Double }
    fileprivate struct Frame: Decodable {
        var tabId: String
        var width: Double
        var height: Double
        var ratio: Double
        var lineRatio: Double
        var scrollTop: Double
        var follow: Bool
        var dark: Bool
    }
    fileprivate struct Text: Decodable { var tabId: String; var text: String }
    fileprivate struct Key: Decodable { var tabId: String; var key: String; var text: String? }
    fileprivate struct Hardware: Decodable { var tabId: String; var name: String; var chars: String; var shift: Bool; var ctrl: Bool; var alt: Bool }
    fileprivate struct Select: Decodable { var tabId: String; var action: String; var line: Int?; var col: Int?; var start: Bool? }
    fileprivate struct Selected: Encodable { var changed: Bool; var selected: Bool }
    fileprivate struct Pinch: Decodable { var tabId: String; var start: Double; var scale: Double }
    fileprivate struct Press: Decodable { var tabId: String; var id: String; var event: String; var held: Double?; var dx: Int?; var dy: Int? }
    fileprivate struct Choice: Decodable { var tabId: String; var value: String }
    fileprivate struct Shortcut: Decodable { var tabId: String; var index: Int; var value: String? }
    fileprivate struct Handled: Encodable { var handled: Bool }

    static func register() {
        Bridge.immediate("terminal.open") { (p: Tab) -> Handled in
            if let tab = tabs[p.tabId] {
                tab.refs += 1
                tab.relayout(scrollToBottom: true)
            } else if let ctx = ToolSessions.context(tabId: p.tabId) {
                tabs[p.tabId] = TerminalTab(tabId: p.tabId, ctx: ctx)
            } else {
                return Handled(handled: false)
            }
            return Handled(handled: true)
        }
        Bridge.immediate("terminal.close") { (p: Tab) -> Handled in
            guard let tab = tabs[p.tabId] else { return Handled(handled: false) }
            tab.refs -= 1
            if tab.refs == 0 {
                tab.close()
                tabs[p.tabId] = nil
            }
            return Handled(handled: true)
        }
        Bridge.topic("terminal") { (p: Tab) -> TerminalTab.State? in tabs[p.tabId]?.state }
        Bridge.topic("terminal.keyboard") { (p: Tab) -> KeyboardState in KeyboardState(tabs[p.tabId]) }
        Bridge.query("terminal.accessory") { () -> [[AccessoryKey]] in
            TerminalAccessoryKey.groups(pad: ThisDevice.isPad).map { $0.map(AccessoryKey.init) }
        }
        Bridge.query("terminal.shortcutMenu") { () -> [ShortcutGroup] in
            [ShortcutGroup(title: L("Clipboard"), choices: TerminalKeyboardModel.clipboardChoices),
             ShortcutGroup(title: L("Navigation"), choices: TerminalKeyboardModel.navigationChoices),
             ShortcutGroup(title: L("Control Keys"), choices: TerminalKeyboardModel.controlChoices)]
        }

        immediate("terminal.layout") { (p: Layout, tab) in tab.layout(width: p.width, height: p.height, ratio: p.ratio, lineRatio: p.lineRatio) }
        Bridge.immediateBytes("terminal.frame") { (p: Frame) -> Data in
            tabs[p.tabId]?.frame(TerminalTab.View_(width: p.width, height: p.height, ratio: p.ratio, lineRatio: p.lineRatio,
                                                   scrollTop: p.scrollTop, follow: p.follow, dark: p.dark)) ?? Data()
        }
        // Typing is answered at once, so keys reach the PTY in the order they were pressed.
        immediate("terminal.text") { (p: Text, tab) in tab.typed(p.text) }
        immediate("terminal.delete") { (_: Tab, tab) in tab.deleteBackward() }
        immediate("terminal.key") { (p: Key, tab) in
            if let key = key(p.key, text: p.text) { tab.press(key) }
        }
        Bridge.immediate("terminal.hardware") { (p: Hardware) -> Handled in
            let handled = tabs[p.tabId]?.hardware(hardwareKey(p.name), characters: p.chars, shift: p.shift, control: p.ctrl,
                                                  alternate: p.alt) ?? false
            return Handled(handled: handled)
        }
        Bridge.immediate("terminal.select") { (p: Select) -> Selected in
            guard let tab = tabs[p.tabId] else { return Selected(changed: false, selected: false) }
            let changed = tab.select(p.action, line: p.line ?? 0, col: p.col ?? 0, start: p.start ?? false)
            return Selected(changed: changed, selected: tab.hasSelection)
        }
        immediate("terminal.pinch") { (p: Pinch, tab) in
            let size = TerminalMetrics.pinched(from: p.start, scale: p.scale)
            if size != tab.preferredFontSize {
                tab.preferredFontSize = size
                tab.contentChanged()
            }
        }
        Bridge.query("terminal.fontSize") { (p: Tab) -> Double in tabs[p.tabId]?.preferredFontSize ?? TerminalMetrics.defaultFontSize }
        immediate("terminal.used") { (_: Tab, tab) in tab.controller.userActive() }
        immediate("terminal.reattach") { (_: Tab, tab) in tab.reattach() }
        immediate("terminal.keyboardMode") { (p: Choice, tab) in tab.keyboardMode = p.value }
        immediate("terminal.capsAction") { (p: Choice, tab) in
            tab.capsAction = p.value
            Bridge.refresh("terminal.keyboard")
        }
        immediate("terminal.press") { (p: Press, tab) in
            let keyboard = tab.keyboard!
            if p.event == "drag" { keyboard.drag(dx: p.dx ?? 0, dy: p.dy ?? 0); return }
            // A held modifier's release can change the layer under a finger: that key may be gone.
            guard let def = keyboard.rows().flatMap(\.keys).flatMap({ $0.stack.isEmpty ? [$0] : $0.stack }).first(where: { $0.id == p.id })
            else { return }
            switch p.event {
            case "down": keyboard.down(def)
            case "up": keyboard.up(def, held: p.held ?? 0)
            case "repeat": keyboard.repeatTick(def)
            case "long": keyboard.long(def)
            case "flick": keyboard.flick(def)
            case "tap": keyboard.tap(def)
            default: break
            }
        }
        immediate("terminal.shortcut") { (p: Shortcut, tab) in
            if let value = p.value { tab.keyboard.setShortcut(p.index, to: value) } else { tab.keyboard.resetShortcuts() }
            DefaultsStore.save()
        }
    }

    private static func immediate<P: Decodable & TabParams>(_ name: String, _ run: @escaping @MainActor (P, TerminalTab) -> Void) {
        Bridge.immediate(name) { (p: P) -> Handled in
            guard let tab = tabs[p.tabId] else { return Handled(handled: false) }
            run(p, tab)
            return Handled(handled: true)
        }
    }

    private static func hardwareKey(_ name: String) -> TerminalHardwareKey {
        switch name {
        case "up": .up
        case "down": .down
        case "left": .left
        case "right": .right
        case "escape": .escape
        case "tab": .tab
        case "home": .home
        case "end": .end
        case "pageUp": .pageUp
        case "pageDown": .pageDown
        case "deleteForward": .deleteForward
        case "enter": .enter
        default: .other
        }
    }

    /// The accessory row's keys cross the bridge as names; "f1"–"f12" come from hardware keyboards.
    private static let named: [(String, TerminalKey)] = [
        ("esc", .esc), ("tab", .tab), ("ctrl", .ctrl), ("alt", .alt), ("up", .up), ("down", .down), ("left", .left), ("right", .right),
        ("paste", .paste), ("copy", .copy), ("selectAll", .selectAll), ("hide", .hide), ("terminalKeyboard", .terminalKeyboard),
    ]

    private static func key(_ name: String, text: String?) -> TerminalKey? {
        if name == "text" { return text.map(TerminalKey.text) }
        if name.hasPrefix("f"), let n = Int(name.dropFirst()) { return .fn(n) }
        return named.first { $0.0 == name }?.1
    }

    struct AccessoryKey: Encodable {
        var label: String
        var key: String
        var text: String?
        var a11y: String
        var repeats: Bool

        init(_ k: TerminalAccessoryKey) {
            label = k.label
            a11y = k.a11y
            repeats = k.key.repeats
            if case .text(let s) = k.key {
                key = "text"
                text = s
            } else {
                key = TerminalFeature.named.first { $0.1 == k.key }?.0 ?? ""
            }
        }
    }

    struct ShortcutGroup: Encodable {
        struct Choice: Encodable { var id: String; var title: String }
        var title: String
        var choices: [Choice]

        init(title: String, choices: [(String, String)]) {
            self.title = title
            self.choices = choices.map { Choice(id: $0.0, title: $0.1) }
        }
    }

    struct KeyboardState: Encodable {
        struct Key: Encodable {
            var id: String
            var label: String
            var top: String?
            var symbol: String?
            var weight: Double
            /// "key", "space" or "spacer".
            var type: String
            var modifier: Bool
            var repeats: Bool
            var long: Bool
            var flick: Bool
            var mod: String
            var uppercase: Bool
            var bigTop: Bool
            var a11y: String?
            var stack: [Key]
            var shortcut: Int?
            var shortcutId: String?
        }
        struct Row: Encodable {
            var height: Double
            var scrolls: Bool
            var keys: [Key]
        }
        var rows: [Row]

        init(_ tab: TerminalTab?) {
            guard let tab else { rows = []; return }
            let model = tab.keyboard!
            func key(_ d: KeyDef) -> Key {
                let look = model.look(d)
                var type = "key"
                var shortcut: Int?
                switch d.action {
                case .spacer: type = "spacer"
                case .space: type = "space"
                case .shortcut(let i): shortcut = i
                default: break
                }
                let mod = switch look.mod { case .off: "off"; case .once: "once"; case .locked: "locked" }
                return Key(id: d.id, label: d.label, top: d.top, symbol: look.symbol ?? d.symbol, weight: Double(d.weight), type: type,
                           modifier: d.isModifier, repeats: d.repeats, long: d.longPress != nil, flick: d.flick != nil, mod: mod,
                           uppercase: look.uppercase, bigTop: d.bigTop, a11y: d.a11y, stack: d.stack.map(key), shortcut: shortcut,
                           shortcutId: shortcut.map { model.shortcuts[$0] })
            }
            rows = model.rows().map { Row(height: Double($0.height), scrolls: $0.scrolls, keys: $0.keys.map(key)) }
        }
    }
}

/// Parameters that name a tab, so one registration can find it.
protocol TabParams { var tabId: String { get } }

extension TerminalFeature.Tab: TabParams {}
extension TerminalFeature.Layout: TabParams {}
extension TerminalFeature.Text: TabParams {}
extension TerminalFeature.Key: TabParams {}
extension TerminalFeature.Pinch: TabParams {}
extension TerminalFeature.Press: TabParams {}
extension TerminalFeature.Choice: TabParams {}
extension TerminalFeature.Shortcut: TabParams {}
