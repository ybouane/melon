import SwiftUI
import UIKit

/// The prompt field: a growing text view (1–6 lines) that also takes pasted images (a SwiftUI TextField only pastes
/// text). Return on a hardware keyboard sends, Shift-Return makes a new line, ⌘Return does the other follow-up; the
/// on-screen keyboard's Return makes a new line, as before.
struct PromptTextView: UIViewRepresentable {
    @Binding var text: String
    var placeholder: String
    var focused: FocusState<Bool>.Binding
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
        // Focus follows the SwiftUI focus state both ways (set by a tap here, or by the view asking for the keyboard).
        if focused.wrappedValue, !v.isFirstResponder, v.window != nil {
            DispatchQueue.main.async { v.becomeFirstResponder() }
        } else if !focused.wrappedValue, v.isFirstResponder {
            DispatchQueue.main.async { v.resignFirstResponder() }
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
        init(_ parent: PromptTextView) { self.parent = parent }

        func textViewDidChange(_ v: UITextView) {
            parent.text = v.text
            (v as? PasteTextView)?.placeholder.isHidden = !v.text.isEmpty
            v.invalidateIntrinsicContentSize()
        }
        func textViewDidBeginEditing(_ v: UITextView) { if !parent.focused.wrappedValue { parent.focused.wrappedValue = true } }
        func textViewDidEndEditing(_ v: UITextView) { if parent.focused.wrappedValue { parent.focused.wrappedValue = false } }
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
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.leadingAnchor.constraint(equalTo: leadingAnchor),
            placeholder.topAnchor.constraint(equalTo: topAnchor),
            placeholder.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor),
        ])
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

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
