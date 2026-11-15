import UIKit
import SwiftUI

/// ANSI palette (xterm defaults, softened 0–15), resolved for the current appearance.
enum TermPalette {
    static let base16: [UInt32] = [
        0x1D1F21, 0xCC6666, 0x8ABE5A, 0xE0B050, 0x5F9AD8, 0xB48EAD, 0x5FB3B3, 0xC5C8C6,
        0x666A70, 0xFF7B7B, 0xA6E07A, 0xF5D070, 0x82B8F0, 0xD7A6CF, 0x7FD6D6, 0xFFFFFF,
    ]

    static func color(_ c: TermColor, foreground: Bool, dark: Bool) -> UIColor {
        switch c {
        case .default:
            return foreground ? (dark ? UIColor(white: 0.92, alpha: 1) : UIColor(white: 0.1, alpha: 1)) : .clear
        case .rgb(let r, let g, let b):
            return UIColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
        case .palette(let i):
            let v: UInt32
            if i < 16 {
                // On a light background, 7/15 (white) read as dark grey so text stays visible.
                if !dark && (i == 7 || i == 15) && foreground { v = 0x4A4A4A } else { v = base16[Int(i)] }
            } else if i < 232 {
                let n = Int(i) - 16
                let steps: [UInt32] = [0, 95, 135, 175, 215, 255]
                v = steps[n / 36] << 16 | steps[(n / 6) % 6] << 8 | steps[n % 6]
            } else {
                let g = UInt32(8 + (Int(i) - 232) * 10)
                v = g << 16 | g << 8 | g
            }
            return UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
        }
    }
}

/// The terminal surface: a scroll view over the grid's lines (scrollback + screen) with a viewport-sized canvas that
/// draws only the visible rows. It is also the keyboard: UIKeyInput for typing, an accessory row for the keys a phone
/// keyboard lacks, and hardware keys (arrows, Esc, Tab, Control combos) through pressesBegan.
final class TerminalSurfaceView: UIView, UIKeyInput, UIScrollViewDelegate {
    var grid: TerminalGrid? { didSet { relayout(scrollToBottom: true) } }
    var send: ((String) -> Void)?
    var fontSize: CGFloat = 12 { didSet { if oldValue != fontSize { updateFont() } } }

    private let scrollView = UIScrollView()
    private let canvas = Canvas()
    private var cellWidth: CGFloat = 7
    private var lineHeight: CGFloat = 15
    private var font = UIFont.monospacedSystemFont(ofSize: 12, weight: .regular)
    private var boldFont = UIFont.monospacedSystemFont(ofSize: 12, weight: .bold)
    private var ctrlLatched = false { didSet { accessory.ctrlOn = ctrlLatched } }
    private lazy var accessory = TerminalAccessoryBar { [weak self] key in self?.accessoryKey(key) }
    private var pinchStart: CGFloat = 12
    var onFontSizeChange: ((CGFloat) -> Void)?
    var onFocusChange: ((Bool) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        scrollView.delegate = self
        scrollView.alwaysBounceVertical = true
        scrollView.keyboardDismissMode = .interactive
        scrollView.contentInsetAdjustmentBehavior = .always
        scrollView.indicatorStyle = .default
        addSubview(scrollView)
        scrollView.addSubview(canvas)
        canvas.owner = self
        canvas.isUserInteractionEnabled = false
        canvas.backgroundColor = .clear
        canvas.contentMode = .redraw
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        addGestureRecognizer(tap)
        addGestureRecognizer(UIPinchGestureRecognizer(target: self, action: #selector(pinched(_:))))
        isAccessibilityElement = true
        accessibilityTraits = [.allowsDirectInteraction, .updatesFrequently]
        accessibilityLabel = "Terminal"
        updateFont()
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in self.canvas.setNeedsDisplay() }
    }

    required init?(coder: NSCoder) { fatalError() }

    // MARK: Layout

    override func layoutSubviews() {
        super.layoutSubviews()
        let atBottom = isNearBottom
        scrollView.frame = bounds
        relayout(scrollToBottom: atBottom)
    }

    private func updateFont() {
        font = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        boldFont = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .bold)
        cellWidth = ("W" as NSString).size(withAttributes: [.font: font]).width
        lineHeight = ceil(font.lineHeight * 1.08)
        relayout(scrollToBottom: isNearBottom)
    }

