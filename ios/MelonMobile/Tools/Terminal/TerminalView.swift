import UIKit
import SwiftUI
import MelonKit

extension TermInk {
    func uiColor(dark: Bool) -> UIColor {
        switch self {
        case .foreground: dark ? UIColor(white: 0.92, alpha: 1) : UIColor(white: 0.1, alpha: 1)
        case .background: dark ? UIColor.black : UIColor.white
        case .rgb(let v):
            UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
        }
    }
}

/// The terminal surface: a scroll view over the grid's lines (scrollback + screen) with a viewport-sized canvas that
/// draws only the visible rows. It never scrolls sideways: the PTY is sized to the phone's columns while the phone uses
/// it, and when another client made it wider the text is drawn smaller until the phone takes it back.
/// It is also the keyboard: UIKeyInput for typing with either the system keyboard (plus a row of the keys it lacks) or
/// a terminal keyboard (Esc, Ctrl, Alt, control combos, symbols, navigation), and hardware keys through pressesBegan.
/// A long press selects the word under the finger (drag on to extend it, or drag either handle afterwards), and Copy
/// shows above it; a tap clears it. Nothing typed reaches the PTY while a selection is being dragged.
final class TerminalSurfaceView: UIView, UIKeyInput, UIScrollViewDelegate, UIGestureRecognizerDelegate, UIEditMenuInteractionDelegate, TerminalDisplay {
    enum KeyboardMode: String { case system, terminal }

    var grid: TerminalGrid? { didSet { relayout(scrollToBottom: true) } }
    var send: ((String) -> Void)?
    /// The size the user chose (pinch). Drawn smaller only while the PTY is wider than that fits.
    var preferredFontSize: CGFloat = 12 { didSet { if oldValue != preferredFontSize { updateFont(); reportDesiredSize() } } }
    /// The size actually drawn.
    private(set) var fontSize: CGFloat = 12
    /// Columns × rows that fit the visible area at the preferred size: what the phone sizes the PTY to.
    var onDesiredSize: ((_ cols: Int, _ rows: Int) -> Void)?
    /// Typing, pasting or a key: the phone is the terminal's client in use.
    var onUserInput: (() -> Void)?
    var keyboardMode: KeyboardMode = .system {
        didSet {
            guard oldValue != keyboardMode else { return }
            if isFirstResponder { reloadInputViews() }
            onKeyboardModeChange?(keyboardMode)
        }
    }
    var onKeyboardModeChange: ((KeyboardMode) -> Void)?
    private var lastDesired: (cols: Int, rows: Int)?

