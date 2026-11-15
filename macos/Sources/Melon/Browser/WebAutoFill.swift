import AppKit
import Contacts

/// AutoFill from macOS into web pages, as Safari offers it: a text field's context menu has AutoFill ▸ Contact,
/// Passwords…, Verification Code… and Credit Card…, and a page's one-time-code field offers your latest code as it
/// takes focus.
///
/// macOS has no API that hands a browser your passwords, codes or cards for any site; its AutoFill serves NATIVE
/// fields that say what they hold (`NSTextContentType`). So Melon shows a small popover of such fields over the page's
/// field: macOS AutoFills them (passwords and codes with its own picker, Touch ID where it asks for it), and Melon
/// copies the values into the page's form. Contact details come from your card in Contacts (the Me card), with the
/// usual permission prompt. Nothing is stored or logged by Melon.
@MainActor
final class WebAutoFill: NSObject {
    static let shared = WebAutoFill()

    enum Kind: String { case contact, password, code, card }

    private var popover: NSPopover?
    private var target: WebTabHosting?
    private var lastAutoOffer: (href: String, at: Date)?

    // MARK: Entry points

    /// AutoFill ▸ … from a text field's context menu. `point` is the click, in the web view's own (top-left) points.
    func run(_ kind: Kind, in host: WebTabHosting, at point: NSPoint) {
        switch kind {
        case .contact: fillContact(in: host)
        case .password, .code, .card: showPicker(kind, in: host, at: point)
        }
    }

    /// A text field on the page in front took focus (the engine reports it): if it's an empty one-time-code field,
    /// offer the macOS code picker on it, at most once a minute per page.
    func fieldFocused(in host: WebTabHosting) {
        guard popover == nil else { return }
        host.evaluateJS(Self.codeFieldScript) { [weak self] result in
            Task { @MainActor in
                guard let self, self.popover == nil, let result,
                      let d = try? JSONSerialization.jsonObject(with: Data(result.utf8)) as? [String: Any],
                      let x = d["x"] as? Double, let y = d["y"] as? Double, let href = d["href"] as? String else { return }
                if let last = self.lastAutoOffer, last.href == href, Date().timeIntervalSince(last.at) < 60 { return }
                self.lastAutoOffer = (href, Date())
                let zoom = (host as? EngineWebTab)?.zoom ?? 1
                self.showPicker(.code, in: host, at: NSPoint(x: x * zoom, y: y * zoom), automatic: true)
            }
        }
    }

    // MARK: Contact (Contacts' Me card)

