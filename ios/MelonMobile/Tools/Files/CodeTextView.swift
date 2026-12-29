import SwiftUI
import UIKit
import MelonKit

/// What the file screen asks of its code view (and reads back): the text to save, dirty state, find, keyboard.
@Observable @MainActor
final class CodeEditorController {
    fileprivate weak var textView: CodeTextView?
    /// Edited since it was loaded or last saved.
    var isDirty = false
    /// Highlighting is ready (the background lex finished).
    var isHighlighted = false
    var lineCount = 0
    /// The line to scroll to once the file is in.
    fileprivate var pendingLine: Int?

    init(line: Int? = nil) { pendingLine = line }

    /// The text as it is now (the view keeps it; SwiftUI never holds a copy of a big file per keystroke).
    var text: String { textView?.text ?? "" }

    func find() {
        guard let tv = textView else { return }
        tv.findInteraction?.presentFindNavigator(showingReplace: false)
    }

    func beginEditing() {
        guard let tv = textView else { return }
        tv.isEditable = true
        tv.becomeFirstResponder()
    }

    func endEditing() { textView?.resignFirstResponder() }

    func markSaved() { isDirty = false }
}

/// A UITextView for code: TextKit 1 with non-contiguous layout (only what is on screen gets laid out, so thousands of
/// lines scroll smoothly), a line-number gutter pinned to the left edge, optional line wrapping (off = horizontal
/// scrolling with a content width from the widest line), and syntax colors applied only around the visible lines.
struct CodeEditorView: UIViewRepresentable {
    /// The file's content; a new `contentID` replaces what is shown (a reload), otherwise edits stay in the view.
    let content: String
    let contentID: Int
    let language: SyntaxLanguage
    var editable: Bool
    var wraps: Bool
    var lineNumbers: Bool
    let controller: CodeEditorController

    func makeCoordinator() -> CodeHighlighter { CodeHighlighter(controller: controller) }

    func makeUIView(context: Context) -> CodeEditorHost {
        let host = CodeEditorHost()
        let tv = host.textView
        tv.delegate = context.coordinator
        tv.accessibilityIdentifier = "code-text"
        controller.textView = tv
        context.coordinator.attach(tv)
        context.coordinator.load(content, language: language, id: contentID)
        apply(host)
        return host
    }

    func updateUIView(_ host: CodeEditorHost, context: Context) {
        controller.textView = host.textView
        if context.coordinator.contentID != contentID || context.coordinator.language != language {
            context.coordinator.load(content, language: language, id: contentID)
        }
        apply(host)
    }

    private func apply(_ host: CodeEditorHost) {
        let tv = host.textView
        if tv.isEditable != editable {
            tv.isEditable = editable
            if !editable { tv.resignFirstResponder() }
        }
        tv.showsLineNumbers = lineNumbers
        if host.wraps != wraps { host.wraps = wraps }
    }

    static func dismantleUIView(_ host: CodeEditorHost, coordinator: CodeHighlighter) {
        coordinator.cancel()
    }
}

// MARK: - No-wrap host

/// Holds the text view in a horizontal scroll view. Wrapped, the text view is as wide as the screen; unwrapped, it is as
/// wide as the widest line and the outer view scrolls sideways (UITextView itself only lays text out to its own width,
/// and resets a wider text container on its own layout passes, so it can't scroll sideways by itself).
final class CodeEditorHost: UIView, UIScrollViewDelegate {
    let hScroll = UIScrollView()
    let textView = CodeTextView()
    var wraps = true { didSet { if oldValue != wraps { setNeedsLayout() } } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        // Code reads left to right in every language.
        semanticContentAttribute = .forceLeftToRight
        hScroll.semanticContentAttribute = .forceLeftToRight
        backgroundColor = .systemBackground
        hScroll.delegate = self
        hScroll.showsVerticalScrollIndicator = false
        hScroll.alwaysBounceVertical = false
        hScroll.alwaysBounceHorizontal = false
        hScroll.isDirectionalLockEnabled = true
        hScroll.contentInsetAdjustmentBehavior = .never
        hScroll.scrollsToTop = false
        addSubview(hScroll)
        hScroll.addSubview(textView)
        textView.host = self
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        hScroll.frame = bounds
        let w = wraps ? bounds.width : max(bounds.width, textView.noWrapWidth)
        let frame = CGRect(x: 0, y: 0, width: w, height: bounds.height)
        if textView.frame != frame { textView.frame = frame }
        hScroll.contentSize = frame.size
        if wraps, hScroll.contentOffset.x != 0 { hScroll.contentOffset.x = 0 }
        hScroll.showsHorizontalScrollIndicator = !wraps
        textView.showsVerticalScrollIndicator = wraps
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        textView.horizontalShift = scrollView.contentOffset.x
    }

