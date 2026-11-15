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