    private func fillContact(in host: WebTabHosting) {
        let store = CNContactStore()
        let go = { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                guard let me = Self.meCard(store) else {
                    self.notice("No contact card to fill with",
                                "Choose your card in Contacts (Card ▸ Make This My Card), then try again.")
                    return
                }
                self.fill(host, kind: .contact, values: Self.contactValues(me))
            }
        }
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized: go()
        case .notDetermined:
            store.requestAccess(for: .contacts) { ok, _ in
                if ok { go() } else { Task { @MainActor in self.contactsDenied() } }
            }
        default: contactsDenied()
        }
    }

    private func contactsDenied() {
        notice("Melon can't read your contact card",
               "Allow Melon in System Settings ▸ Privacy & Security ▸ Contacts to fill forms with your details.")
    }

    private static func meCard(_ store: CNContactStore) -> CNContact? {
        let keys: [CNKeyDescriptor] = [
            CNContactGivenNameKey, CNContactMiddleNameKey, CNContactFamilyNameKey, CNContactOrganizationNameKey,
            CNContactEmailAddressesKey, CNContactPhoneNumbersKey, CNContactPostalAddressesKey,
        ] as [CNKeyDescriptor]
        return try? store.unifiedMeContactWithKeys(toFetch: keys)
    }

    private static func contactValues(_ c: CNContact) -> [String: String] {
        var v: [String: String] = [:]
        let full = [c.givenName, c.middleName, c.familyName].filter { !$0.isEmpty }.joined(separator: " ")
        if !full.isEmpty { v["name"] = full }
        if !c.givenName.isEmpty { v["given-name"] = c.givenName }
        if !c.middleName.isEmpty { v["additional-name"] = c.middleName }
        if !c.familyName.isEmpty { v["family-name"] = c.familyName }
        if !c.organizationName.isEmpty { v["organization"] = c.organizationName }
        if let e = c.emailAddresses.first?.value as String? { v["email"] = e }
        if let p = c.phoneNumbers.first?.value.stringValue { v["tel"] = p }
        if let a = c.postalAddresses.first?.value {
            let lines = a.street.components(separatedBy: .newlines).filter { !$0.isEmpty }
            if !a.street.isEmpty { v["street-address"] = lines.joined(separator: ", ") }
            if let l1 = lines.first { v["address-line1"] = l1 }
            if lines.count > 1 { v["address-line2"] = lines.dropFirst().joined(separator: ", ") }
            if !a.city.isEmpty { v["address-level2"] = a.city }
            if !a.state.isEmpty { v["address-level1"] = a.state }
            if !a.postalCode.isEmpty { v["postal-code"] = a.postalCode }
            if !a.country.isEmpty { v["country-name"] = a.country }
            if !a.isoCountryCode.isEmpty { v["country"] = a.isoCountryCode.uppercased() }
        }
        return v
    }

    // MARK: Native AutoFill picker (passwords, codes, cards)

    private func showPicker(_ kind: Kind, in host: WebTabHosting, at point: NSPoint, automatic: Bool = false) {
        close()
        let view = host.view
        guard view.window != nil else { return }
        let picker = AutoFillPicker(kind: kind, automatic: automatic) { [weak self] values in
            guard let self else { return }
            self.close()
            if let values { self.fill(host, kind: kind, values: values) }
        }
        let pop = NSPopover()
        pop.contentViewController = picker
        // Application-defined: the system's own AutoFill panels open beside it and must not close it.
        pop.behavior = .applicationDefined
        pop.animates = true
        let y = view.isFlipped ? point.y : view.bounds.height - point.y
        let anchor = NSRect(x: max(0, min(point.x, view.bounds.width)) - 1, y: y - 1, width: 2, height: 2)
        target = host
        popover = pop
        pop.show(relativeTo: anchor, of: view, preferredEdge: view.isFlipped ? .maxY : .minY)
        picker.begin()
    }

    private func close() {
        popover?.close()
        popover = nil
        target = nil
    }

    // MARK: Filling the page

    private func fill(_ host: WebTabHosting, kind: Kind, values: [String: String]) {
        guard !values.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: values),
              let json = String(data: data, encoding: .utf8) else { return }
        host.evaluateJSWithGesture("(\(Self.fillScript))(\(Self.jsString(kind.rawValue)), \(json))") { _ in }
    }

    private static func jsString(_ s: String) -> String {
        let d = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
        return String(String(data: d, encoding: .utf8)!.dropFirst().dropLast())
    }

    private func notice(_ title: String, _ body: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = body
        a.runModal()
    }

    /// Where the focused field is, if it's an empty one-time-code field (else null). Read by Melon, not the page.
    static let codeFieldScript = """
    (() => {
      const el = document.activeElement;
      if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly || el.value) return null;
      const words = [el.name, el.id, el.placeholder, el.getAttribute('aria-label'),
        (el.labels && el.labels[0] && el.labels[0].textContent) || ''].join(' ').toLowerCase();
      let code = (el.autocomplete || '').toLowerCase().includes('one-time-code');
      if (!code && ['text', 'tel', 'number', 'password', ''].includes(el.type)) {
        // A row of one-character boxes (4 to 8 of them) is a code split over boxes.
        const boxes = el.maxLength === 1 && (el.form || document).querySelectorAll('input[maxlength="1"]').length;
        code = (boxes >= 4 && boxes <= 8) ||
          (!/(promo|coupon|zip|postal|country|area|discount|gift|referral|invite)/.test(words) &&
           /(\\botp\\b|one.?time|verification|verify|2fa|mfa|totp|two.?factor|security.?code|auth\\w*.?code|passcode|sms.?code|\\bcode\\b)/.test(words));
      }
      if (!code) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + Math.min(r.width / 2, 40), y: r.bottom, href: location.href };
    })()
    """

    /// Fills the focused field's form (or the page) with `vals`, keyed by autocomplete token. Fields say what they hold
    /// through `autocomplete`; otherwise their type, name, id, placeholder and label are read. Values are set through
    /// the native setter with input/change events, so frameworks (React, Vue) see them.
    static let fillScript = """
    (kind, vals) => {
      const focus = document.activeElement;
      const scope = (focus && focus.form) || document;
      const visible = (el) => el === focus || !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      const inputs = [...scope.querySelectorAll('input, select, textarea')].filter((el) =>
        !el.disabled && !el.readOnly && !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image', 'reset'].includes(el.type) && visible(el));
      const words = (el) => [el.name, el.id, el.placeholder, el.getAttribute('aria-label'),
        (el.labels && el.labels[0] && el.labels[0].textContent) || ''].join(' ').toLowerCase();
      const TOKENS = ['name','given-name','additional-name','family-name','organization','email','tel','street-address',
        'address-line1','address-line2','address-level2','address-level1','postal-code','country','country-name',
        'username','current-password','new-password','one-time-code','cc-number','cc-name','cc-exp','cc-exp-month',
        'cc-exp-year','cc-csc'];
      const guess = (el) => {
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/).reverse().find((t) => TOKENS.includes(t));
        if (ac) return ac;
        const w = words(el);
        if (el.type === 'password') return /new|confirm|repeat/.test(w) ? 'new-password' : 'current-password';
        const rules = [
          ['one-time-code', /(\\botp\\b|one.?time|verification|2fa|mfa|totp|security.?code|passcode|\\bcode\\b)/],
          ['cc-number', /(card.?num|cc.?num|cardnumber|credit.?card|\\bpan\\b)/],
          ['cc-csc', /(cvc|cvv|csc|security.?code|card.?code)/],
          ['cc-exp-month', /(exp\\w*.?(month|mm)\\b|cc.?month)/],
          ['cc-exp-year', /(exp\\w*.?(year|yy)\\b|cc.?year)/],
          ['cc-exp', /(expir|exp.?date|mm.?\\/?.?yy|valid.?thru)/],
          ['cc-name', /(name.?on.?card|card.?holder|cardholder|cc.?name)/],
          ['email', /e.?mail/],
          ['username', /(user.?name|login|account|\\buser\\b)/],
          ['tel', /(phone|mobile|tel\\b|cell)/],
          ['given-name', /(first.?name|given|fname|prenom|prénom)/],
          ['family-name', /(last.?name|surname|family|lname|nom\\b)/],
          ['organization', /(company|organi[sz]ation|business)/],
          ['address-line2', /(address.?(line)?.?2|apt|suite|unit\\b)/],
          ['address-line1', /(address|street|addr)/],
          ['address-level2', /(city|town|locality)/],
          ['address-level1', /(state|province|region|county)/],
          ['postal-code', /(zip|postal|postcode)/],
          ['country', /country/],
          ['name', /(full.?name|\\bname\\b)/],
        ];
        if (el.type === 'email') return 'email';
        if (el.type === 'tel') return 'tel';
        for (const [k, re] of rules) if (re.test(w)) return k;
        return null;
      };
      const setValue = (el, v) => {
        if (el.tagName === 'SELECT') {
          const lv = String(v).toLowerCase();
          const opt = [...el.options].find((o) => o.value.toLowerCase() === lv || o.text.trim().toLowerCase() === lv)
            || [...el.options].find((o) => lv.length > 1 && (o.value.toLowerCase().endsWith(lv) || o.text.trim().toLowerCase().startsWith(lv)));
          if (!opt) return false;
          el.value = opt.value;
        } else {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          el.focus();
          setter.call(el, v);
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      };
      let filled = 0;
      // A code split over one-digit boxes: one digit per box, from the focused one on.
      if (kind === 'code' && vals['one-time-code'] && focus && focus.maxLength === 1) {
        const boxes = inputs.filter((el) => el.maxLength === 1);
        const digits = [...vals['one-time-code']];
        for (let i = Math.max(0, boxes.indexOf(focus)), j = 0; i < boxes.length && j < digits.length; i++, j++) filled += setValue(boxes[i], digits[j]);
        return { filled };
      }
      const want = (k) => {
        if (vals[k] !== undefined) return vals[k];
        if (k === 'username' && vals['email']) return vals['email'];
        if (k === 'email' && kind === 'password' && vals['username'] && vals['username'].includes('@')) return vals['username'];
        if (k === 'new-password' && kind === 'password') return undefined;
        if (k === 'cc-exp-year' && vals['cc-exp-year']) return vals['cc-exp-year'];
        return undefined;
      };
      const done = new Set();
      for (const el of inputs) {
        const k = guess(el);
        if (!k) continue;
        // Passwords fill sign-in fields only; a code only the code field.
        if (kind === 'password' && !['username', 'email', 'current-password'].includes(k)) continue;
        if (kind === 'code' && k !== 'one-time-code') continue;
        if (kind === 'card' && !k.startsWith('cc-')) continue;
        if (kind === 'contact' && (k.startsWith('cc-') || ['username', 'current-password', 'new-password', 'one-time-code'].includes(k))) continue;
        let v = want(k);
        if (k === 'cc-exp-year' && v && el.tagName !== 'SELECT' && el.maxLength === 2) v = v.slice(-2);
        if (v === undefined || v === '') continue;
        if (setValue(el, v)) { filled++; done.add(el); }
      }
      // The field you right-clicked gets the obvious value even when nothing names it.
      if (focus && !done.has(focus) && inputs.includes(focus)) {
        const fallback = { code: vals['one-time-code'], card: vals['cc-number'], contact: vals['name'],
          password: focus.type === 'password' ? vals['current-password'] : (vals['username'] || vals['email']) }[kind];
        if (fallback && setValue(focus, fallback)) filled++;
      }
      return { filled };
    }
    """
}