    private let scrollView = UIScrollView()
    private let canvas = Canvas()
    private var cellWidth: CGFloat = 7
    private var lineHeight: CGFloat = 15
    private var font = UIFont.monospacedSystemFont(ofSize: 12, weight: .regular)
    private var boldFont = UIFont.monospacedSystemFont(ofSize: 12, weight: .bold)
    /// The latched Ctrl and Alt.
    private var encoder = TerminalEncoder() {
        didSet {
            if encoder.ctrl != oldValue.ctrl { accessory?.ctrlOn = encoder.ctrl != .off; terminalKeyboard?.setMod(.ctrl, encoder.ctrl) }
            if encoder.alt != oldValue.alt { accessory?.altOn = encoder.alt != .off; terminalKeyboard?.setMod(.alt, encoder.alt) }
        }
    }
    /// Made once, in `init`, not on first use: building a keyboard makes UIKit ask for `inputView` again, which re-entered a
    /// lazy getter until the stack ran out.
    private var accessory: TerminalAccessoryBar?
    private var terminalKeyboard: TerminalKeyboardView?
    private var pinchStart: CGFloat = 12
    // Selection
    private(set) var selection: TerminalSelection? { didSet { if oldValue != selection { selectionChanged() } } }
    /// A long press or a handle is being dragged.
    private var isDraggingSelection = false
    /// The word the long press started on: dragging extends from it, either way.
    private var pressWord: TerminalSelection?
    /// From the finger to the cell the dragged handle marks (the knob sits above / below the text).
    private var handleGrab: CGPoint = .zero
    /// Where the finger is while dragging, for scrolling when it nears the top or bottom.
    private var dragPoint: CGPoint?
    private var autoScroll: CADisplayLink?
    private lazy var startHandle = SelectionHandle(isStart: true)
    private lazy var endHandle = SelectionHandle(isStart: false)
    private lazy var editMenu = UIEditMenuInteraction(delegate: self)
    var onFontSizeChange: ((CGFloat) -> Void)?
    var onFocusChange: ((Bool) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        scrollView.delegate = self
        scrollView.alwaysBounceVertical = true
        scrollView.alwaysBounceHorizontal = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.isDirectionalLockEnabled = true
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
        tap.delegate = self
        addGestureRecognizer(tap)
        addGestureRecognizer(UIPinchGestureRecognizer(target: self, action: #selector(pinched(_:))))
        let press = UILongPressGestureRecognizer(target: self, action: #selector(longPressed(_:)))
        press.minimumPressDuration = 0.35
        press.delegate = self
        addGestureRecognizer(press)
        addInteraction(editMenu)
        for h in [startHandle, endHandle] {
            h.isHidden = true
            h.tintColor = tintColor
            addSubview(h)
            h.addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(handleDragged(_:))))
        }
        isAccessibilityElement = true
        accessibilityTraits = [.allowsDirectInteraction, .updatesFrequently]
        accessibilityLabel = L("Terminal")
        updateFont()
        accessory = TerminalAccessoryBar { [weak self] key in self?.accessoryKey(key) }
        terminalKeyboard = TerminalKeyboardView { [weak self] key in self?.accessoryKey(key) }
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in self.canvas.setNeedsDisplay() }
    }

    required init?(coder: NSCoder) { fatalError() }

    // MARK: Layout

    override func layoutSubviews() {
        super.layoutSubviews()
        let atBottom = isNearBottom
        let widthChanged = scrollView.frame.width != bounds.width
        scrollView.frame = bounds
        if widthChanged { updateFont() } else { relayout(scrollToBottom: atBottom) }
        reportDesiredSize()
    }

    /// The drawn size: the preferred one, or smaller while the PTY has more columns than fit at it.
    private var fittedFontSize: CGFloat {
        guard let grid, bounds.width > 40 else { return preferredFontSize }
        return min(preferredFontSize, Self.fontSize(fitting: grid.cols, width: bounds.width))
    }