    /// Keep the caret on screen sideways while typing in a long line.
    func revealCaret() {
        guard !wraps, let range = textView.selectedTextRange else { return }
        let caret = textView.caretRect(for: range.end)
        let x = caret.minX
        let left = hScroll.contentOffset.x + textView.textContainerInset.left
        let right = hScroll.contentOffset.x + bounds.width - 24
        var target = hScroll.contentOffset.x
        if x < left { target = max(0, x - textView.textContainerInset.left - 24) }
        else if x > right { target = min(hScroll.contentSize.width - bounds.width, x - bounds.width + 48) }
        if target != hScroll.contentOffset.x { hScroll.setContentOffset(CGPoint(x: target, y: 0), animated: false) }
    }
}

// MARK: - The text view

final class CodeTextView: UITextView {
    let gutter = LineNumberGutter()
    var showsLineNumbers = true { didSet { if oldValue != showsLineNumbers { updateLayoutMetrics() } } }
    /// Widest line in columns (from the lexer), for the no-wrap width.
    var maxColumns = 0 { didSet { if maxColumns != oldValue { host?.setNeedsLayout() } } }
    weak var document: SyntaxDocument? { didSet { gutter.document = document } }
    weak var host: CodeEditorHost?
    /// How far the outer view is scrolled sideways (the gutter stays put).
    var horizontalShift: CGFloat = 0 { didSet { if oldValue != horizontalShift { setNeedsLayout() } } }
    var noWrapWidth: CGFloat { CGFloat(maxColumns + 2) * charWidth + textContainerInset.left + textContainerInset.right }

    let codeFont: UIFont = UIFontMetrics(forTextStyle: .body).scaledFont(for: .monospacedSystemFont(ofSize: 13, weight: .regular), maximumPointSize: 22)
    private(set) lazy var charWidth: CGFloat = ("0" as NSString).size(withAttributes: [.font: codeFont]).width

    var baseAttributes: [NSAttributedString.Key: Any] {
        let ps = NSMutableParagraphStyle()
        ps.defaultTabInterval = charWidth * 4
        ps.tabStops = []
        ps.lineHeightMultiple = 1.08
        ps.baseWritingDirection = .leftToRight
        return [.font: codeFont, .foregroundColor: SyntaxTheme.text, .paragraphStyle: ps]
    }

