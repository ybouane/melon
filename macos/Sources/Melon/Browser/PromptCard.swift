import AppKit

/// A native card for engine-driven prompts that Chrome would show as a toolbar bubble (autofill save/update,
/// web-app install). Same look as the password banner; the engine owns the data and is driven by the reply.
@MainActor
final class PromptCard: NSView {
    struct Field { let id: String; let placeholder: String; var value: String }
    private let onChoice: (String, [String: Any]) -> Void
    private var answered = false
    private var fields: [String: NSTextField] = [:]
    private var timer: Timer?
    let promptId: String

    /// `primary`/`secondary` are the button titles; the callback gets "accept" | "decline" and any field values.
    init(promptId: String, symbol: String, title: String, lines: [String], icon: NSImage? = nil,
         fields inputs: [Field] = [], primary: String, secondary: String, timeout: TimeInterval = 120,
         onChoice: @escaping (String, [String: Any]) -> Void) {
        self.promptId = promptId
        self.onChoice = onChoice
        super.init(frame: NSRect(x: 0, y: 0, width: 340, height: 120))
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.13, alpha: 1).cgColor
        layer?.cornerRadius = 12
        layer?.borderColor = NSColor(calibratedWhite: 1, alpha: 0.08).cgColor
        layer?.borderWidth = 1
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = 0.35; layer?.shadowRadius = 18; layer?.shadowOffset = NSSize(width: 0, height: -6)
        setAccessibilityElement(true); setAccessibilityRole(.group); setAccessibilityLabel(title)

        let glyph: NSView
        if let icon {
            let iv = NSImageView(image: icon); iv.imageScaling = .scaleProportionallyUpOrDown
            iv.widthAnchor.constraint(equalToConstant: 22).isActive = true
            iv.heightAnchor.constraint(equalToConstant: 22).isActive = true
            glyph = iv
        } else {
            let iv = NSImageView(image: NSImage(systemSymbolName: symbol, accessibilityDescription: nil) ?? NSImage())
            iv.contentTintColor = NSColor(calibratedRed: 0.55, green: 0.78, blue: 0.45, alpha: 1)
            iv.symbolConfiguration = .init(pointSize: 15, weight: .semibold)
            glyph = iv
        }
        let titleLabel = label(title, size: 13, weight: .semibold, color: .white)
        titleLabel.lineBreakMode = .byTruncatingTail
        let titleRow = NSStackView(views: [glyph, titleLabel]); titleRow.spacing = 8; titleRow.alignment = .centerY

        var rows: [NSView] = [titleRow]
        for l in lines where !l.isEmpty {
            let t = label(l, size: 12, weight: .regular, color: NSColor(calibratedWhite: 0.7, alpha: 1))
            t.maximumNumberOfLines = 6; t.lineBreakMode = .byWordWrapping
            t.preferredMaxLayoutWidth = 300
            rows.append(t)
        }
        for f in inputs {
            let tf = NSTextField(string: f.value); tf.placeholderString = f.placeholder
            tf.font = .systemFont(ofSize: 12); tf.setAccessibilityLabel(f.placeholder)
            tf.widthAnchor.constraint(equalToConstant: 300).isActive = true
            fields[f.id] = tf; rows.append(tf)
        }
        let ok = NSButton(title: primary, target: self, action: #selector(accept))
        ok.bezelStyle = .rounded; ok.keyEquivalent = "\r"; ok.font = .systemFont(ofSize: 12, weight: .semibold)
        let no = NSButton(title: secondary, target: self, action: #selector(decline))
        no.bezelStyle = .rounded; no.font = .systemFont(ofSize: 12); no.keyEquivalent = "\u{1b}"
        let actions = NSStackView(views: [ok, no]); actions.spacing = 8
        rows.append(actions)

        let stack = NSStackView(views: rows)
        stack.orientation = .vertical; stack.spacing = 8; stack.alignment = .leading
        stack.edgeInsets = NSEdgeInsets(top: 12, left: 14, bottom: 12, right: 14)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor), stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor), stack.bottomAnchor.constraint(equalTo: bottomAnchor),
            widthAnchor.constraint(equalToConstant: 340),
        ])
        layoutSubtreeIfNeeded()
        setFrameSize(stack.fittingSize.width > 0 ? NSSize(width: 340, height: stack.fittingSize.height) : frame.size)
        A11y.announce(title, urgent: true)
        timer = Timer.scheduledTimer(withTimeInterval: NSWorkspace.shared.isVoiceOverEnabled ? timeout * 2 : timeout, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.answer("decline") }
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func accept() { answer("accept") }
    @objc private func decline() { answer("decline") }

    private func answer(_ action: String) {
        guard !answered else { return }
        answered = true
        var vals: [String: Any] = [:]
        for (k, f) in fields { vals[k] = f.stringValue }
        onChoice(action, vals)
        dismissCard()
    }
    /// Remove without replying (the engine withdrew the prompt).
    func dismissCard() { timer?.invalidate(); timer = nil; removeFromSuperview() }

    private func label(_ s: String, size: CGFloat, weight: NSFont.Weight, color: NSColor) -> NSTextField {
        let l = NSTextField(wrappingLabelWithString: s)
        l.font = .systemFont(ofSize: size, weight: weight); l.textColor = color
        return l
    }
}
