import AppKit

/// An invisible native field laid exactly over a page's field, typed for what macOS should AutoFill (a password or a
/// verification code), and given focus so macOS shows its own suggestion right under the page's field. What macOS
/// fills is handed to `onFill`; any other key goes straight back to the page (the overlay steps aside first, so the
/// keystroke lands in the page's field), as do Escape, a scroll or a click elsewhere.
@MainActor
final class NativeFieldOverlay: NSObject {
    enum Kind { case password, code }
    enum Outcome { case filled, dismissed, nothingOffered }

    var onFill: (([String: String]) -> Void)?
    var onEnd: ((Outcome) -> Void)?

    private let kind: Kind
    private let frame: NSRect
    private weak var host: NSView?
    private weak var returnFocus: NSResponder?
    private var fields: [(key: String, field: NSTextField)] = []
    private var monitors: [Any] = []
    private var poll: Timer?
    private var started = Date()
    private var panelSeen = false
    private var settledAt: Date?
    private var ended = false
    /// The overlay currently offering, if any.
    private(set) static weak var live: NativeFieldOverlay?

    init(kind: Kind, over frame: NSRect, in host: NSView) {
        self.kind = kind
        self.frame = frame
        self.host = host
        super.init()
    }

    /// Lay the field and focus it. False when there's no window to do it in.
    func start() -> Bool {
        guard let host, let window = host.window else { return false }
        returnFocus = window.firstResponder
        func make(_ secure: Bool, _ type: NSTextContentType) -> NSTextField {
            let f = secure ? NSSecureTextField(frame: frame) : NSTextField(frame: frame)
            f.contentType = type
            f.alphaValue = 0          // invisible; macOS still offers its AutoFill for it
            f.isBordered = false
            f.drawsBackground = false
            f.focusRingType = .none
            f.refusesFirstResponder = false
            host.addSubview(f, positioned: .above, relativeTo: nil)
            return f
        }
        switch kind {
        case .password:
            // The username rides along (macOS fills both when you pick a saved password); the password field has focus.
            fields = [("username", make(false, .username)), ("current-password", make(true, .password))]
        case .code:
            fields = [("one-time-code", make(false, .oneTimeCode))]
        }
        guard let main = fields.last?.field, window.makeFirstResponder(main) else { teardown(); return false }
        started = Date()
        Self.live = self
        poll = Timer.scheduledTimer(withTimeInterval: 0.12, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        monitors.append(NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in self?.key(e) ?? e } as Any)
        monitors.append(NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] e in
            self?.mouse(e)
            return e
        } as Any)
        monitors.append(NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] e in
            if let self, e.window === self.host?.window { self.end(restoreFocus: true, .dismissed) }
            return e
        } as Any)
        return true
    }

    /// Step aside: remove the fields, and hand focus back to the page when asked.
    func end(restoreFocus: Bool, _ outcome: Outcome = .dismissed) {
        guard !ended else { return }
        ended = true
        if Self.live === self { Self.live = nil }
        let window = host?.window
        let ownFocus = isFocused
        // Hand focus on before the fields go, so their editing ends the normal way and macOS takes its panel down.
        if ownFocus, let window {
            if restoreFocus, let v = returnFocus as? NSView, v.window === window { window.makeFirstResponder(v) }
            else if restoreFocus, let host { window.makeFirstResponder(host) }
            else { window.makeFirstResponder(nil) }
        }
        teardown()
        // macOS shows its panel a moment after the field takes focus, so it can still arrive after the field is gone:
        // keep it down for a few seconds, unless a new offer has started or another AutoFill field has focus.
        if outcome != .nothingOffered {
            var sweeps = 0
            Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { t in
                Task { @MainActor in
                    sweeps += 1
                    let editing = (NSApp.keyWindow?.firstResponder as? NSTextView)?.delegate as? NSTextField
                    if sweeps > 40 || NativeFieldOverlay.live != nil || editing?.contentType != nil { t.invalidate(); return }
                    for w in NSApp.windows where w.isVisible && String(describing: type(of: w)) == "SPRoundedWindow" { w.orderOut(nil) }
                }
            }
        }
        onEnd?(outcome)
    }

    private func teardown() {
        poll?.invalidate()
        poll = nil
        for m in monitors { NSEvent.removeMonitor(m) }
        monitors = []
        for (_, f) in fields { f.stringValue = ""; f.removeFromSuperview() }
        fields = []
    }

    /// One of the overlay's fields (through its field editor) has keyboard focus.
    private var isFocused: Bool {
        guard let fr = host?.window?.firstResponder else { return false }
        if let editor = fr as? NSTextView, let d = editor.delegate as? NSTextField { return fields.contains { $0.field === d } }
        return fields.contains { $0.field === fr }
    }

    /// macOS's suggestion panel (an in-process window hosting the AutoFill service's view) is up.
    private static var systemPanelVisible: Bool {
        NSApp.windows.contains { $0.isVisible && String(describing: type(of: $0)) == "SPRoundedWindow" }
    }

    private func tick() {
        guard !ended else { return }
        guard let host, host.window != nil, fields.allSatisfy({ $0.field.superview != nil }) else { end(restoreFocus: false); return }
        let age = Date().timeIntervalSince(started)
        if Self.systemPanelVisible { panelSeen = true }
        // Something else took focus (the page, the address bar…): the offer is over. (macOS's own panels are other
        // windows, so the field stays its window's first responder while they're up.)
        if !isFocused && age > 0.3 { end(restoreFocus: false); return }
        // macOS offers nothing here (no recent code; the password button never came): give the page its focus back.
        if !panelSeen && age > (kind == .code ? 2.0 : 3.0) { end(restoreFocus: true, .nothingOffered); return }
        if age > 120 { end(restoreFocus: true); return }
        // A value macOS filled in one go: fill the page once it settles.
        let ready: Bool
        switch kind {
        case .code: ready = value("one-time-code").count >= 4
        case .password: ready = !value("current-password").isEmpty
        }
        guard ready else { settledAt = nil; return }
        if let t = settledAt, Date().timeIntervalSince(t) > 0.25 {
            var v: [String: String] = [:]
            for (k, _) in fields { let s = value(k); if !s.isEmpty { v[k] = s } }
            if let c = v["one-time-code"] { v["one-time-code"] = c.filter { !$0.isWhitespace && $0 != "-" } }
            end(restoreFocus: true, .filled)
            onFill?(v)
        } else if settledAt == nil { settledAt = Date() }
    }

    private func value(_ key: String) -> String {
        fields.first { $0.key == key }?.field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    /// Keys while the overlay has focus: arrows and Return drive macOS's suggestion while it's up; Escape closes the
    /// offer; anything else is the person typing into the page, which gets its focus back before the key is handled.
    private func key(_ e: NSEvent) -> NSEvent? {
        guard isFocused, e.window === host?.window else { return e }
        if e.keyCode == 53 { end(restoreFocus: true); return nil }
        if [125, 126, 36, 76].contains(e.keyCode) && Self.systemPanelVisible { return e }
        end(restoreFocus: true)
        return e
    }

    private func mouse(_ e: NSEvent) {
        guard let host, e.window === host.window else { return }   // the system's own AutoFill windows keep it open
        let p = host.convert(e.locationInWindow, from: nil)
        if e.type == .leftMouseDown, frame.contains(p) { return }  // a click on the field itself
        end(restoreFocus: false)
    }
}