    init() {
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        layout.allowsNonContiguousLayout = true
        storage.addLayoutManager(layout)
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        super.init(frame: .zero, textContainer: container)
        semanticContentAttribute = .forceLeftToRight

        backgroundColor = .systemBackground
        isEditable = false
        isSelectable = true
        isScrollEnabled = true
        alwaysBounceVertical = true
        keyboardDismissMode = .interactive
        autocorrectionType = .no
        autocapitalizationType = .none
        spellCheckingType = .no
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        inlinePredictionType = .no
        dataDetectorTypes = []
        isFindInteractionEnabled = true
        textDragInteraction?.isEnabled = false
        typingAttributes = baseAttributes
        contentInsetAdjustmentBehavior = .automatic
        inputAccessoryView = makeAccessoryBar()

        gutter.textView = self
        gutter.isUserInteractionEnabled = false
        gutter.contentMode = .redraw
        addSubview(gutter)
        updateLayoutMetrics()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private var gutterWidth: CGFloat {
        guard showsLineNumbers else { return 0 }
        let digits = max(3, String(document?.lineCount ?? 1).count)
        return CGFloat(digits) * gutter.digitWidth + 18
    }

    func updateLayoutMetrics() {
        let left = (showsLineNumbers ? gutterWidth : 0) + 10
        if textContainerInset.left != left {
            textContainerInset = UIEdgeInsets(top: 10, left: left, bottom: 24, right: 12)
            host?.setNeedsLayout()
        }
        gutter.isHidden = !showsLineNumbers
        setNeedsLayout()
        gutter.setNeedsDisplay()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let gw = gutterWidth
        let frame = CGRect(x: contentOffset.x + horizontalShift, y: contentOffset.y, width: gw, height: bounds.height)
        if gutter.frame != frame { gutter.frame = frame }
        if gw + 10 != textContainerInset.left, showsLineNumbers { updateLayoutMetrics() }
        bringSubviewToFront(gutter)
        gutter.setNeedsDisplay()
    }

    /// The lines on screen (plus nothing else): layout is computed for this range only.
    func visibleLines() -> Range<Int>? {
        guard let doc = document, textStorage.length > 0 else { return nil }
        let rect = CGRect(x: contentOffset.x - textContainerInset.left, y: contentOffset.y - textContainerInset.top,
                          width: bounds.width, height: bounds.height)
        let glyphs = layoutManager.glyphRange(forBoundingRect: rect, in: textContainer)
        let chars = layoutManager.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
        let first = doc.line(containing: chars.location)
        let last = doc.line(containing: max(chars.location, NSMaxRange(chars) - 1))
        return first..<(last + 1)
    }

    // MARK: Keyboard bar (Tab, Done)

    private func makeAccessoryBar() -> UIView {
        let bar = UIToolbar(frame: CGRect(x: 0, y: 0, width: 320, height: 44))
        let tab = UIBarButtonItem(title: L("Tab"), primaryAction: UIAction { [weak self] _ in self?.insertIndent() })
        tab.accessibilityLabel = L("Insert indent")
        let done = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.resignFirstResponder() })
        bar.items = [tab, .flexibleSpace(), done]
        bar.sizeToFit()
        return bar
    }

    private func insertIndent() {
        let sample = (textStorage.string as NSString).substring(with: NSRange(location: 0, length: min(textStorage.length, 20_000)))
        insertText(CodeStyle.indent(for: sample))
    }
}

// MARK: - Line numbers

final class LineNumberGutter: UIView {
    weak var textView: CodeTextView?
    weak var document: SyntaxDocument?
    let font = UIFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
    lazy var digitWidth: CGFloat = ("8" as NSString).size(withAttributes: [.font: font]).width

    override init(frame: CGRect) {
        super.init(frame: frame)
        isOpaque = true
        backgroundColor = .systemBackground
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func draw(_ rect: CGRect) {
        guard let tv = textView, let doc = document, let ctx = UIGraphicsGetCurrentContext() else { return }
        UIColor.systemBackground.setFill()
        ctx.fill(bounds)
        UIColor.separator.withAlphaComponent(0.35).setFill()
        ctx.fill(CGRect(x: bounds.width - 1 / max(1, traitCollection.displayScale), y: 0, width: 1 / max(1, traitCollection.displayScale), height: bounds.height))
        let lm = tv.layoutManager
        let inset = tv.textContainerInset
        let ns = tv.textStorage.mutableString
        let caretLine: Int? = tv.isFirstResponder ? doc.line(containing: tv.selectedRange.location) : nil
        let dim: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor.tertiaryLabel]
        let strong: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor.secondaryLabel]
        func drawNumber(_ n: Int, y: CGFloat) {
            let s = String(n + 1) as NSString
            let attrs = n == caretLine ? strong : dim
            let w = s.size(withAttributes: attrs).width
            let codeBaseline = tv.codeFont.ascender
            // Align the number's baseline with the code's first line in the fragment.
            let top = y + codeBaseline - font.ascender
            s.draw(at: CGPoint(x: bounds.width - 9 - w, y: top), withAttributes: attrs)
        }
        if ns.length == 0 { drawNumber(0, y: inset.top - tv.contentOffset.y); return }
        let visible = CGRect(x: 0, y: tv.contentOffset.y - inset.top, width: tv.textContainer.size.width, height: tv.bounds.height)
        let glyphs = lm.glyphRange(forBoundingRect: visible, in: tv.textContainer)
        lm.enumerateLineFragments(forGlyphRange: glyphs) { fragRect, _, _, glyphRange, _ in
            let ci = lm.characterIndexForGlyph(at: glyphRange.location)
            guard ci == 0 || ns.character(at: ci - 1) == 10 else { return }
            let y = fragRect.minY + inset.top - tv.contentOffset.y
            drawNumber(doc.line(containing: ci), y: y)
        }
        let extra = lm.extraLineFragmentRect
        if !extra.isEmpty {
            drawNumber(doc.lineCount - 1, y: extra.minY + inset.top - tv.contentOffset.y)
        }
    }
}