    /// Columns that fit the width at a font size (for sizing a terminal the phone owns).
    static func fit(width: CGFloat, height: CGFloat, fontSize: CGFloat) -> (cols: Int, rows: Int) {
        let f = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let cw = ("W" as NSString).size(withAttributes: [.font: f]).width
        return (max(20, Int((width - 12) / cw)), max(8, Int(height / ceil(f.lineHeight * 1.08))))
    }

    /// Font size at which `cols` columns fill `width`, clamped to stay readable (horizontal scroll beyond that).
    static func fontSize(fitting cols: Int, width: CGFloat) -> CGFloat {
        let ratio = ("W" as NSString).size(withAttributes: [.font: UIFont.monospacedSystemFont(ofSize: 100, weight: .regular)]).width / 100
        return min(15, max(9, floor((width - 12) / (CGFloat(cols) * ratio) * 2) / 2))
    }

    private var isNearBottom: Bool {
        scrollView.contentOffset.y + scrollView.bounds.height - scrollView.adjustedContentInset.bottom >= scrollView.contentSize.height - lineHeight * 2
    }

    func relayout(scrollToBottom: Bool) {
        guard let grid else { return }
        let size = CGSize(width: max(bounds.width, CGFloat(grid.cols) * cellWidth + 12),
                          height: CGFloat(grid.lineCount) * lineHeight + 8)
        if scrollView.contentSize != size { scrollView.contentSize = size }
        if scrollToBottom {
            let y = max(-scrollView.adjustedContentInset.top, size.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
            if abs(scrollView.contentOffset.y - y) > 0.5 { scrollView.contentOffset.y = y }
        }
        positionCanvas()
    }

    /// Called after output: keep following the bottom if the user was there.
    func contentChanged() {
        let follow = isNearBottom
        relayout(scrollToBottom: follow)
        canvas.setNeedsDisplay()
    }

    private func positionCanvas() {
        let f = CGRect(origin: scrollView.contentOffset, size: scrollView.bounds.size)
        if canvas.frame != f { canvas.frame = f }
        canvas.setNeedsDisplay()
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) { positionCanvas() }


    // MARK: Drawing

    fileprivate func draw(in rect: CGRect, origin: CGPoint) {
        guard let grid, let ctx = UIGraphicsGetCurrentContext() else { return }
        let dark = traitCollection.userInterfaceStyle == .dark
        let first = max(0, Int((origin.y - 4) / lineHeight))
        let last = min(grid.lineCount - 1, Int((origin.y + rect.height) / lineHeight) + 1)
        guard first <= last else { return }
        let firstCol = max(0, Int((origin.x - 6) / cellWidth))
        let cursor = grid.cursor
        for li in first...last {
            let line = grid.line(li)
            let yPos = CGFloat(li) * lineHeight + 4 - origin.y
            var col = firstCol
            let maxCol = min(line.count, firstCol + Int(rect.width / cellWidth) + 2)
            while col < maxCol {
                // One run of cells with the same attributes.
                let attrs = line[col].attrs
                var end = col
                var text = ""
                while end < maxCol, line[end].attrs == attrs {
                    if !line[end].continuation { text.append(line[end].ch) }
                    end += 1
                }
                var fg = TermPalette.color(attrs.fg, foreground: true, dark: dark)
                var bg = TermPalette.color(attrs.bg, foreground: false, dark: dark)
                if attrs.inverse {
                    let defaultBg = dark ? UIColor.black : UIColor.white
                    (fg, bg) = (bg == .clear ? defaultBg : bg, fg)
                }
                if attrs.bold, case .palette(let i) = attrs.fg, i < 8 { fg = TermPalette.color(.palette(i + 8), foreground: true, dark: dark) }
                if attrs.dim { fg = fg.withAlphaComponent(0.6) }
                let xPos = CGFloat(col) * cellWidth + 6 - origin.x
                let runRect = CGRect(x: xPos, y: yPos, width: CGFloat(end - col) * cellWidth, height: lineHeight)
                if bg != .clear {
                    ctx.setFillColor(bg.cgColor)
                    ctx.fill(runRect)
                }
                if !text.allSatisfy({ $0 == " " }) {
                    var a: [NSAttributedString.Key: Any] = [.font: attrs.bold ? boldFont : font, .foregroundColor: fg]
                    if attrs.underline { a[.underlineStyle] = NSUnderlineStyle.single.rawValue }
                    if attrs.strike { a[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
                    if attrs.italic { a[.obliqueness] = 0.18 }
                    (text as NSString).draw(at: CGPoint(x: xPos, y: yPos + (lineHeight - font.lineHeight) / 2), withAttributes: a)
                }
                col = end
            }
            if grid.cursorVisible, li == cursor.line {
                let cx = CGFloat(cursor.col) * cellWidth + 6 - origin.x
                ctx.setFillColor((tintColor ?? .systemGreen).withAlphaComponent(isFirstResponder ? 0.75 : 0.35).cgColor)
                ctx.fill(CGRect(x: cx, y: yPos, width: cellWidth, height: lineHeight))
            }
        }
    }

    private final class Canvas: UIView {
        weak var owner: TerminalSurfaceView?
        override func draw(_ rect: CGRect) { owner?.draw(in: bounds, origin: frame.origin) }
    }

    // MARK: Gestures

    @objc private func tapped() {
        if isFirstResponder { _ = resignFirstResponder() } else { _ = becomeFirstResponder() }
        canvas.setNeedsDisplay()
    }

    @objc private func pinched(_ g: UIPinchGestureRecognizer) {
        switch g.state {
        case .began: pinchStart = fontSize
        case .changed:
            fontSize = min(22, max(7, (pinchStart * g.scale * 2).rounded() / 2))
        case .ended: onFontSizeChange?(fontSize)
        default: break
        }
    }

    // MARK: Keyboard

    override var canBecomeFirstResponder: Bool { true }
    override var inputAccessoryView: UIView? { accessory }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        canvas.setNeedsDisplay()
        onFocusChange?(isFirstResponder)
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        canvas.setNeedsDisplay()
        onFocusChange?(isFirstResponder)
        return ok
    }

    var hasText: Bool { true }

    // Terminal-friendly keyboard: no autocorrect, capitalization or smart punctuation.
    var autocorrectionType: UITextAutocorrectionType { get { .no } set {} }
    var autocapitalizationType: UITextAutocapitalizationType { get { .none } set {} }
    var spellCheckingType: UITextSpellCheckingType { get { .no } set {} }
    var smartQuotesType: UITextSmartQuotesType { get { .no } set {} }
    var smartDashesType: UITextSmartDashesType { get { .no } set {} }
    var smartInsertDeleteType: UITextSmartInsertDeleteType { get { .no } set {} }
    var keyboardType: UIKeyboardType { get { .asciiCapable } set {} }
    var keyboardAppearance: UIKeyboardAppearance { get { .default } set {} }
    var returnKeyType: UIReturnKeyType { get { .default } set {} }

    func insertText(_ text: String) {
        var t = text.replacingOccurrences(of: "\n", with: "\r")
        if ctrlLatched, let c = t.unicodeScalars.first, t.unicodeScalars.count == 1, let code = Self.controlCode(for: Character(c)) {
            t = code
            ctrlLatched = false
        }
        send?(t)
    }

    func deleteBackward() { send?("\u{7F}") }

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

    private func arrow(_ c: String) -> String { (grid?.applicationCursorKeys ?? false) ? "\u{1B}O\(c)" : "\u{1B}[\(c)" }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var unhandled = Set<UIPress>()
        for press in presses {
            guard let key = press.key else { unhandled.insert(press); continue }
            if let out = hardwareKey(key) { send?(out) } else { unhandled.insert(press) }
        }
        if !unhandled.isEmpty { super.pressesBegan(unhandled, with: event) }
    }

    private func hardwareKey(_ key: UIKey) -> String? {
        let mods = key.modifierFlags
        if mods.contains(.command) { return nil }   // ⌘ shortcuts stay with the system (copy, paste…)
        switch key.keyCode {
        case .keyboardUpArrow: return arrow("A")
        case .keyboardDownArrow: return arrow("B")
        case .keyboardRightArrow: return mods.contains(.alternate) ? "\u{1B}f" : arrow("C")
        case .keyboardLeftArrow: return mods.contains(.alternate) ? "\u{1B}b" : arrow("D")
        case .keyboardEscape: return "\u{1B}"
        case .keyboardTab: return mods.contains(.shift) ? "\u{1B}[Z" : "\t"
        case .keyboardHome: return "\u{1B}[H"
        case .keyboardEnd: return "\u{1B}[F"
        case .keyboardPageUp: return "\u{1B}[5~"
        case .keyboardPageDown: return "\u{1B}[6~"
        case .keyboardDeleteForward: return "\u{1B}[3~"
        default: break
        }
        if mods.contains(.control), let ch = key.charactersIgnoringModifiers.first {
            return Self.controlCode(for: ch)
        }
        if mods.contains(.alternate), !key.charactersIgnoringModifiers.isEmpty, key.keyCode != .keyboardReturnOrEnter {
            return "\u{1B}" + key.charactersIgnoringModifiers   // Meta
        }
        return nil
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        action == #selector(paste(_:)) ? UIPasteboard.general.hasStrings : super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        guard let s = UIPasteboard.general.string else { return }
        let text = s.replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r")
        send?((grid?.bracketedPaste ?? false) ? "\u{1B}[200~\(text)\u{1B}[201~" : text)
    }

    private func accessoryKey(_ key: TerminalAccessoryBar.Key) {
        switch key {
        case .esc: send?("\u{1B}")
        case .tab: send?("\t")
        case .ctrl: ctrlLatched.toggle()
        case .up: send?(arrow("A"))
        case .down: send?(arrow("B"))
        case .left: send?(arrow("D"))
        case .right: send?(arrow("C"))
        case .text(let s): insertText(s)
        case .paste: paste(nil)
        case .hide: _ = resignFirstResponder()
        }
        UIDevice.current.playInputClick()
    }
}

/// The row above the keyboard: esc, tab, ctrl (latching), arrows, | ~ / -, paste, hide.
final class TerminalAccessoryBar: UIInputView, UIInputViewAudioFeedback {
    enum Key: Equatable { case esc, tab, ctrl, up, down, left, right, text(String), paste, hide }
    var enableInputClicksWhenVisible: Bool { true }