    private func updateFont() {
        fontSize = fittedFontSize
        font = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        boldFont = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .bold)
        cellWidth = ("W" as NSString).size(withAttributes: [.font: font]).width
        lineHeight = CGFloat(TerminalMetrics.lineHeight(fontLineHeight: font.lineHeight))
        relayout(scrollToBottom: isNearBottom)
    }

    /// Columns × rows that fit a size at a font size.
    static func fit(width: CGFloat, height: CGFloat, fontSize: CGFloat) -> (cols: Int, rows: Int) {
        let f = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
        let cw = ("W" as NSString).size(withAttributes: [.font: f]).width
        return TerminalMetrics.fit(width: width, height: height, cellWidth: cw,
                                   lineHeight: TerminalMetrics.lineHeight(fontLineHeight: f.lineHeight))
    }

    /// Font size at which `cols` columns fit `width`.
    static func fontSize(fitting cols: Int, width: CGFloat) -> CGFloat {
        let ratio = ("W" as NSString).size(withAttributes: [.font: UIFont.monospacedSystemFont(ofSize: 100, weight: .regular)]).width / 100
        return CGFloat(TerminalMetrics.fontSize(fitting: cols, width: width, ratio: ratio))
    }

    /// Tells the controller the grid that fits the visible area, when it changes.
    private func reportDesiredSize() {
        let visible = scrollView.bounds.inset(by: scrollView.adjustedContentInset)
        guard visible.width > 40, visible.height > 40 else { return }
        let d = Self.fit(width: visible.width, height: visible.height, fontSize: preferredFontSize)
        if lastDesired.map({ $0 != d }) ?? true {
            lastDesired = d
            onDesiredSize?(d.cols, d.rows)
        }
    }

    private var isNearBottom: Bool {
        scrollView.contentOffset.y + scrollView.bounds.height - scrollView.adjustedContentInset.bottom >= scrollView.contentSize.height - lineHeight * 2
    }

    func relayout(scrollToBottom: Bool) {
        guard let grid else { return }
        // The PTY's width changed (a refit, another client): pick the size that fits it before laying out.
        if abs(fittedFontSize - fontSize) > 0.01 { updateFont(); return }
        // As wide as the view, never wider: the terminal only scrolls up and down.
        let size = CGSize(width: bounds.width, height: CGFloat(grid.lineCount) * lineHeight + 8)
        if scrollView.contentSize != size { scrollView.contentSize = size }
        if scrollToBottom {
            let y = max(-scrollView.adjustedContentInset.top, size.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
            if abs(scrollView.contentOffset.y - y) > 0.5 { scrollView.contentOffset.y = y }
        }
        positionCanvas()
    }

    /// Called after output: keep following the bottom if the user was there.
    func contentChanged() {
        // While text is selected the view stays where it is, so the selection doesn't scroll away under new output.
        let follow = isNearBottom && selection == nil
        relayout(scrollToBottom: follow)
        canvas.setNeedsDisplay()
    }

    private func positionCanvas() {
        let f = CGRect(origin: scrollView.contentOffset, size: scrollView.bounds.size)
        if canvas.frame != f { canvas.frame = f }
        canvas.setNeedsDisplay()
        positionHandles()
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset.x != 0 { scrollView.contentOffset.x = 0 }
        positionCanvas()
        positionHandles()
    }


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
                let style = TermStyle(attrs, dark: dark)
                var fg = style.fg.uiColor(dark: dark)
                if style.dim { fg = fg.withAlphaComponent(0.6) }
                let xPos = CGFloat(col) * cellWidth + 6 - origin.x
                let runRect = CGRect(x: xPos, y: yPos, width: CGFloat(end - col) * cellWidth, height: lineHeight)
                if let bg = style.bg {
                    ctx.setFillColor(bg.uiColor(dark: dark).cgColor)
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
            if let sel = selection, let cols = sel.columns(onLine: li, width: max(line.count, grid.cols)) {
                let x0 = CGFloat(cols.lowerBound) * cellWidth + 6 - origin.x
                ctx.setFillColor((tintColor ?? .systemBlue).withAlphaComponent(0.3).cgColor)
                ctx.fill(CGRect(x: x0, y: yPos, width: CGFloat(cols.count) * cellWidth, height: lineHeight))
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
        // A tap puts a selection away (and nothing else).
        if selection != nil { clearSelection(); return }
        if isFirstResponder { _ = resignFirstResponder() } else { _ = becomeFirstResponder() }
        canvas.setNeedsDisplay()
    }

    @objc private func pinched(_ g: UIPinchGestureRecognizer) {
        switch g.state {
        case .began: pinchStart = preferredFontSize
        case .changed:
            // Zooming changes how many columns fit: the PTY follows (debounced by the controller).
            let size = CGFloat(TerminalMetrics.pinched(from: pinchStart, scale: g.scale))
            if size != preferredFontSize { preferredFontSize = size; onFontSizeChange?(size) }
        default: break
        }
    }

    // MARK: Keyboard

    override var canBecomeFirstResponder: Bool { true }
    override var inputAccessoryView: UIView? { keyboardMode == .system ? accessory : nil }
    override var inputView: UIView? { keyboardMode == .terminal ? terminalKeyboard : nil }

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

    func insertText(_ text: String) { input(encoder.typed(text)) }

    func deleteBackward() { input(encoder.deleteBackward()) }

    /// Everything the user sends goes through here.
    private func input(_ text: String) {
        // Mid-selection, keys don't reach the PTY; typing once it's made puts it away and types as usual.
        if isDraggingSelection { return }
        if selection != nil { clearSelection() }
        onUserInput?()
        send?(text)
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var unhandled = Set<UIPress>()
        for press in presses {
            guard let key = press.key else { unhandled.insert(press); continue }
            if let out = hardwareKey(key) { input(out) } else { unhandled.insert(press) }
        }
        if !unhandled.isEmpty { super.pressesBegan(unhandled, with: event) }
    }

    private func hardwareKey(_ key: UIKey) -> String? {
        let mods = key.modifierFlags
        if mods.contains(.command) { return nil }   // ⌘ shortcuts stay with the system (copy, paste…)
        let name: TerminalHardwareKey = switch key.keyCode {
        case .keyboardUpArrow: .up
        case .keyboardDownArrow: .down
        case .keyboardRightArrow: .right
        case .keyboardLeftArrow: .left
        case .keyboardEscape: .escape
        case .keyboardTab: .tab
        case .keyboardHome: .home
        case .keyboardEnd: .end
        case .keyboardPageUp: .pageUp
        case .keyboardPageDown: .pageDown
        case .keyboardDeleteForward: .deleteForward
        case .keyboardReturnOrEnter: .enter
        default: .other
        }
        return TerminalEncoder.hardware(name, characters: key.charactersIgnoringModifiers, shift: mods.contains(.shift),
                                        control: mods.contains(.control), alternate: mods.contains(.alternate),
                                        applicationCursorKeys: grid?.applicationCursorKeys ?? false)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(copy(_:)) { return selection != nil }
        if action == #selector(selectAll(_:)) { return (grid?.lineCount ?? 0) > 0 }
        return action == #selector(paste(_:)) ? UIPasteboard.general.hasStrings : super.canPerformAction(action, withSender: sender)
    }

    override func copy(_ sender: Any?) {
        guard let text = selectedText, !text.isEmpty else { return }
        UIPasteboard.general.string = text
        clearSelection()
    }

    override func selectAll(_ sender: Any?) {
        guard let grid, grid.lineCount > 0 else { return }
        selection = .all(lines: grid.lineCount, cols: grid.cols)
        showEditMenu()
    }

    override func paste(_ sender: Any?) {
        guard let s = UIPasteboard.general.string else { return }
        input(TerminalEncoder.paste(s, bracketed: grid?.bracketedPaste ?? false))
    }

    // MARK: Selection

    /// Drops the selection (its handles and menu go with it). Also after a repaint from the PTY's scrollback, whose
    /// lines no longer match.
    func clearSelection() {
        guard selection != nil || isDraggingSelection else { return }
        isDraggingSelection = false
        stopAutoScroll()
        editMenu.dismissMenu()
        selection = nil
    }

    var selectedText: String? {
        guard let selection, let grid else { return nil }
        return selection.text(lines: grid.lineCount) { TerminalSelection.characters(grid.line($0)) }
    }

    /// The cell under a point of this view (clamped to the lines and columns there are).
    private func position(at p: CGPoint) -> TerminalSelection.Position {
        let lines = max(1, grid?.lineCount ?? 1), cols = max(1, grid?.cols ?? 1)
        let y = p.y + scrollView.contentOffset.y - 4
        let line = min(lines - 1, max(0, Int(floor(y / lineHeight))))
        let col = min(cols - 1, max(0, Int(floor((p.x - 6) / cellWidth))))
        return .init(line: line, col: col)
    }

    /// A cell's rectangle in this view.
    private func rect(of p: TerminalSelection.Position) -> CGRect {
        CGRect(x: CGFloat(p.col) * cellWidth + 6, y: CGFloat(p.line) * lineHeight + 4 - scrollView.contentOffset.y,
               width: cellWidth, height: lineHeight)
    }

    @objc private func longPressed(_ g: UILongPressGestureRecognizer) {
        guard let grid else { return }
        let p = g.location(in: self)
        switch g.state {
        case .began:
            let at = position(at: p)
            let word = TerminalSelection.word(at: at, in: TerminalSelection.characters(grid.line(at.line)))
            pressWord = word
            isDraggingSelection = true
            editMenu.dismissMenu()
            selection = word
            UISelectionFeedbackGenerator().selectionChanged()
        case .changed:
            dragPoint = p
            extendFromPress(to: p)
            updateAutoScroll()
        case .ended:
            endDrag()
        default:
            endDrag()
        }
    }

    /// Long press then drag: the selection grows from the pressed word towards the finger, either way.
    private func extendFromPress(to p: CGPoint) {
        guard let word = pressWord else { return }
        let next = TerminalSelection.dragged(from: word, to: position(at: p))
        if next != selection { selection = next; UISelectionFeedbackGenerator().selectionChanged() }
    }

    @objc private func handleDragged(_ g: UIPanGestureRecognizer) {
        guard let handle = g.view as? SelectionHandle, let sel = selection else { return }
        let p = g.location(in: self)
        switch g.state {
        case .began:
            // The dragged end moves; the other stays put.
            let marks = handle.isStart ? sel.start : sel.end
            selection = sel.grabbing(start: handle.isStart)
            let cell = rect(of: marks)
            handleGrab = CGPoint(x: cell.midX - p.x, y: cell.midY - p.y)
            pressWord = nil
            isDraggingSelection = true
            editMenu.dismissMenu()
        case .changed:
            dragPoint = p
            moveHead(to: p)
            updateAutoScroll()
        default:
            endDrag()
        }
    }

    private func moveHead(to p: CGPoint) {
        guard var sel = selection else { return }
        let at = position(at: CGPoint(x: p.x + handleGrab.x, y: p.y + handleGrab.y))
        guard at != sel.head else { return }
        sel.head = at
        selection = sel
        UISelectionFeedbackGenerator().selectionChanged()
    }

    private func endDrag() {
        guard isDraggingSelection else { return }
        isDraggingSelection = false
        dragPoint = nil
        pressWord = nil
        stopAutoScroll()
        if selection != nil { showEditMenu() }
    }

    private func selectionChanged() {
        canvas.setNeedsDisplay()
        positionHandles()
    }

    /// The handles sit on the selection's two ends (hidden while an end is scrolled out of sight).
    private func positionHandles() {
        guard let sel = selection else { startHandle.isHidden = true; endHandle.isHidden = true; return }
        let visible = bounds.insetBy(dx: 0, dy: -lineHeight)
        let a = rect(of: sel.start), b = rect(of: sel.end)
        startHandle.place(at: CGPoint(x: a.minX, y: a.minY), lineHeight: lineHeight)
        endHandle.place(at: CGPoint(x: b.maxX, y: b.maxY), lineHeight: lineHeight)
        startHandle.isHidden = !visible.contains(CGPoint(x: a.minX, y: a.midY))
        endHandle.isHidden = !visible.contains(CGPoint(x: b.maxX, y: b.midY))
    }

    private func showEditMenu() {
        guard let sel = selection else { return }
        let r = rect(of: sel.start)
        let point = CGPoint(x: min(max(r.minX, 40), bounds.width - 40), y: max(r.minY, 8))
        editMenu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: point))
    }

    func editMenuInteraction(_ interaction: UIEditMenuInteraction, menuFor configuration: UIEditMenuConfiguration,
                             suggestedActions: [UIMenuElement]) -> UIMenu? {
        guard selection != nil else { return nil }
        var items: [UIMenuElement] = [
            UIAction(title: L("Copy"), image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in self?.copy(nil) },
            UIAction(title: L("Select All"), image: UIImage(systemName: "selection.pin.in.out")) { [weak self] _ in self?.selectAll(nil) },
        ]
        if UIPasteboard.general.hasStrings {
            items.append(UIAction(title: L("Paste"), image: UIImage(systemName: "doc.on.clipboard")) { [weak self] _ in
                self?.clearSelection(); self?.paste(nil)
            })
        }
        return UIMenu(children: items)
    }

    func editMenuInteraction(_ interaction: UIEditMenuInteraction, targetRectFor configuration: UIEditMenuConfiguration) -> CGRect {
        guard let sel = selection else { return .null }
        let a = rect(of: sel.start), b = rect(of: sel.end)
        let top = max(a.minY, 0), bottom = min(b.maxY, bounds.height)
        guard top < bottom else { return CGRect(x: a.minX, y: max(0, min(a.minY, bounds.height - 1)), width: 1, height: 1) }
        let multiLine = sel.start.line != sel.end.line
        return CGRect(x: multiLine ? 6 : a.minX, y: top, width: multiLine ? bounds.width - 12 : b.maxX - a.minX, height: bottom - top)
    }

    /// Dragging near the top or bottom edge scrolls the terminal, so a selection can reach beyond what's on screen.
    private func updateAutoScroll() {
        guard let p = dragPoint else { stopAutoScroll(); return }
        let visible = bounds.inset(by: scrollView.adjustedContentInset)
        let near = p.y < visible.minY + 36 || p.y > visible.maxY - 36
        if near, autoScroll == nil {
            let link = CADisplayLink(target: self, selector: #selector(autoScrollTick))
            link.add(to: .main, forMode: .common)
            autoScroll = link
        } else if !near { stopAutoScroll() }
    }

    @objc private func autoScrollTick() {
        guard let p = dragPoint, isDraggingSelection else { stopAutoScroll(); return }
        let visible = bounds.inset(by: scrollView.adjustedContentInset)
        let dy: CGFloat = p.y < visible.minY + 36 ? -max(2, (visible.minY + 36 - p.y) / 3) : p.y > visible.maxY - 36 ? max(2, (p.y - visible.maxY + 36) / 3) : 0
        guard dy != 0 else { stopAutoScroll(); return }
        let minY = -scrollView.adjustedContentInset.top
        let maxY = max(minY, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
        let y = min(maxY, max(minY, scrollView.contentOffset.y + dy))
        guard y != scrollView.contentOffset.y else { return }
        scrollView.contentOffset.y = y
        if pressWord != nil { extendFromPress(to: p) } else { moveHead(to: p) }
    }

    private func stopAutoScroll() {
        autoScroll?.invalidate()
        autoScroll = nil
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        // A handle's own drag only: touching it must not clear the selection or start a new one.
        !(touch.view is SelectionHandle)
    }

    override func tintColorDidChange() {
        super.tintColorDidChange()
        startHandle.tintColor = tintColor
        endHandle.tintColor = tintColor
        canvas.setNeedsDisplay()
    }

    private func accessoryKey(_ key: TerminalKey) {
        switch key {
        case .ctrl: encoder.ctrl = encoder.ctrl == .off ? .once : .off
        case .alt: encoder.alt = encoder.alt == .off ? .once : .off
        case .setMod(let kind, let s):
            if kind == .ctrl { encoder.ctrl = s } else if kind == .alt { encoder.alt = s }
        case .copy: copy(nil)
        case .selectAll: selectAll(nil)
        case .control(let ch): if let code = encoder.control(ch) { input(code) }
        case .backspace: deleteBackward()
        case .enter: insertText("\r")
        case .text(let s): insertText(s)
        case .paste: paste(nil)
        case .hide: _ = resignFirstResponder()
        case .systemKeyboard: keyboardMode = .system
        case .terminalKeyboard: keyboardMode = .terminal
        default:
            if let out = TerminalEncoder.sequence(key, applicationCursorKeys: grid?.applicationCursorKeys ?? false) { input(out) }
        }
        UIDevice.current.playInputClick()
    }
}

/// One end of a terminal selection: a stem as tall as a line with a round knob above (start) or below (end), inside a
/// finger-sized touch area.
private final class SelectionHandle: UIView {
    let isStart: Bool
    private let stem = UIView()
    private let knob = UIView()
    private static let touch: CGFloat = 44

    init(isStart: Bool) {
        self.isStart = isStart
        super.init(frame: CGRect(x: 0, y: 0, width: Self.touch, height: Self.touch))
        backgroundColor = .clear
        for v in [stem, knob] { v.isUserInteractionEnabled = false; addSubview(v) }
        knob.layer.cornerRadius = 5
        isAccessibilityElement = false
    }

    required init?(coder: NSCoder) { fatalError() }

    override func tintColorDidChange() {
        super.tintColorDidChange()
        stem.backgroundColor = tintColor
        knob.backgroundColor = tintColor
    }

    /// `edge` is the selection's top-left (start) or bottom-right (end) corner.
    func place(at edge: CGPoint, lineHeight: CGFloat) {
        let h = lineHeight + 10 + Self.touch / 2
        frame = CGRect(x: edge.x - Self.touch / 2, y: isStart ? edge.y - 10 - Self.touch / 4 : edge.y - lineHeight - Self.touch / 4,
                       width: Self.touch, height: h)
        let midX = Self.touch / 2
        if isStart {
            knob.frame = CGRect(x: midX - 5, y: Self.touch / 4, width: 10, height: 10)
            stem.frame = CGRect(x: midX - 1, y: Self.touch / 4 + 8, width: 2, height: lineHeight + 2)
        } else {
            stem.frame = CGRect(x: midX - 1, y: Self.touch / 4, width: 2, height: lineHeight + 2)
            knob.frame = CGRect(x: midX - 5, y: Self.touch / 4 + lineHeight, width: 10, height: 10)
        }
        stem.backgroundColor = tintColor
        knob.backgroundColor = tintColor
    }
}

/// One key cap, shared by the accessory row and the terminal keyboard.
@MainActor
private func makeKeyButton(_ label: String, key: TerminalKey, a11y: String, prominent: Bool = false, fontSize: CGFloat = 15,
                           onKey: @escaping (TerminalKey) -> Void) -> UIButton {
    var config = UIButton.Configuration.filled()
    config.baseBackgroundColor = prominent ? .tertiarySystemFill : .secondarySystemFill
    config.baseForegroundColor = .label
    config.cornerStyle = .medium
    config.contentInsets = NSDirectionalEdgeInsets(top: 2, leading: 2, bottom: 2, trailing: 2)
    config.titleLineBreakMode = .byClipping
    if label.contains("."), label.count > 1 {
        config.image = UIImage(systemName: label.hasSuffix(".") ? String(label.dropLast()) : label, withConfiguration: UIImage.SymbolConfiguration(pointSize: fontSize - 1, weight: .semibold))
    } else {
        var t = AttributedString(label)
        t.font = .monospacedSystemFont(ofSize: fontSize, weight: .medium)
        config.attributedTitle = t
    }
    let b = RepeatingKeyButton(configuration: config, primaryAction: nil)
    b.key = key
    b.onKey = onKey
    b.accessibilityLabel = a11y
    return b
}

/// Sends its key on touch-up; arrows and delete repeat while held.
private final class RepeatingKeyButton: UIButton {
    var key: TerminalKey = .esc
    var onKey: ((TerminalKey) -> Void)?
    private var timer: Timer?
    private var fired = false

    override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        fired = false
        if key.repeats {
            timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    self.fire()
                    self.timer = Timer.scheduledTimer(withTimeInterval: 0.07, repeats: true) { [weak self] _ in
                        MainActor.assumeIsolated { self?.fire() }
                    }
                }
            }
        }
        return super.beginTracking(touch, with: event)
    }

    override func endTracking(_ touch: UITouch?, with event: UIEvent?) {
        super.endTracking(touch, with: event)
        stop()
        if !fired, let touch, bounds.insetBy(dx: -12, dy: -12).contains(touch.location(in: self)) { onKey?(key) }
    }

    override func cancelTracking(with event: UIEvent?) {
        super.cancelTracking(with: event)
        stop()
    }

    private func fire() { fired = true; onKey?(key) }
    private func stop() { timer?.invalidate(); timer = nil }
}

