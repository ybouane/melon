import AppKit

/// Chrome-style "Save password?" / "Update password?" prompt. Mode B has no Browser toolbar to anchor Chromium's
/// own bubble to, so Melon presents this native card over the top-right of the content area; Chrome's password
/// engine (in the engine) owns the data and is driven by the reply: "save" | "never" | "notnow" (✕ / timeout).
@MainActor
final class PasswordSaveBanner: NSView {
    let promptId: String
    private let onChoice: (String) -> Void
    private var timer: Timer?
    private var answered = false
    private var promptSummary = ""

    override func viewDidMoveToSuperview() {
        super.viewDidMoveToSuperview()
        if superview != nil { A11y.announce(promptSummary, urgent: true) }
    }
    /// Esc dismisses the card ("not now") when it holds keyboard focus.
    override func cancelOperation(_ sender: Any?) { answer("notnow") }
    override var acceptsFirstResponder: Bool { true }

    init(promptId: String, host: String, username: String, isUpdate: Bool, onChoice: @escaping (String) -> Void) {
        self.promptId = promptId
        self.onChoice = onChoice
        super.init(frame: NSRect(x: 0, y: 0, width: 330, height: 108))
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.13, alpha: 1).cgColor
        layer?.cornerRadius = 12
        layer?.borderColor = NSColor(calibratedWhite: 1, alpha: 0.08).cgColor
        layer?.borderWidth = 1
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.35
        layer?.shadowRadius = 18
        layer?.shadowOffset = NSSize(width: 0, height: -6)
        setAccessibilityIdentifier("melon.passwordSaveBanner")
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel((isUpdate ? "Update password" : "Save password") + (username.isEmpty ? " for " : " for \(username) on ") + host)
        setAccessibilityHelp("Press Escape to dismiss")
        promptSummary = (isUpdate ? "Update password?" : "Save password?") + " " + (username.isEmpty ? host : "\(username), \(host)")

        let key = NSImageView(image: NSImage(systemSymbolName: "key.fill", accessibilityDescription: nil) ?? NSImage())
        key.contentTintColor = NSColor(calibratedRed: 0.55, green: 0.78, blue: 0.45, alpha: 1)
        key.symbolConfiguration = .init(pointSize: 15, weight: .semibold)

        let title = label(isUpdate ? "Update password?" : "Save password?", size: 13, weight: .semibold, color: .white)
        let titleRow = NSStackView(views: [key, title]); titleRow.spacing = 8; titleRow.alignment = .centerY

        let sub = label(username.isEmpty ? host : "\(username) · \(host)", size: 12, weight: .regular,
                        color: NSColor(calibratedWhite: 0.66, alpha: 1))
        sub.lineBreakMode = .byTruncatingTail

        let save = button(isUpdate ? "Update" : "Save", primary: true, action: #selector(save))
        let notNowBtn = button("Not now", primary: false, action: #selector(notNow))
        let never = button("Never", primary: false, action: #selector(never))
        let dismiss = button("✕", primary: false, action: #selector(notNow))
        dismiss.setAccessibilityLabel("Dismiss"); dismiss.toolTip = "Dismiss"
        dismiss.isBordered = false; dismiss.contentTintColor = NSColor(calibratedWhite: 0.6, alpha: 1)
        let actions = NSStackView(views: isUpdate ? [save, notNowBtn] : [save, notNowBtn, never]); actions.spacing = 8

        let stack = NSStackView(views: [titleRow, sub, actions])
        stack.orientation = .vertical; stack.spacing = 8; stack.alignment = .leading
        stack.edgeInsets = NSEdgeInsets(top: 12, left: 14, bottom: 12, right: 14)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        addSubview(dismiss); dismiss.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor),
            dismiss.topAnchor.constraint(equalTo: topAnchor, constant: 6),
            dismiss.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
        ])
        // The auto-dismiss is generous for VoiceOver users, who need time to hear and reach the buttons.
        let timeout: TimeInterval = NSWorkspace.shared.isVoiceOverEnabled ? 180 : 30
        timer = Timer.scheduledTimer(withTimeInterval: timeout, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.answer("notnow") }
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func save() { answer("save") }
    @objc private func never() { answer("never") }
    @objc private func notNow() { answer("notnow") }

    /// Reply to the engine exactly once, then remove the card.
    private func answer(_ action: String) {
        guard !answered else { return }
        answered = true
        onChoice(action)
        dismissCard()
    }
    /// Remove the card WITHOUT replying (the engine withdrew the prompt, or a newer one replaced it).
    func dismissCard() { timer?.invalidate(); timer = nil; removeFromSuperview() }

    private func label(_ s: String, size: CGFloat, weight: NSFont.Weight, color: NSColor) -> NSTextField {
        let l = NSTextField(labelWithString: s)
        l.font = .systemFont(ofSize: size, weight: weight); l.textColor = color
        return l
    }
    private func button(_ title: String, primary: Bool, action: Selector) -> NSButton {
        let b = NSButton(title: title, target: self, action: action)
        b.bezelStyle = .rounded; b.font = .systemFont(ofSize: 12, weight: primary ? .semibold : .regular)
        b.contentTintColor = primary ? .white : NSColor(calibratedWhite: 0.7, alpha: 1)
        if primary { b.keyEquivalent = "\r" }
        return b
    }
}