    private let onKey: (Key) -> Void
    private var ctrlButton: UIButton?
    var ctrlOn = false {
        didSet {
            var c = ctrlButton?.configuration
            c?.baseBackgroundColor = ctrlOn ? .tintColor : .secondarySystemFill
            c?.baseForegroundColor = ctrlOn ? .white : .label
            ctrlButton?.configuration = c
        }
    }

    init(onKey: @escaping (Key) -> Void) {
        self.onKey = onKey
        super.init(frame: CGRect(x: 0, y: 0, width: 320, height: 48), inputViewStyle: .keyboard)
        allowsSelfSizing = true
        let scroll = UIScrollView()
        scroll.showsHorizontalScrollIndicator = false
        scroll.translatesAutoresizingMaskIntoConstraints = false
        addSubview(scroll)
        let stack = UIStackView()
        stack.axis = .horizontal
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: trailingAnchor),
            scroll.topAnchor.constraint(equalTo: topAnchor),
            scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            scroll.heightAnchor.constraint(equalToConstant: 48),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 8),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -8),
            stack.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            stack.heightAnchor.constraint(equalToConstant: 36),
        ])
        let keys: [(String, Key, String)] = [
            ("esc", .esc, "Escape"), ("tab", .tab, "Tab"), ("ctrl", .ctrl, "Control"),
            ("arrow.up", .up, "Up arrow"), ("arrow.down", .down, "Down arrow"), ("arrow.left", .left, "Left arrow"), ("arrow.right", .right, "Right arrow"),
            ("|", .text("|"), "Pipe"), ("~", .text("~"), "Tilde"), ("/", .text("/"), "Slash"), ("-", .text("-"), "Dash"),
            ("doc.on.clipboard", .paste, "Paste"), ("keyboard.chevron.compact.down", .hide, "Hide keyboard"),
        ]
        for (label, key, a11y) in keys {
            var config = UIButton.Configuration.filled()
            config.baseBackgroundColor = .secondarySystemFill
            config.baseForegroundColor = .label
            config.cornerStyle = .medium
            config.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12)
            if label.contains(".") {
                config.image = UIImage(systemName: label, withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold))
            } else {
                var t = AttributedString(label)
                t.font = .monospacedSystemFont(ofSize: 15, weight: .medium)
                config.attributedTitle = t
            }
            let b = UIButton(configuration: config, primaryAction: UIAction { _ in onKey(key) })
            b.accessibilityLabel = a11y
            b.widthAnchor.constraint(greaterThanOrEqualToConstant: 40).isActive = true
            if key == .ctrl { ctrlButton = b }
            stack.addArrangedSubview(b)
        }
    }

    required init?(coder: NSCoder) { fatalError() }
}