/// The child window behind `AutoFillMenu` (a type of its own so a new Chrome popup can be told apart from it).
final class AutoFillMenuPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

/// A small menu under a page's field offering what macOS has for it (your contact card, a card picker), in the style
/// of macOS's own AutoFill suggestions. It never takes focus: typing carries on in the page; ↓/↑ and Return pick from
/// it, Escape closes it, and so does any other key, a click elsewhere or a scroll.
@MainActor
final class AutoFillMenu: NSObject {
    struct Item {
        let symbol: String
        let title: String
        let subtitle: String?
        let action: () -> Void
    }

    var onClose: (() -> Void)?
    private let panel: AutoFillMenuPanel
    private var rows: [AutoFillMenuRow] = []
    private var highlighted: Int?
    private var monitors: [Any] = []
    private weak var parent: NSWindow?

    init(header: String, symbol: String, items: [Item]) {
        panel = AutoFillMenuPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        super.init()
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = true

        let bg = NSVisualEffectView()
        bg.material = .menu
        bg.state = .active
        bg.blendingMode = .behindWindow
        bg.wantsLayer = true
        bg.layer?.cornerRadius = 10
        bg.layer?.cornerCurve = .continuous
        bg.layer?.masksToBounds = true
        bg.layer?.borderWidth = 0.5
        bg.layer?.borderColor = NSColor.separatorColor.cgColor

        let head = NSStackView()
        head.orientation = .horizontal
        head.spacing = 7
        head.edgeInsets = NSEdgeInsets(top: 0, left: 12, bottom: 0, right: 12)
        let hIcon = NSImageView(image: NSImage(systemSymbolName: symbol, accessibilityDescription: nil) ?? NSImage())
        hIcon.contentTintColor = .secondaryLabelColor
        hIcon.symbolConfiguration = .init(pointSize: 13, weight: .medium)
        let hText = NSTextField(labelWithString: header)
        hText.font = .systemFont(ofSize: 13, weight: .semibold)
        hText.textColor = .secondaryLabelColor
        head.addArrangedSubview(hIcon)
        head.addArrangedSubview(hText)
        let headBand = NSView()
        headBand.wantsLayer = true
        headBand.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.06).cgColor
        head.translatesAutoresizingMaskIntoConstraints = false
        headBand.addSubview(head)
        NSLayoutConstraint.activate([
            head.leadingAnchor.constraint(equalTo: headBand.leadingAnchor), head.trailingAnchor.constraint(lessThanOrEqualTo: headBand.trailingAnchor),
            head.centerYAnchor.constraint(equalTo: headBand.centerYAnchor), headBand.heightAnchor.constraint(equalToConstant: 30),
        ])

