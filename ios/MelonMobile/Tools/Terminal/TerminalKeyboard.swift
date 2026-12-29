import UIKit
import MelonKit

/// The look of the terminal keyboard: flat graphite keys, one green accent for what is active.
private enum KB {
    static func hex(_ v: UInt32, _ a: CGFloat = 1) -> UIColor {
        UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: a)
    }
    static let background = hex(0x101214)
    static let key = hex(0x292C30)
    static let keyDown = hex(0x3A3F45)
    static let modifier = hex(0x202327)
    static let modifierDown = hex(0x30353A)
    static let text = hex(0xF3F4F5)
    static let muted = hex(0x858B91)
    static let accent = hex(0x51FFA1)
    static let activeFill = hex(0x163126)
}

// MARK: Key cap

private final class KeyCap: UIView {
    enum Event { case down, tap, flick, long, repeatTick, drag(dx: Int, dy: Int), up(held: TimeInterval) }

    var def: KeyDef { didSet { apply() } }
    var handler: ((KeyCap, Event) -> Void)?
    var modState: ModState = .off { didSet { if oldValue != modState { restyle(animated: true) } } }
    var uppercase = false { didSet { if oldValue != uppercase { apply() } } }
    var symbolOverride: String? { didSet { if oldValue != symbolOverride { apply() } } }
    private(set) var isDown = false

    private let topLabel = UILabel()
    private let mainLabel = UILabel()
    private let icon = UIImageView()
    private var start = CGPoint.zero
    private var began = Date()
    private var longTimer: Timer?
    private var repeatTimer: Timer?
    private var consumed = false
    private var dragged = false
    private var dragOrigin = CGPoint.zero
    private var lastStep = (x: 0, y: 0)

    init(def: KeyDef) {
        self.def = def
        super.init(frame: .zero)
        layer.cornerRadius = 7
        layer.cornerCurve = .continuous
        layer.shadowOffset = .zero
        isMultipleTouchEnabled = false
        for l in [topLabel, mainLabel] {
            l.textAlignment = .center
            l.adjustsFontSizeToFitWidth = true
            l.minimumScaleFactor = 0.6
            l.isUserInteractionEnabled = false
            addSubview(l)
        }
        icon.contentMode = .center
        icon.isUserInteractionEnabled = false
        addSubview(icon)
        isAccessibilityElement = true
        accessibilityTraits = .keyboardKey
        apply()
    }

