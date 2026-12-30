import SwiftUI
import UIKit

/// The prompt field: a growing text view (1–6 lines) that also takes pasted images (a SwiftUI TextField only pastes
/// text). Return on a hardware keyboard sends, Shift-Return makes a new line, ⌘Return does the other follow-up; the
/// on-screen keyboard's Return makes a new line, as before.
struct PromptTextView: UIViewRepresentable {
    @Binding var text: String
    var placeholder: String
    /// Whether the field has the keyboard. A plain binding the text view keeps up to date itself: a SwiftUI FocusState
    /// isn't attached to a UIKit view, so SwiftUI reset it to false on the next update, and the field then gave up the
    /// keyboard after one keystroke.
    @Binding var focused: Bool
    var maxLines = 6
    /// Images pasted into the field (the edit menu's Paste, ⌘V).
    var pasteImages: ([UIImage]) -> Void
    var send: () -> Void
    var alternate: (() -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> PasteTextView {
        let v = PasteTextView()
        v.delegate = context.coordinator
        v.font = .preferredFont(forTextStyle: .body)
        v.adjustsFontForContentSizeCategory = true
        v.backgroundColor = .clear
        v.textContainerInset = .zero
        v.textContainer.lineFragmentPadding = 0
        v.isScrollEnabled = false
        v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        v.accessibilityLabel = placeholder
        v.placeholder.text = placeholder
        return v
    }

    func updateUIView(_ v: PasteTextView, context: Context) {
        context.coordinator.parent = self
        if v.text != text { v.text = text }
        v.placeholder.text = placeholder
        v.placeholder.isHidden = !text.isEmpty
        v.accessibilityLabel = placeholder
        v.onPasteImages = pasteImages
        v.onReturn = { modifiers in
            if modifiers.contains(.shift) { return false }
            if modifiers.contains(.command), let alternate { alternate(); return true }
            send()
            return true
        }
        // Focus follows the binding when the binding CHANGES (the view asking for the keyboard, or dismissing it); a
        // redraw with the same value never moves it.
        let c = context.coordinator
        if focused != c.lastFocused {
            c.lastFocused = focused
            if focused, !v.isFirstResponder, v.window != nil {
                DispatchQueue.main.async { v.becomeFirstResponder() }
            } else if !focused, v.isFirstResponder {
                DispatchQueue.main.async { v.resignFirstResponder() }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView v: PasteTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? 280
        let line = v.font?.lineHeight ?? 22
        let fit = v.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let height = min(max(fit, line), line * CGFloat(maxLines))
        v.isScrollEnabled = fit > line * CGFloat(maxLines)
        return CGSize(width: width, height: ceil(height))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: PromptTextView
        /// The focus the binding last asked for (or the text view last reported).
        var lastFocused = false
        init(_ parent: PromptTextView) { self.parent = parent }

        func textViewDidChange(_ v: UITextView) {
            parent.text = v.text
            (v as? PasteTextView)?.placeholder.isHidden = !v.text.isEmpty
            v.invalidateIntrinsicContentSize()
        }
        func textViewDidBeginEditing(_ v: UITextView) { lastFocused = true; if !parent.focused { parent.focused = true } }
        func textViewDidEndEditing(_ v: UITextView) { lastFocused = false; if parent.focused { parent.focused = false } }
    }
}

/// A text view whose Paste also accepts images, and whose hardware Return can send.
final class PasteTextView: UITextView {
    var onPasteImages: (([UIImage]) -> Void)?
    var onReturn: ((UIKeyModifierFlags) -> Bool)?
    let placeholder = UILabel()

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        placeholder.font = .preferredFont(forTextStyle: .body)
        placeholder.adjustsFontForContentSizeCategory = true
        placeholder.textColor = .placeholderText
        placeholder.isAccessibilityElement = false
        addSubview(placeholder)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    /// Laid out by hand: constraints on a scroll view's subview push it off the edge in Arabic. Natural alignment then
    /// puts it on the side its own language starts from.
    override func layoutSubviews() {
        super.layoutSubviews()
        placeholder.frame = CGRect(x: 0, y: 0, width: bounds.width, height: placeholder.intrinsicContentSize.height)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        let pb = UIPasteboard.general
        // An image wins over its text form (a copied photo can also carry a file name or link).
        if pb.hasImages, let images = pb.images, !images.isEmpty, let onPasteImages {
            onPasteImages(images)
            return
        }
        super.paste(sender)
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        if let key = presses.first?.key, key.keyCode == .keyboardReturnOrEnter, let onReturn, onReturn(key.modifierFlags) { return }
        super.pressesBegan(presses, with: event)
    }
}