        rows = items.enumerated().map { i, item in
            let r = AutoFillMenuRow(item: item)
            r.onHover = { [weak self] in self?.highlight(i) }
            r.onPick = { [weak self] in self?.pick(i) }
            return r
        }
        let stack = NSStackView(views: [headBand] + rows)
        stack.orientation = .vertical
        stack.spacing = 0
        stack.alignment = .leading
        stack.edgeInsets = NSEdgeInsets(top: 0, left: 0, bottom: 5, right: 0)
        for v in [headBand] + rows as [NSView] { v.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        stack.translatesAutoresizingMaskIntoConstraints = false
        bg.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: bg.leadingAnchor), stack.trailingAnchor.constraint(equalTo: bg.trailingAnchor),
            stack.topAnchor.constraint(equalTo: bg.topAnchor), stack.bottomAnchor.constraint(equalTo: bg.bottomAnchor),
        ])
        panel.contentView = bg
    }

    /// Show it under `field` (screen coordinates), or above it when there's no room below.
    func show(below field: NSRect, in window: NSWindow) {
        parent = window
        let width = min(max(field.width, 280), 380)
        panel.contentView?.frame = NSRect(x: 0, y: 0, width: width, height: 100)
        panel.contentView?.layoutSubtreeIfNeeded()
        let height = panel.contentView?.fittingSize.height ?? 80
        let screen = window.screen?.visibleFrame ?? .infinite
        var origin = NSPoint(x: field.minX, y: field.minY - 6 - height)
        if origin.y < screen.minY { origin.y = field.maxY + 6 }
        origin.x = min(max(origin.x, screen.minX + 4), screen.maxX - width - 4)
        panel.setFrame(NSRect(origin: origin, size: NSSize(width: width, height: height)), display: true)
        window.addChildWindow(panel, ordered: .above)
        panel.orderFront(nil)

        monitors.append(NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in self?.key(e) ?? e } as Any)
        monitors.append(NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel]) { [weak self] e in
            if let self, e.window !== self.panel { self.close() }
            return e
        } as Any)
        NotificationCenter.default.addObserver(self, selector: #selector(parentResigned), name: NSWindow.didResignKeyNotification, object: window)
    }

    @objc private func parentResigned() { close() }

    func close() {
        guard panel.isVisible || !monitors.isEmpty else { return }
        for m in monitors { NSEvent.removeMonitor(m) }
        monitors = []
        NotificationCenter.default.removeObserver(self)
        parent?.removeChildWindow(panel)
        panel.orderOut(nil)
        onClose?()
    }

    private func highlight(_ i: Int?) {
        highlighted = i
        for (j, r) in rows.enumerated() { r.highlighted = j == i }
    }

    private func pick(_ i: Int) {
        let action = rows[i].item.action
        close()
        action()
    }

    private func key(_ e: NSEvent) -> NSEvent? {
        guard e.window === parent else { return e }
        switch e.keyCode {
        case 125: highlight(min((highlighted ?? -1) + 1, rows.count - 1)); return nil
        case 126: highlight(max((highlighted ?? rows.count) - 1, 0)); return nil
        case 36, 76:
            if let h = highlighted { pick(h); return nil }
            close(); return e
        case 53: close(); return nil
        default: close(); return e
        }
    }
}