    required init?(coder: NSCoder) { fatalError() }

    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    private func apply() {
        let big: CGFloat = isPad ? 19 : 20
        let text = uppercase && def.label.count == 1 ? def.label.uppercased() : def.label
        mainLabel.text = text
        topLabel.text = def.top
        mainLabel.isHidden = text.isEmpty
        topLabel.isHidden = def.top == nil
        if def.bigTop {
            topLabel.font = .systemFont(ofSize: isPad ? 15 : 14, weight: .regular)
            mainLabel.font = .systemFont(ofSize: isPad ? 10 : 9, weight: .regular)
        } else {
            topLabel.font = .systemFont(ofSize: isPad ? 11 : 9, weight: .regular)
            let small = text.count > 1
            mainLabel.font = .systemFont(ofSize: small ? (isPad ? 13 : 12) : big, weight: .regular)
        }
        if let name = symbolOverride ?? def.symbol {
            icon.image = UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(pointSize: isPad ? 16 : 15, weight: .regular))
            icon.isHidden = false
        } else {
            icon.image = nil
            icon.isHidden = true
        }
        accessibilityLabel = def.a11y ?? (def.label.isEmpty ? def.symbol : def.label)
        restyle(animated: false)
        setNeedsLayout()
    }

    private func restyle(animated: Bool) {
        let active = modState != .off
        let locked = modState == .locked
        let fill: UIColor = locked ? KB.accent : active ? KB.activeFill : (def.isModifier ? KB.modifier : KB.key)
        let shown = isDown && !active ? (def.isModifier ? KB.modifierDown : KB.keyDown) : fill
        let fg = locked ? KB.background : active ? KB.accent : KB.text
        let sub = locked ? KB.background : active ? KB.accent : KB.muted
        let changes = {
            self.backgroundColor = shown
            self.mainLabel.textColor = self.def.bigTop && !active ? KB.muted : fg
            self.topLabel.textColor = self.def.bigTop ? fg : sub
            self.icon.tintColor = fg
            self.layer.shadowOpacity = active ? (locked ? 0.7 : 0.55) : 0
            self.layer.shadowRadius = 7
            self.layer.shadowColor = KB.accent.cgColor
            self.transform = self.isDown ? CGAffineTransform(scaleX: 0.955, y: 0.955) : .identity
        }
        if animated {
            UIView.animate(withDuration: 0.09, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState, .curveEaseOut], animations: changes)
        } else {
            changes()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layer.shadowPath = UIBezierPath(roundedRect: bounds, cornerRadius: layer.cornerRadius).cgPath
        icon.frame = bounds
        let w = bounds.width, h = bounds.height
        if topLabel.isHidden {
            mainLabel.frame = CGRect(x: 2, y: 0, width: w - 4, height: h)
        } else if def.bigTop {
            topLabel.frame = CGRect(x: 2, y: h * 0.12, width: w - 4, height: h * 0.42)
            mainLabel.frame = CGRect(x: 2, y: h * 0.52, width: w - 4, height: h * 0.34)
        } else {
            topLabel.frame = CGRect(x: 2, y: h * 0.08, width: w - 4, height: h * 0.3)
            mainLabel.frame = CGRect(x: 2, y: h * 0.36, width: w - 4, height: h * 0.54)
        }
        if !icon.isHidden && !mainLabel.isHidden {
            icon.frame = CGRect(x: 0, y: 0, width: w, height: h * 0.6)
            mainLabel.frame = CGRect(x: 2, y: h * 0.58, width: w - 4, height: h * 0.34)
        }
    }

    // MARK: Touches

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let t = touches.first else { return }
        if case .spacer = def.action { return }
        start = t.location(in: self)
        dragOrigin = t.location(in: superview)
        lastStep = (0, 0)
        began = Date()
        consumed = false
        dragged = false
        isDown = true
        restyle(animated: true)
        handler?(self, .down)
        if def.repeats {
            consumed = true
            handler?(self, .repeatTick)
            repeatTimer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.isDown else { return }
                    self.handler?(self, .repeatTick)
                    self.repeatTimer = Timer.scheduledTimer(withTimeInterval: 0.06, repeats: true) { [weak self] _ in
                        MainActor.assumeIsolated { if let self { self.handler?(self, .repeatTick) } }
                    }
                }
            }
        } else if def.longPress != nil {
            longTimer = Timer.scheduledTimer(withTimeInterval: 0.45, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.isDown, !self.consumed else { return }
                    self.consumed = true
                    self.handler?(self, .long)
                }
            }
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard let t = touches.first, isDown else { return }
        if case .space = def.action {
            // Dragging along the space bar steers the cursor: a step every 14 pt across, 26 pt up or down.
            let p = t.location(in: superview)
            let sx = Int(((p.x - dragOrigin.x) / 14).rounded(.towardZero))
            let sy = Int(((p.y - dragOrigin.y) / 26).rounded(.towardZero))
            if sx != lastStep.x || sy != lastStep.y {
                dragged = true
                consumed = true
                handler?(self, .drag(dx: sx - lastStep.x, dy: sy - lastStep.y))
                lastStep = (sx, sy)
            }
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard isDown else { return }
        let t = touches.first
        finish()
        let held = Date().timeIntervalSince(began)
        handler?(self, .up(held: held))
        guard !consumed, let t else { return }
        let p = t.location(in: self)
        guard p.x > -20, p.x < bounds.width + 20, p.y > -20 else { return }
        if def.flick != nil, p.y - start.y > 14, abs(p.x - start.x) < (p.y - start.y) {
            handler?(self, .flick)
        } else {
            handler?(self, .tap)
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        guard isDown else { return }
        finish()
        handler?(self, .up(held: 0))
    }

    private func finish() {
        isDown = false
        longTimer?.invalidate(); longTimer = nil
        repeatTimer?.invalidate(); repeatTimer = nil
        restyle(animated: true)
    }
}

// MARK: The keyboard