/// Tints a latching key (Ctrl, Alt) while it's on.
@MainActor
private func setLatched(_ b: UIButton?, _ on: Bool) {
    guard let b, var c = b.configuration else { return }
    c.baseBackgroundColor = on ? .tintColor : .secondarySystemFill
    c.baseForegroundColor = on ? .white : .label
    b.configuration = c
}

/// The row above the system keyboard: the terminal keyboard, esc, tab, ctrl and alt (latching), arrows, | ~ / -, paste, hide.
final class TerminalAccessoryBar: UIInputView, UIInputViewAudioFeedback {
    var enableInputClicksWhenVisible: Bool { true }

    private var ctrlButton: UIButton?
    private var altButton: UIButton?
    var ctrlOn = false { didSet { setLatched(ctrlButton, ctrlOn) } }
    var altOn = false { didSet { setLatched(altButton, altOn) } }

    init(onKey: @escaping (TerminalKey) -> Void) {
        let pad = UIDevice.current.userInterfaceIdiom == .pad
        let height: CGFloat = pad ? 54 : 48
        super.init(frame: CGRect(x: 0, y: 0, width: 320, height: height), inputViewStyle: .keyboard)
        allowsSelfSizing = true
        let scroll = UIScrollView()
        scroll.showsHorizontalScrollIndicator = false
        scroll.translatesAutoresizingMaskIntoConstraints = false
        addSubview(scroll)
        let stack = UIStackView()
        stack.axis = .horizontal
        stack.spacing = pad ? 4 : 6
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        let keyHeight: CGFloat = pad ? 42 : 36
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: trailingAnchor),
            scroll.topAnchor.constraint(equalTo: topAnchor),
            scroll.bottomAnchor.constraint(equalTo: bottomAnchor),
            scroll.heightAnchor.constraint(equalToConstant: height),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 8),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -8),
            stack.centerYAnchor.constraint(equalTo: scroll.centerYAnchor),
            stack.heightAnchor.constraint(equalToConstant: keyHeight),
        ])
        func add(_ keys: [TerminalAccessoryKey]) {
            for k in keys {
                let narrow = if case .text = k.key, pad { true } else { false }
                let b = makeKeyButton(k.label, key: k.key, a11y: k.a11y, fontSize: pad ? 17 : 15, onKey: onKey)
                b.widthAnchor.constraint(greaterThanOrEqualToConstant: pad ? (narrow ? 34 : 44) : 40).isActive = true
                if k.key == .ctrl { ctrlButton = b }
                if k.key == .alt { altButton = b }
                stack.addArrangedSubview(b)
            }
        }
        func gap() {
            // Springs between the groups: on a wide screen the bar spreads across it; narrow, it scrolls.
            let v = UIView()
            v.setContentHuggingPriority(.init(1), for: .horizontal)
            v.widthAnchor.constraint(greaterThanOrEqualToConstant: 8).isActive = true
            stack.addArrangedSubview(v)
        }
        if pad { stack.widthAnchor.constraint(greaterThanOrEqualTo: scroll.frameLayoutGuide.widthAnchor, constant: -16).isActive = true }
        for (i, group) in TerminalAccessoryKey.groups(pad: pad).enumerated() {
            if i > 0 { gap() }
            add(group)
        }
    }

    required init?(coder: NSCoder) { fatalError() }
}
