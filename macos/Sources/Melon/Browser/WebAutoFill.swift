import AppKit
import Contacts

/// AutoFill from macOS into web pages, as in Arc: a text field's context menu (AutoFill ▸ Contact…, Passwords…,
/// Credit Card…) opens macOS's own pickers on the page's field, and a code or sign-in field taking focus gets the macOS
/// suggestion under it (your latest verification code from Messages or Mail, or Passwords…).
///
/// The context-menu pickers are AppKit's own AutoFill commands, which accept Chromium's text input. The on-focus
/// suggestion needs a NATIVE field that says what it holds (`NSTextContentType`), so Melon lays an invisible one exactly
/// over the page's field; what macOS fills is copied into the page and typing goes straight back to it. If a command
/// isn't available, Melon falls back to its own pickers (your Contacts card, a card form). Nothing is stored or logged.
@MainActor
final class WebAutoFill: NSObject {
    static let shared = WebAutoFill()

    enum Kind: String { case contact, password, code, card }

    private var popover: NSPopover?
    private var target: WebTabHosting?
    private var overlay: NativeFieldOverlay?
    /// Fields already offered on this page (by `key`), so dismissing an offer doesn't bring it back on the next focus.
    private var offered: [String: Date] = [:]
    private var offeredPage = ""
    /// Focus changes Melon causes itself (handing focus back to the page) are not new offers.
    private var quietUntil = Date.distantPast

    /// What the page's focused field is, and where (the page's CSS pixels, from the web view's top-left).
    struct Field {
        let kind: Kind?
        let rect: NSRect
        let href: String
        let key: String
        /// The document the field is in: what's filled must go back into it (`documentScript`).
        let doc: String
    }

    // MARK: Entry points

    /// AutoFill ▸ … from a text field's context menu. `point` is the click, in the web view's own (top-left) points.
    func run(_ kind: Kind, in host: WebTabHosting, at point: NSPoint) {
        dismissOffers()
        // Contact, Passwords and Credit Card open macOS's own pickers on the page's field, as in Arc and Safari.
        if kind != .code, systemAutoFill(kind, in: host, fallback: { [weak self] in self?.runFallback(kind, in: host, at: point) }) { return }
        runFallback(kind, in: host, at: point)
    }

    private func runFallback(_ kind: Kind, in host: WebTabHosting, at point: NSPoint) {
        switch kind {
        case .contact: currentDocument(in: host) { [weak self] doc in self?.fillContact(in: host, doc: doc) }
        case .card: currentDocument(in: host) { [weak self] doc in self?.showPicker(.card, in: host, at: point, doc: doc) }
        case .password, .code:
            // The macOS suggestion right under the field; the popover of typed fields when macOS shows none.
            focusedField(in: host, force: true) { [weak self] field in
                guard let self else { return }
                guard let field, self.startOverlay(kind, field: field, in: host, onNothing: { [weak self] in
                    self?.showPicker(kind, in: host, at: point, doc: field.doc)
                }) else { self.currentDocument(in: host) { self.showPicker(kind, in: host, at: point, doc: $0) }; return }
            }
        }
    }