/// One suggestion: an icon, a title and a detail line; highlighted under the pointer or by the arrow keys.
private final class AutoFillMenuRow: NSView {
    let item: AutoFillMenu.Item
    var onHover: (() -> Void)?
    var onPick: (() -> Void)?
    var highlighted = false { didSet { needsDisplay = true; updateColors() } }
    private let title = NSTextField(labelWithString: "")
    private let detail = NSTextField(labelWithString: "")
    private let icon = NSImageView()

    init(item: AutoFillMenu.Item) {
        self.item = item
        super.init(frame: .zero)
        icon.image = NSImage(systemSymbolName: item.symbol, accessibilityDescription: nil)
        icon.symbolConfiguration = .init(pointSize: 20, weight: .regular)
        title.stringValue = item.title
        title.font = .systemFont(ofSize: 13, weight: .medium)
        title.lineBreakMode = .byTruncatingTail
        detail.stringValue = item.subtitle ?? ""
        detail.font = .systemFont(ofSize: 11.5)
        detail.lineBreakMode = .byTruncatingTail
        detail.isHidden = item.subtitle == nil
        let text = NSStackView(views: [title, detail])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 1
        let row = NSStackView(views: [icon, text])
        row.orientation = .horizontal
        row.spacing = 10
        row.edgeInsets = NSEdgeInsets(top: 7, left: 12, bottom: 7, right: 12)
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 5), row.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -5),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 4), row.bottomAnchor.constraint(equalTo: bottomAnchor),
            icon.widthAnchor.constraint(equalToConstant: 24),
        ])
        setAccessibilityElement(true)
        setAccessibilityRole(.menuItem)
        setAccessibilityLabel([item.title, item.subtitle].compactMap { $0 }.joined(separator: ", "))
        updateColors()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func updateColors() {
        title.textColor = highlighted ? .white : .labelColor
        detail.textColor = highlighted ? NSColor.white.withAlphaComponent(0.85) : .secondaryLabelColor
        icon.contentTintColor = highlighted ? .white : .secondaryLabelColor
    }

    override func draw(_ dirtyRect: NSRect) {
        guard highlighted else { return }
        NSColor.controlAccentColor.setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 5, dy: 0).divided(atDistance: 4, from: .maxYEdge).remainder,
                     xRadius: 6, yRadius: 6).fill()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { onHover?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {
        if bounds.contains(convert(event.locationInWindow, from: nil)) { onPick?() }
    }
}