// MARK: - Highlighting

/// Owns the file's `SyntaxDocument`, lexes it once in the background, colors the lines around the viewport as they
/// scroll into view, and after edits re-lexes (debounced) only what changed.
@MainActor
final class CodeHighlighter: NSObject, UITextViewDelegate, NSTextStorageDelegate {
    let controller: CodeEditorController
    private weak var textView: CodeTextView?
    private(set) var document = SyntaxDocument(language: .plain)
    private(set) var contentID = -1
    private(set) var language: SyntaxLanguage = .plain
    /// Lines whose colors are in the text storage.
    private var colored = IndexSet()
    private var ready = false
    private var applying = false
    private var parseTask: Task<Void, Never>?
    private var reparseTask: Task<Void, Never>?

    init(controller: CodeEditorController) { self.controller = controller }

    func attach(_ tv: CodeTextView) {
        textView = tv
        tv.textStorage.delegate = self
    }

    func cancel() {
        parseTask?.cancel()
        reparseTask?.cancel()
    }

    func load(_ text: String, language: SyntaxLanguage, id: Int) {
        guard let tv = textView else { return }
        cancel()
        contentID = id
        self.language = language
        document = SyntaxDocument(language: language)
        tv.document = document
        colored = IndexSet()
        ready = false
        controller.isHighlighted = false
        applying = true
        tv.textStorage.setAttributedString(NSAttributedString(string: text, attributes: tv.baseAttributes))
        applying = false
        tv.contentOffset = CGPoint(x: 0, y: -tv.adjustedContentInset.top)
        controller.isDirty = false
        let units = Array(text.utf16)
        let version = document.version
        let lang = language
        parseTask = Task { [weak self] in
            let snap = await Task.detached(priority: .userInitiated) { SyntaxDocument.parse(units, language: lang) }.value
            guard let self, !Task.isCancelled, self.contentID == id else { return }
            if !self.document.adopt(snap, ifVersion: version) {
                // Edited while lexing: lex again from what's there now.
                self.load(self.textView?.text ?? text, language: lang, id: id)
                return
            }
            self.ready = true
            self.controller.lineCount = self.document.lineCount
            self.controller.isHighlighted = true
            self.textView?.maxColumns = snap.maxLineLength
            if let line = self.controller.pendingLine {
                self.controller.pendingLine = nil
                Task { [weak self] in
                    // A file just pushed may not be on screen yet, and a view without a size can't be scrolled.
                    for _ in 0..<40 where self?.textView?.window == nil || self?.textView?.bounds.height == 0 {
                        try? await Task.sleep(for: .milliseconds(50))
                    }
                    try? await Task.sleep(for: .milliseconds(100))
                    guard self?.contentID == id else { return }
                    await self?.reveal(line: line)
                }
            }
            self.colorVisible()
        }
    }