    /// The system AutoFill commands (AutoFill ▸ Contact…, Passwords…, Credit Card…) that AppKit adds to a text field's
    /// context menu. Sent with the page's view as first responder, macOS opens its picker under the page's field and
    /// types what you pick into it (AppKit recognises Chromium's text input). Returns false when this macOS has none;
    /// `fallback` runs if no picker shows up.
    private func systemAutoFill(_ kind: Kind, in host: WebTabHosting, fallback: @escaping () -> Void) -> Bool {
        guard let window = host.view.window else { return false }
        let wanted = kind == .contact ? "_handleInsertFromContactsCommand:"
            : kind == .password ? "_handleInsertFromPasswordsCommand:" : "_handleInsertFromCreditCardsCommand:"
        let append = NSSelectorFromString("_appendSystemAutoFillMenuItemsToMenu:")
        guard NSApp.responds(to: append) else { return false }
        let menu = NSMenu()
        NSApp.perform(append, with: menu)
        let all = menu.items + menu.items.flatMap { $0.submenu?.items ?? [] }
        guard let item = all.first(where: { $0.action.map(NSStringFromSelector) == wanted }), let action = item.action else { return false }
        // The page's own view (the one holding the focused field) must be first responder.
        if let page = Self.pageView(in: host.view), window.firstResponder !== page { window.makeFirstResponder(page) }
        // macOS's pickers (and its Touch ID prompt) are windows of other processes, so look at the whole screen.
        let before = Self.screenWindows()
        guard NSApp.sendAction(action, to: nil, from: item) else { return false }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            if Self.screenWindows().isSubset(of: before) { fallback() }
        }
        return true
    }

    /// The window numbers on screen, every app's (sizes over 40 points only: not cursors or carets).
    private static func screenWindows() -> Set<Int> {
        let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return Set(list.compactMap { w in
            guard let b = w[kCGWindowBounds as String] as? [String: Any], let rect = CGRect(dictionaryRepresentation: b as CFDictionary),
                  rect.width > 40, rect.height > 40 else { return nil }
            return w[kCGWindowNumber as String] as? Int
        })
    }

    /// The Chromium view that takes the page's keyboard input.
    private static func pageView(in view: NSView) -> NSView? {
        if String(describing: type(of: view)).contains("RenderWidgetHostView") { return view }
        for sub in view.subviews { if let v = pageView(in: sub) { return v } }
        return nil
    }

    /// A text field on the page in front took focus (the engine reports it). A code or sign-in field gets the macOS
    /// suggestion under it (your latest code, or Passwords…); contacts and cards are only offered from the context
    /// menu, as in Arc. A field whose offer was just dismissed isn't offered again for 30 seconds.
    func fieldFocused(in host: WebTabHosting) {
        guard popover == nil, overlay == nil, Date() >= quietUntil else { return }
        let children = Set((host.view.window?.childWindows ?? []).map(ObjectIdentifier.init))
        focusedField(in: host, force: false) { [weak self] field in
            guard let self, let field, let kind = field.kind, kind == .password || kind == .code, self.popover == nil, self.overlay == nil else { return }
            // iCloud Passwords offers sign-ins and verification codes in the page itself; the macOS suggestion would take the
            // focus away from the field and close its popover. (AutoFill ▸ Passwords… in the context menu still works.)
            if ICloudPasswordsGuard.shared.offersPasswords { return }
            let page = field.href.components(separatedBy: "#")[0]
            if page != self.offeredPage { self.offeredPage = page; self.offered = [:] }
            if let at = self.offered[field.key], Date().timeIntervalSince(at) < 30 { return }
            // Chrome's own suggestions (passwords, addresses and cards saved in Melon) open as a child window of the
            // browser window; when they're up, Melon doesn't cover them with the macOS offer.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                guard let self, self.popover == nil, self.overlay == nil, let window = host.view.window else { return }
                let chrome = window.childWindows?.contains { !children.contains(ObjectIdentifier($0)) && $0.isVisible } ?? false
                if chrome { return }
                self.offered[field.key] = Date()
                _ = self.startOverlay(kind, field: field, in: host, onNothing: nil)
            }
        }
    }

    /// Close any offer (switching tabs, the window going away, a context-menu AutoFill).
    func dismissOffers() {
        overlay?.end(restoreFocus: false)
        overlay = nil
    }

    private func focusedField(in host: WebTabHosting, force: Bool, _ done: @escaping (Field?) -> Void) {
        host.evaluateJS("(\(Self.fieldScript))(\(force))") { result in
            Task { @MainActor in
                guard let result, let d = try? JSONSerialization.jsonObject(with: Data(result.utf8)) as? [String: Any],
                      let x = d["x"] as? Double, let y = d["y"] as? Double, let w = d["w"] as? Double, let h = d["h"] as? Double,
                      let href = d["href"] as? String, let key = d["key"] as? String, let doc = d["doc"] as? String
                else { done(nil); return }
                done(Field(kind: (d["kind"] as? String).flatMap(Kind.init(rawValue:)), rect: NSRect(x: x, y: y, width: w, height: h),
                           href: href, key: key, doc: doc))
            }
        }
    }

    private func currentDocument(in host: WebTabHosting, _ done: @escaping (String) -> Void) {
        host.evaluateJS("({ doc: \(Self.documentScript) })") { result in
            Task { @MainActor in
                guard let result, let d = try? JSONSerialization.jsonObject(with: Data(result.utf8)) as? [String: Any],
                      let doc = d["doc"] as? String else { return }
                done(doc)
            }
        }
    }

    /// The field's rectangle in `host.view`'s own coordinates.
    private func viewRect(_ field: Field, in host: WebTabHosting) -> NSRect {
        let view = host.view
        let z = (host as? EngineWebTab)?.zoom ?? 1
        let r = NSRect(x: field.rect.minX * z, y: field.rect.minY * z, width: max(field.rect.width * z, 24), height: max(field.rect.height * z, 18))
        return view.isFlipped ? r : NSRect(x: r.minX, y: view.bounds.height - r.maxY, width: r.width, height: r.height)
    }

    // MARK: Passwords and codes: the macOS suggestion under the page's field

    @discardableResult
    private func startOverlay(_ kind: Kind, field: Field, in host: WebTabHosting, onNothing: (() -> Void)?) -> Bool {
        guard host.view.window != nil else { return false }
        dismissOffers()
        let o = NativeFieldOverlay(kind: kind == .code ? .code : .password, over: viewRect(field, in: host), in: host.view)
        o.onFill = { [weak self] values in self?.fill(host, kind: kind, values: values, doc: field.doc) }
        o.onEnd = { [weak self, weak o] outcome in
            guard let self, let o, self.overlay === o else { return }
            self.overlay = nil
            self.quietUntil = Date().addingTimeInterval(0.6)
            if outcome == .nothingOffered { onNothing?() }
        }
        overlay = o
        quietUntil = Date().addingTimeInterval(0.6)
        return o.start()
    }

    // MARK: Contact (Contacts' Me card)

    private func fillContact(in host: WebTabHosting, doc: String) {
        let store = CNContactStore()
        let go = { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                guard let me = Self.meCard(store) else {
                    self.notice(L10n.t("No contact card to fill with"),
                                L10n.t("Choose your card in Contacts (Card ▸ Make This My Card), then try again."))
                    return
                }
                self.fill(host, kind: .contact, values: Self.contactValues(me), doc: doc)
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
        notice(L10n.t("Melon can't read your contact card"),
               L10n.t("Allow Melon in System Settings ▸ Privacy & Security ▸ Contacts to fill forms with your details."))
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

    // MARK: The popover of typed fields (cards, and passwords or codes when macOS offers nothing under the field)

    private func showPicker(_ kind: Kind, in host: WebTabHosting, at point: NSPoint, automatic: Bool = false, doc: String) {
        close()
        let view = host.view
        guard view.window != nil else { return }
        let picker = AutoFillPicker(kind: kind, automatic: automatic) { [weak self] values in
            guard let self else { return }
            self.close()
            if let values { self.fill(host, kind: kind, values: values, doc: doc) }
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

    /// Which document a field is in: its load and its origin. The page may move on while a picker is open, and the
    /// details must not go to whatever came after.
    static let documentScript = "String(performance.timeOrigin) + ' ' + location.origin"

    private func fill(_ host: WebTabHosting, kind: Kind, values: [String: String], doc: String) {
        guard !values.isEmpty,
              let data = SafeJSON.data(values),
              let json = String(data: data, encoding: .utf8) else { return }
        host.evaluateJSWithGesture("if (\(Self.documentScript) === \(Self.jsString(doc))) (\(Self.fillScript))(\(Self.jsString(kind.rawValue)), \(json))") { _ in }
    }

    private static func jsString(_ s: String) -> String {
        let d = SafeJSON.data([s]) ?? Data("[\"\"]".utf8)
        return String(String(data: d, encoding: .utf8)!.dropFirst().dropLast())
    }

    private func notice(_ title: String, _ body: String) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = body
        a.runModal()
    }

    /// The focused field: what it's for (`kind`: code, password, card, contact, or null), where it is, and a key naming
    /// it on its page. Empty, enabled text fields only, unless `force` (a context-menu AutoFill: any field). Read by
    /// Melon, not the page.
    static let fieldScript = """
    (force) => {
      const el = document.activeElement;
      if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly) return null;
      const type = (el.type || 'text').toLowerCase();
      if (!['text', 'tel', 'number', 'password', 'email', ''].includes(type)) return null;
      if (el.value && !force) return null;
      const visible = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
      const label = (e) => [e.name, e.id, e.placeholder, e.getAttribute('aria-label'),
        (e.labels && e.labels[0] && e.labels[0].textContent) || ''].join(' ').toLowerCase();
      const words = label(el);
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const scope = el.form || document;
      const fields = [...scope.querySelectorAll('input')].filter((e) => !e.disabled && visible(e) &&
        ['text', 'tel', 'number', 'password', 'email', ''].includes((e.type || 'text').toLowerCase()));
      const passwords = fields.filter((e) => e.type === 'password');
      let kind = null;
      // A one-time code: said by autocomplete, a row of one-character boxes (4 to 8), or its name or label.
      const boxes = el.maxLength === 1 ? fields.filter((e) => e.maxLength === 1).length : 0;
      if (ac.includes('one-time-code') || (boxes >= 4 && boxes <= 8) ||
          (['text', 'tel', 'number', 'password', ''].includes(type) &&
           !/(promo|coupon|zip|postal|country|area|discount|gift|referral|invite)/.test(words) &&
           /(\\botp\\b|one.?time|verification|verify|2fa|mfa|totp|two.?factor|security.?code|auth\\w*.?code|passcode|sms.?code|\\bcode\\b)/.test(words)))
        kind = 'code';
      else if (type === 'password')
        kind = (ac.includes('new-password') || /(new|confirm|repeat|retype|again)/.test(words)) ? null : 'password';
      else if (/\\b(username|webauthn)\\b/.test(ac) ||
               (passwords.length && (type === 'email' || /\\bemail\\b/.test(ac) || /(user|login|e.?mail|account|identifier|phone)/.test(words))))
        kind = 'password';
      else if (/\\bcc-/.test(ac) || /(card.?num|cc.?num|cardnumber|credit.?card|\\bcvc\\b|\\bcvv\\b|card.?code|name.?on.?card|card.?holder|expir)/.test(words))
        kind = 'card';
      else {
        const contactAc = /\\b(name|given-name|family-name|additional-name|email|tel|tel-national|street-address|address-line1|address-line2|address-level1|address-level2|postal-code|country|country-name|organization)\\b/;
        const contactWords = /(first.?name|last.?name|full.?name|\\bname\\b|surname|e.?mail|phone|mobile|\\btel\\b|address|street|city|town|zip|postal|postcode|company|organi[sz]ation)/;
        const search = type === 'search' || el.getAttribute('role') === 'combobox' || /(search|query|\\bq\\b|filter)/.test(words);
        const contactish = (e) => contactAc.test((e.getAttribute('autocomplete') || '').toLowerCase()) || e.type === 'email' || e.type === 'tel' || contactWords.test(label(e));
        if (!search && contactish(el) && (contactAc.test(ac) || fields.filter(contactish).length >= 2)) kind = 'contact';
      }
      if (!kind && !force) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return null;
      const index = [...document.querySelectorAll('input')].indexOf(el);
      return { kind, x: r.left, y: r.top, w: r.width, h: r.height, href: location.href,
               doc: String(performance.timeOrigin) + ' ' + location.origin,
               key: (kind || '') + '|' + (el.name || el.id || index) };
    }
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
            title = L10n.t("Fill a Password")
            hint = L10n.t("Pick a saved password from macOS.")
            fields = [("username", field(L10n.t("Email or username"), .username)), ("current-password", field(L10n.t("Password"), .password, secure: true))]
        case .code:
            title = automatic ? L10n.t("Fill the Verification Code?") : L10n.t("Fill a Verification Code")
            hint = L10n.t("Codes from Messages, Mail and Passwords appear as you click the field.")
            fields = [("one-time-code", field(L10n.t("Verification code"), .oneTimeCode))]
        case .card:
            title = L10n.t("Fill a Credit Card")
            hint = L10n.t("Pick a saved card from macOS, or type it.")
            fields = [("cc-number", field(L10n.t("Card number"), Self.card(\.number))), ("cc-name", field(L10n.t("Name on card"), Self.card(\.name))),
                      ("cc-exp", field(L10n.t("Expiry (MM/YY)"), Self.card(\.expiration))), ("cc-csc", field(L10n.t("Security code"), Self.card(\.code)))]
        case .contact:
            title = ""; hint = ""
        }
        let head = NSTextField(labelWithString: title)
        head.font = .systemFont(ofSize: 13, weight: .semibold)
        let sub = NSTextField(wrappingLabelWithString: hint)
        sub.font = .systemFont(ofSize: 11)
        sub.textColor = .secondaryLabelColor
        let cancel = NSButton(title: L10n.t("Cancel"), target: self, action: #selector(cancelPressed))
        cancel.keyEquivalent = "\u{1b}"
        let fill = NSButton(title: L10n.t("Fill"), target: self, action: #selector(fillPressed))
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
