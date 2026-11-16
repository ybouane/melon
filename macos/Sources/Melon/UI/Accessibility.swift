import SwiftUI
import AppKit

/// Shared accessibility helpers for the native shell: system-setting readers (Reduce Motion / Reduce
/// Transparency / Increase Contrast), VoiceOver announcements, and SwiftUI modifiers that give custom
/// (non-`Button`) controls a proper role, label, selected state, custom actions and keyboard activation.
enum A11y {
    static var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    static var reduceTransparency: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency }
    static var increaseContrast: Bool { NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast }

    /// Post a VoiceOver announcement (no-op when VoiceOver is off). `urgent` interrupts speech.
    @MainActor static func announce(_ message: String, urgent: Bool = false) {
        guard !message.isEmpty else { return }
        let target: Any = NSApp.mainWindow ?? NSApp as Any
        let prio = urgent ? NSAccessibilityPriorityLevel.high : NSAccessibilityPriorityLevel.medium
        NSAccessibility.post(element: target, notification: .announcementRequested,
                             userInfo: [.announcement: message, .priority: prio.rawValue])
    }

    /// Fires `handler` whenever Reduce Motion / Transparency / Contrast toggles in System Settings.
    @discardableResult
    static func observeDisplayOptions(_ handler: @escaping () -> Void) -> NSObjectProtocol {
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main) { _ in handler() }
    }
}

/// Animations that collapse to "none" under Reduce Motion.
enum Motion {
    static func anim(_ a: Animation?) -> Animation? { A11y.reduceMotion ? nil : a }
    static func with<T>(_ a: Animation? = .default, _ body: () throws -> T) rethrows -> T {
        try withAnimation(anim(a), body)
    }
}

/// A named VoiceOver custom action (rotor "Actions"), e.g. "Close Tab".
struct A11yAction {
    let name: String
    let run: () -> Void
    init(_ name: String, _ run: @escaping () -> Void) { self.name = name; self.run = run }
}

extension View {
    /// Treat a custom clickable view as ONE accessibility button: label/value/hint, selected state, a
    /// default activate action, and extra named actions for its hidden/nested controls.
    func a11yButton(_ label: String, value: String? = nil, hint: String? = nil, selected: Bool = false,
                    activate: (() -> Void)? = nil, actions: [A11yAction] = [], enabled: Bool = true) -> some View {
        modifier(A11yButtonModifier(enabled: enabled, label: label, value: value, hint: hint, selected: selected,
                                    activate: activate, actions: actions))
    }

    /// Make a custom control reachable with the keyboard: focusable, Return/Space activate, optional
    /// Up/Down handlers, and a visible focus ring. Needs macOS 14 (no-op before).
    func a11yKeyboard(cornerRadius: CGFloat = 8, activate: @escaping () -> Void,
                      arrow: ((Int) -> Void)? = nil, grabFocus: Bool = false) -> some View {
        modifier(KeyboardActivate(cornerRadius: cornerRadius, activate: activate, arrow: arrow, grabFocus: grabFocus))
    }

    /// Icon-only control: give it a spoken name (and keep `.help` as the hint).
    func a11yLabel(_ label: String, hint: String? = nil) -> some View {
        accessibilityLabel(label).modifier(OptionalHint(hint: hint))
    }
}

private struct OptionalHint: ViewModifier {
    let hint: String?
    func body(content: Content) -> some View {
        if let hint { content.accessibilityHint(hint) } else { content }
    }
}

private struct A11yButtonModifier: ViewModifier {
    let enabled: Bool
    let label: String; let value: String?; let hint: String?; let selected: Bool
    let activate: (() -> Void)?; let actions: [A11yAction]
    func body(content: Content) -> some View {
        if !enabled { return AnyView(content) }
        var v = AnyView(content
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton))
        if let value { v = AnyView(v.accessibilityValue(value)) }
        if let hint { v = AnyView(v.accessibilityHint(hint)) }
        if let activate { v = AnyView(v.accessibilityAction(.default, activate)) }
        for a in actions { v = AnyView(v.accessibilityAction(named: Text(a.name), a.run)) }
        return v
    }
}

private struct KeyboardActivate: ViewModifier {
    let cornerRadius: CGFloat
    let activate: () -> Void
    let arrow: ((Int) -> Void)?
    /// When this flips true the control takes keyboard focus (used so arrow-key list navigation follows the selection).
    var grabFocus = false
    @FocusState private var focused: Bool
    @State private var ringVisible = false
    private static var typing: Bool { NSApp.keyWindow?.firstResponder is NSText }

    func body(content: Content) -> some View {
        if #available(macOS 14.0, *) {
            content
                .focusable()
                .focused($focused)
                .focusEffectDisabled()
                .onChange(of: grabFocus) { _, now in if now { focused = true } }
                // A click also moves focus; the ring is only for keyboard users, so it mustn't flash on every click.
                .onChange(of: focused) { _, now in
                    let t = NSApp.currentEvent?.type
                    ringVisible = now && !(t == .leftMouseDown || t == .leftMouseUp || t == .rightMouseDown)
                }
                .overlay {
                    // Visible focus ring on custom (non-NSControl) rows; heavier under Increase Contrast.
                    RoundedRectangle(cornerRadius: cornerRadius)
                        .strokeBorder(Color(nsColor: .keyboardFocusIndicatorColor), lineWidth: A11y.increaseContrast ? 3 : 2)
                        .opacity(focused && ringVisible ? 1 : 0).allowsHitTesting(false)
                }
                // Keys typed into a field inside the row (renaming a tab or folder) belong to the field.
                .onKeyPress(keys: [.return, .space], phases: .down) { _ in
                    if Self.typing { return .ignored }
                    activate(); return .handled
                }
                .onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { press in
                    guard let arrow, !Self.typing else { return .ignored }
                    arrow(press.key == .upArrow ? -1 : 1); return .handled
                }
        } else {
            content
        }
    }
}

/// Remembers which tab row the user is arrowing onto, so that row grabs keyboard focus once it becomes active.
@MainActor enum TabKeyNav { static var pending: UUID? }

extension Prefs {
    /// A Space's own background when it has one, else the default — as actually rendered.
    func effectiveBackground(space raw: String?) -> SpaceBackground {
        effective(SpaceBackground(raw: raw) ?? background)
    }
    /// What actually renders: Glass falls back to Flat in the same tone under Reduce Transparency.
    func effective(_ bg: SpaceBackground) -> SpaceBackground {
        guard A11y.reduceTransparency, bg.style == .glass else { return bg }
        var flat = bg
        flat.style = .flat
        return flat
    }
}

/// Observable mirror of the display-accessibility settings so SwiftUI chrome re-evaluates its colors and
/// animations the moment the user toggles Increase Contrast / Reduce Motion / Reduce Transparency.
@MainActor final class A11yState: ObservableObject {
    static let shared = A11yState()
    @Published private(set) var epoch = 0
    func refresh() { epoch += 1 }
}

/// An AppKit tooltip over a SwiftUI view, for views whose `.help` doesn't show (it sits under drag or menu
/// modifiers). It never takes clicks, drags or hovers: only the tooltip's own tracking sees the cursor.
struct NativeToolTip: NSViewRepresentable {
    let text: String
    func makeNSView(context: Context) -> NSView { TipView() }
    func updateNSView(_ v: NSView, context: Context) { if v.toolTip != text { v.toolTip = text } }
    private final class TipView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}