/// The terminal keyboard: draws the rows of a `TerminalKeyboardModel` and hands it the touches.
final class TerminalKeyboardView: UIInputView, UIInputViewAudioFeedback, UIContextMenuInteractionDelegate {
    var enableInputClicksWhenVisible: Bool { true }

    private let model: TerminalKeyboardModel
    private let isPad = UIDevice.current.userInterfaceIdiom == .pad
    private var pool: [String: KeyCap] = [:]
    private var rows: [TerminalKeyRow] = []
    private let content = UIView()
    private let topScroll = UIScrollView()
    private let haptic = UIImpactFeedbackGenerator(style: .light)
    private var lastHeight: CGFloat = 0
    private lazy var heightConstraint = heightAnchor.constraint(equalToConstant: 300)

    init(onKey: @escaping (TerminalKey) -> Void) {
        model = TerminalKeyboardModel(isPad: UIDevice.current.userInterfaceIdiom == .pad, onKey: onKey)
        super.init(frame: CGRect(x: 0, y: 0, width: 320, height: 300), inputViewStyle: .default)
        model.onRebuild = { [weak self] in self?.rebuild() }
        model.onRefresh = { [weak self] in self?.refresh() }
        allowsSelfSizing = true
        translatesAutoresizingMaskIntoConstraints = false
        heightConstraint.priority = .init(999)
        heightConstraint.isActive = true
        backgroundColor = KB.background
        overrideUserInterfaceStyle = .dark
        addSubview(content)
        topScroll.showsHorizontalScrollIndicator = false
        topScroll.delaysContentTouches = false
        topScroll.canCancelContentTouches = true
        topScroll.clipsToBounds = false
        addSubview(topScroll)
        rebuild()
    }