/// The popover's content: native fields typed for what macOS should AutoFill, filled by macOS's own picker.
@MainActor
private final class AutoFillPicker: NSViewController, NSTextFieldDelegate {
    let kind: WebAutoFill.Kind
    let automatic: Bool
    let done: ([String: String]?) -> Void
    private var fields: [(key: String, field: NSTextField)] = []
    private var poll: Timer?
    private var settledAt: Date?
    private var keyMonitor: Any?
    private var clickMonitor: Any?

    init(kind: WebAutoFill.Kind, automatic: Bool, done: @escaping ([String: String]?) -> Void) {
        self.kind = kind
        self.automatic = automatic
        self.done = done
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        let title: String
        let hint: String
        switch kind {
        case .password:
            title = "Fill a Password"
            hint = "Pick a saved password from macOS."
            fields = [("username", field("Email or username", .username)), ("current-password", field("Password", .password, secure: true))]
        case .code:
            title = automatic ? "Fill the Verification Code?" : "Fill a Verification Code"
            hint = "Codes from Messages, Mail and Passwords appear as you click the field."
            fields = [("one-time-code", field("Verification code", .oneTimeCode))]
        case .card:
            title = "Fill a Credit Card"
            hint = "Pick a saved card from macOS, or type it."
            fields = [("cc-number", field("Card number", Self.card(\.number))), ("cc-name", field("Name on card", Self.card(\.name))),
                      ("cc-exp", field("Expiry (MM/YY)", Self.card(\.expiration))), ("cc-csc", field("Security code", Self.card(\.code)))]
        case .contact:
            title = ""; hint = ""
        }
        let head = NSTextField(labelWithString: title)
        head.font = .systemFont(ofSize: 13, weight: .semibold)
        let sub = NSTextField(wrappingLabelWithString: hint)
        sub.font = .systemFont(ofSize: 11)
        sub.textColor = .secondaryLabelColor
        let cancel = NSButton(title: "Cancel", target: self, action: #selector(cancelPressed))
        cancel.keyEquivalent = "\u{1b}"
        let fill = NSButton(title: "Fill", target: self, action: #selector(fillPressed))
        fill.keyEquivalent = "\r"
        fill.bezelColor = .controlAccentColor
        let buttons = NSStackView(views: [NSView(), cancel, fill])
        buttons.orientation = .horizontal
        let stack = NSStackView(views: [head, sub] + fields.map(\.field) + [buttons])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 14, left: 14, bottom: 12, right: 14)
        // A fixed 288-point panel; everything inside spans it less the 14-point insets.
        stack.widthAnchor.constraint(equalToConstant: 288).isActive = true
        for v in fields.map(\.field) as [NSView] + [buttons, sub, head] {
            v.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -28).isActive = true
        }
        sub.preferredMaxLayoutWidth = 260
        // A solid panel behind the fields, so they read the same over any page (and in window captures, which drop
        // the popover's own material).
        let panel = NSVisualEffectView()
        panel.material = .popover
        panel.blendingMode = .behindWindow
        panel.state = .active
        stack.translatesAutoresizingMaskIntoConstraints = false
        panel.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: panel.leadingAnchor), stack.trailingAnchor.constraint(equalTo: panel.trailingAnchor),
            stack.topAnchor.constraint(equalTo: panel.topAnchor), stack.bottomAnchor.constraint(equalTo: panel.bottomAnchor),
        ])
        view = panel
    }

    /// Card content types exist from macOS 14; before that the fields are plain (typed by hand).
    private struct CardTypes { var number, name, expiration, code: NSTextContentType? }
    private static func card(_ key: KeyPath<CardTypes, NSTextContentType?>) -> NSTextContentType? {
        guard #available(macOS 14.0, *) else { return nil }
        return CardTypes(number: .creditCardNumber, name: .creditCardName, expiration: .creditCardExpiration,
                         code: .creditCardSecurityCode)[keyPath: key]
    }

    private func field(_ placeholder: String, _ type: NSTextContentType?, secure: Bool = false) -> NSTextField {
        let f = secure ? NSSecureTextField() : NSTextField()
        f.placeholderString = placeholder
        f.contentType = type
        f.delegate = self
        f.controlSize = .large
        return f
    }

    /// Focus the field macOS shows its picker for (the password field for passwords), and watch for AutoFill.
    func begin() {
        let first = kind == .password ? fields.last?.field : fields.first?.field
        DispatchQueue.main.async { [weak self] in
            guard let self, let f = first else { return }
            self.view.window?.makeFirstResponder(f)
        }
        // AutoFill sets fields without editing notifications, so look for its result.
        poll = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.check() }
        }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] e in
            if e.keyCode == 53, self?.view.window?.isKeyWindow == true { self?.finish(nil); return nil }
            return e
        }
        // A click back in a browser window (anywhere but this popover or the system's AutoFill panels) dismisses it.
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] e in
            if let w = e.window, w !== self?.view.window, w.windowController is MainWindowController { self?.finish(nil) }
            return e
        }
    }

    private var typing = false
    func controlTextDidChange(_ obj: Notification) { typing = true }

    /// A value macOS filled in one go (not typed): fill the page once it settles.
    private func check() {
        guard !typing else { return }
        let ready: Bool
        switch kind {
        case .code: ready = value("one-time-code").count >= 4
        case .password: ready = !value("current-password").isEmpty
        case .card: ready = value("cc-number").filter(\.isNumber).count >= 12 && !value("cc-exp").isEmpty
        case .contact: ready = false
        }
        guard ready else { settledAt = nil; return }
        if let t = settledAt, Date().timeIntervalSince(t) > 0.35 { fillPressed() } else if settledAt == nil { settledAt = Date() }
    }

    private func value(_ key: String) -> String {
        fields.first { $0.key == key }?.field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    @objc private func cancelPressed() { finish(nil) }

    @objc private func fillPressed() {
        var v: [String: String] = [:]
        for (k, _) in fields { let s = value(k); if !s.isEmpty { v[k] = s } }
        if kind == .code, let c = v["one-time-code"] { v["one-time-code"] = c.filter { !$0.isWhitespace && $0 != "-" } }
        if kind == .card {
            if let n = v["cc-number"] { v["cc-number"] = n.filter(\.isNumber) }
            if let e = v["cc-exp"] {
                // "MM/YY", "MM / YYYY", "MMYY": also offered as month and year for split fields.
                let digits = e.filter(\.isNumber)
                if digits.count >= 4 {
                    let mm = String(digits.prefix(2))
                    var yy = String(digits.dropFirst(2))
                    if yy.count == 2 { yy = "20" + yy }
                    v["cc-exp-month"] = mm
                    v["cc-exp-year"] = yy
                    v["cc-exp"] = "\(mm)/\(yy.suffix(2))"
                }
            }
        }
        finish(v.isEmpty ? nil : v)
    }

    private func finish(_ values: [String: String]?) {
        poll?.invalidate()
        poll = nil
        if let m = keyMonitor { NSEvent.removeMonitor(m) }
        if let m = clickMonitor { NSEvent.removeMonitor(m) }
        keyMonitor = nil
        clickMonitor = nil
        // Clear what macOS filled before the popover goes.
        for (_, f) in fields { f.stringValue = "" }
        done(values)
    }
}