    /// Scroll a line to the upper third of the screen and mark it for a moment.
    private func reveal(line: Int) async {
        guard let tv = textView else { return }
        let text = tv.textStorage.mutableString
        var range = text.lineRange(for: NSRange(location: 0, length: 0))
        var n = 1
        while n < line, NSMaxRange(range) < text.length {
            range = text.lineRange(for: NSRange(location: NSMaxRange(range), length: 0))
            n += 1
        }
        tv.textStorage.addAttribute(.backgroundColor, value: UIColor.systemYellow.withAlphaComponent(0.3), range: range)
        // A UITextView puts back the position it remembers whenever its height changes, which it does while the text
        // down to the line is first laid out: ask again until it stays.
        for _ in 0..<8 {
            tv.scrollRangeToVisible(range)
            tv.layoutIfNeeded()
            let layout = tv.layoutManager
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            let y = layout.boundingRect(forGlyphRange: glyphs, in: tv.textContainer).minY + tv.textContainerInset.top - tv.bounds.height / 3
            let top = -tv.adjustedContentInset.top
            let bottom = max(top, tv.contentSize.height + tv.adjustedContentInset.bottom - tv.bounds.height)
            let target = min(max(y, top), bottom)
            tv.setContentOffset(CGPoint(x: 0, y: target), animated: false)
            try? await Task.sleep(for: .milliseconds(120))
            // Stayed, or the reader is scrolling: leave it.
            if abs(tv.contentOffset.y - target) < 2 || tv.isDragging || tv.isDecelerating { break }
        }
        colorVisible()
        try? await Task.sleep(for: .seconds(1.6))
        tv.textStorage.removeAttribute(.backgroundColor, range: NSRange(location: 0, length: tv.textStorage.length))
    }

    // Scrolling brings new lines into view.
    func scrollViewDidScroll(_ scrollView: UIScrollView) { colorVisible() }

    func textViewDidChangeSelection(_ textView: UITextView) {
        guard let tv = textView as? CodeTextView else { return }
        tv.gutter.setNeedsDisplay()
        if tv.isFirstResponder { tv.host?.revealCaret() }
    }

    func textViewDidChange(_ textView: UITextView) { controller.isDirty = true }

    nonisolated func textStorage(_ ts: NSTextStorage, didProcessEditing mask: NSTextStorage.EditActions, range: NSRange, changeInLength delta: Int) {
        guard mask.contains(.editedCharacters) else { return }
        MainActor.assumeIsolated { noteEdit(range: range, delta: delta) }
    }

    private func noteEdit(range: NSRange, delta: Int) {
        guard !applying, let ts = textView?.textStorage else { return }
        let before = document.lineCount
        let first = document.line(containing: range.location)
        document.noteEdit(in: ts.mutableString, editedRange: range, changeInLength: delta)
        let shift = document.lineCount - before
        if shift != 0 { colored.shift(startingAt: first + 1, by: shift) }
        controller.lineCount = document.lineCount
        textView?.gutter.setNeedsDisplay()
        scheduleReparse()
    }

    private func scheduleReparse() {
        reparseTask?.cancel()
        reparseTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(140))
            guard let self, !Task.isCancelled, self.ready, let tv = self.textView else { return }
            if tv.markedTextRange != nil { self.scheduleReparse(); return } // don't recolor under an IME composition
            if let changed = self.document.reparse(tv.textStorage.mutableString) {
                self.colored.remove(integersIn: changed)
                // A line typed longer than the widest one widens the no-wrap layout.
                let len = tv.textStorage.length
                let widest = changed.map { self.document.characterRange(ofLines: $0..<($0 + 1), length: len).length }.max() ?? 0
                if widest > tv.maxColumns { tv.maxColumns = widest + 8 }
            }
            self.colorVisible()
        }
    }

    /// Color the lines on screen and a screenful either side, skipping lines already colored.
    func colorVisible() {
        guard ready, !document.highlighter.isPlain, let tv = textView, tv.markedTextRange == nil, let visible = tv.visibleLines() else { return }
        let margin = max(40, visible.count)
        let want = max(0, visible.lowerBound - margin)..<min(document.lineCount, visible.upperBound + margin)
        var missing = IndexSet(integersIn: want)
        missing.subtract(colored)
        guard !missing.isEmpty else { return }
        let ts = tv.textStorage
        let ns = ts.mutableString
        applying = true
        ts.beginEditing()
        for r in missing.rangeView {
            let chars = document.characterRange(ofLines: r, length: ns.length)
            guard chars.length > 0 else { continue }
            ts.addAttribute(.foregroundColor, value: SyntaxTheme.text, range: chars)
            for t in document.tokens(lines: r, in: ns) where NSMaxRange(t.range) <= ns.length {
                ts.addAttribute(.foregroundColor, value: SyntaxTheme.color(t.kind), range: t.range)
            }
        }
        ts.endEditing()
        applying = false
        colored.formUnion(missing)
    }
}