    required init?(coder: NSCoder) { fatalError() }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { rebuild() }   // picks up a changed caps-lock setting or shortcut list
    }

    func setMod(_ kind: ModKind, _ s: ModState) { model.setMod(kind, s) }

    private func refresh() {
        for cap in pool.values {
            let look = model.look(cap.def)
            cap.symbolOverride = look.symbol
            cap.modState = look.mod
            if case .char = cap.def.action { cap.uppercase = look.uppercase }
        }
    }

    // MARK: Building

    private func rebuild() {
        rows = model.rows()
        var used = Set<String>()
        func place(_ d: KeyDef, in parent: UIView) {
            used.insert(d.id)
            if let cap = pool[d.id] {
                cap.def = d
                if cap.superview !== parent { parent.addSubview(cap) }
            } else {
                let cap = KeyCap(def: d)
                cap.handler = { [weak self] c, e in self?.handle(c, e) }
                pool[d.id] = cap
                parent.addSubview(cap)
            }
            if case .shortcut = d.action, let cap = pool[d.id], cap.interactions.isEmpty {
                cap.addInteraction(UIContextMenuInteraction(delegate: self))
            }
        }
        for row in rows {
            for d in row.keys {
                if case .spacer = d.action, d.stack.isEmpty { continue }
                if d.stack.isEmpty { place(d, in: row.scrolls ? topScroll : content) } else { for s in d.stack { place(s, in: content) } }
            }
        }
        for (id, cap) in pool where !used.contains(id) {
            cap.removeFromSuperview()
            pool[id] = nil
        }
        refresh()
        setNeedsLayout()
    }

    // MARK: Layout

    private struct Metrics { var keyH: CGFloat; var gap: CGFloat; var margin: CGFloat; var top: CGFloat; var bottom: CGFloat; var total: CGFloat }

    private func metrics(width w: CGFloat) -> Metrics {
        let bottom = max(safeAreaInsets.bottom, isPad ? 10 : 6)
        let weights = rows.reduce(0) { $0 + $1.height }
        if isPad {
            let gap: CGFloat = w > 1000 ? 7 : 6
            let margin: CGFloat = 8
            let u = (w - 2 * margin - 14 * gap) / 15
            let keyH = min(max(u * 0.92, 42), 62)
            return Metrics(keyH: keyH, gap: gap, margin: margin, top: 8, bottom: bottom,
                           total: 8 + weights * keyH + CGFloat(rows.count - 1) * gap + bottom)
        }
        let compact = traitCollection.verticalSizeClass == .compact
        let keyH: CGFloat = compact ? 28 : 38
        let gap: CGFloat = compact ? 4 : 6
        return Metrics(keyH: keyH, gap: gap, margin: 3, top: compact ? 4 : 8, bottom: compact ? 4 : bottom,
                       total: (compact ? 4 : 8) + weights * keyH + CGFloat(rows.count - 1) * gap + (compact ? 4 : bottom))
    }

    override var intrinsicContentSize: CGSize {
        let w = bounds.width > 0 ? bounds.width : (window?.bounds.width ?? UIScreen.main.bounds.width)
        return CGSize(width: UIView.noIntrinsicMetric, height: metrics(width: w).total)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let m = metrics(width: bounds.width)
        if abs(m.total - lastHeight) > 0.5 { lastHeight = m.total; heightConstraint.constant = m.total; invalidateIntrinsicContentSize() }
        let leftInset = max(safeAreaInsets.left, 0), rightInset = max(safeAreaInsets.right, 0)
        let x0 = m.margin + leftInset
        let availW = bounds.width - 2 * m.margin - leftInset - rightInset
        content.frame = bounds
        var y = m.top
        for row in rows {
            let h = m.keyH * row.height
            if row.scrolls {
                topScroll.frame = CGRect(x: 0, y: y, width: bounds.width, height: h)
                let kw = (availW - 6 * m.gap) / 7
                var x = x0
                for d in row.keys {
                    pool[d.id]?.frame = CGRect(x: x, y: 0, width: kw, height: h)
                    x += kw + m.gap
                }
                topScroll.contentSize = CGSize(width: max(bounds.width, x - m.gap + m.margin + rightInset), height: h)
                if topScroll.contentOffset.x > topScroll.contentSize.width - bounds.width { topScroll.contentOffset.x = 0 }
            } else {
                let total = row.keys.reduce(0) { $0 + $1.weight }
                let unit = (availW - CGFloat(row.keys.count - 1) * m.gap) / total
                var x = x0
                for d in row.keys {
                    let w = unit * d.weight
                    if !d.stack.isEmpty {
                        let half = (h - m.gap) / 2
                        for (i, s) in d.stack.enumerated() {
                            pool[s.id]?.frame = CGRect(x: x, y: y + CGFloat(i) * (half + m.gap), width: w, height: half)
                        }
                    } else {
                        pool[d.id]?.frame = CGRect(x: x, y: y, width: w, height: h)
                    }
                    x += w + m.gap
                }
            }
            y += h + m.gap
        }
    }

    // MARK: Keys

    private func handle(_ cap: KeyCap, _ event: KeyCap.Event) {
        switch event {
        case .down:
            haptic.impactOccurred(intensity: 0.5)
            model.down(cap.def)
        case .up(let held): model.up(cap.def, held: held)
        case .repeatTick: model.repeatTick(cap.def)
        case .drag(let dx, let dy):
            model.drag(dx: dx, dy: dy)
            haptic.impactOccurred(intensity: 0.25)
        case .long: model.long(cap.def)
        case .flick: model.flick(cap.def)
        case .tap: model.tap(cap.def)
        }
    }

    // MARK: Fn shortcut menu

    func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
        guard let cap = interaction.view as? KeyCap, case .shortcut(let index) = cap.def.action else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            guard let self else { return nil }
            let current = self.model.shortcuts[index]
            func item(_ choice: (String, String)) -> UIAction {
                UIAction(title: choice.1, state: choice.0 == current ? .on : .off) { [weak self] _ in
                    self?.model.setShortcut(index, to: choice.0)
                }
            }
            let ctrl = UIMenu(title: L("Control Keys"), image: UIImage(systemName: "control"),
                              children: TerminalKeyboardModel.controlChoices.map(item))
            let nav = UIMenu(title: L("Navigation"), options: .displayInline, children: TerminalKeyboardModel.navigationChoices.map(item))
            let clip = UIMenu(title: L("Clipboard"), options: .displayInline, children: TerminalKeyboardModel.clipboardChoices.map(item))
            let reset = UIAction(title: L("Reset Shortcuts"), image: UIImage(systemName: "arrow.counterclockwise"), attributes: .destructive) { [weak self] _ in
                self?.model.resetShortcuts()
            }
            return UIMenu(title: L("Shortcut"), children: [clip, nav, ctrl, reset])
        }
    }
}
