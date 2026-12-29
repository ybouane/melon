import AppKit
import SwiftUI

/// The look shared by Melon's floating dialogs (Space editor, Settings, Import): a dark card over the window, uppercase
/// section labels, rounded cards of rows and soft buttons.
enum DialogTheme {
    static let bg = Color(hex: 0x171719)
    static let card = Color(hex: 0x202024)
    static let cardHi = Color(hex: 0x2A2A2F)
    static let stroke = Color.white.opacity(0.07)
    static let label = Color.white.opacity(0.45)
    static let text = Color.white.opacity(0.92)
    static let secondary = Color.white.opacity(0.6)
    /// The selection colour inside dialogs: Melon's green, not the Space's accent, so it reads the same everywhere.
    static let accent = Color(hex: 0x6FD3A8)
}

/// Colours for dialog content that also appears outside the dark dialogs: the import panel is shown in Settings (dark)
/// and in the first-run guide (melon.surf's light look). Views read it from the environment; the default is the dark one.
struct DialogPalette {
    var text, secondary, label, stroke, accent: Color
    /// A small unselected fill (icon chips) and a selected tile's fill.
    var chip, selected: Color
    /// The panel's card, on glass.
    var glassCard: Color

    static let dark = DialogPalette(text: DialogTheme.text, secondary: DialogTheme.secondary, label: DialogTheme.label,
                                    stroke: DialogTheme.stroke, accent: DialogTheme.accent,
                                    chip: Color.white.opacity(0.07), selected: Color.white.opacity(0.11),
                                    glassCard: Color.white.opacity(0.07))
    static let brandLight = DialogPalette(text: Brand.fg, secondary: Brand.fg.opacity(0.66), label: Brand.fg.opacity(0.5),
                                          stroke: Brand.line2, accent: Color(hex: 0x2F9E74),
                                          chip: Color.black.opacity(0.05), selected: Color.white.opacity(0.7),
                                          glassCard: Color.white.opacity(0.5))
}

private struct DialogPaletteKey: EnvironmentKey { static let defaultValue = DialogPalette.dark }
extension EnvironmentValues {
    var dialogPalette: DialogPalette {
        get { self[DialogPaletteKey.self] }
        set { self[DialogPaletteKey.self] = newValue }
    }
}

extension View {
    /// A floating dialog's surface: Liquid Glass under a dark veil on macOS 26, so the window behind shows through
    /// faintly while text keeps its contrast; the plain dark card with Reduce Transparency or on earlier systems.
    @ViewBuilder
    func dialogSurface(cornerRadius r: CGFloat = 16) -> some View {
        let shape = RoundedRectangle(cornerRadius: r, style: .continuous)
        if #available(macOS 26, *), !A11y.reduceTransparency {
            self.background(shape.fill(DialogTheme.bg.opacity(0.80)))
                .glassEffect(.regular.tint(Color.black.opacity(0.25)), in: shape)
        } else {
            self.background(DialogTheme.bg)
        }
    }
}

struct SoftButton: ButtonStyle {
    var prominent: Bool
    /// Fixed primary fill — DELIBERATELY independent of the space accent, so the Save button never changes
    /// colour as you pick a colour.
    var tint: Color = Color.white.opacity(0.92)
    var destructive = false
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(prominent ? Color.black.opacity(0.85) : (destructive ? Color(hex: 0xFF8A80) : DialogTheme.text))
            .padding(.horizontal, 16).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(prominent ? tint : DialogTheme.cardHi))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(prominent ? Color.clear : DialogTheme.stroke))
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}

/// An uppercase label over a group of controls.
struct DialogSection<Content: View>: View {
    let title: String
    var footer: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title.uppercased()).font(.system(size: 10.5, weight: .bold)).tracking(0.7).foregroundStyle(DialogTheme.label)
                .padding(.leading, 2)
            content
            if let footer {
                Text(footer).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 2)
            }
        }
    }
}

/// A rounded card holding rows separated by hairlines.
struct DialogCard<Content: View>: View {
    var padding: CGFloat = 0
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            _VariadicView.Tree(DividedLayout()) { content }
        }
        .padding(padding)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DialogTheme.stroke))
    }

    private struct DividedLayout: _VariadicView_MultiViewRoot {
        @ViewBuilder func body(children: _VariadicView.Children) -> some View {
            let last = children.last?.id
            ForEach(children) { child in
                child
                if child.id != last {
                    Rectangle().fill(DialogTheme.stroke).frame(height: 1).padding(.leading, 14)
                }
            }
        }
    }
}

/// One row of a card: an optional icon tile, a title with an optional detail line, and a trailing control.
struct DialogRow<Trailing: View>: View {
    var icon: String?
    var iconTint: Color = DialogTheme.secondary
    let title: String
    var detail: String?
    /// Puts the setting back to its default; the row's label answers a double-click with it.
    var reset: (() -> Void)? = nil
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 11) {
            HStack(spacing: 11) {
                if let icon {
                    Image(systemName: icon).font(.system(size: 12.5, weight: .medium)).foregroundStyle(iconTint)
                        .frame(width: 26, height: 26)
                        .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.white.opacity(0.06)))
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                    if let detail {
                        Text(detail).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .resetsOnDoubleClick(reset)
            trailing
        }
        .padding(.horizontal, 14).padding(.vertical, detail == nil ? 10 : 11)
        .frame(minHeight: 44)
    }
}

extension View {
    /// Double-clicking a setting's label puts it back to its default, with a brief flash so the reset is seen.
    func resetsOnDoubleClick(_ reset: (() -> Void)?) -> some View { modifier(ResetOnDoubleClick(reset: reset)) }

    /// Double-click to reset a binding to `value`.
    func resetsOnDoubleClick<T>(_ binding: Binding<T>, to value: T) -> some View {
        resetsOnDoubleClick { binding.wrappedValue = value }
    }
}

private struct ResetOnDoubleClick: ViewModifier {
    let reset: (() -> Void)?
    @State private var flash = false

    func body(content: Content) -> some View {
        if let reset {
            content
                .contentShape(Rectangle())
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(flash ? 0.08 : 0)).padding(-4))
                .onTapGesture(count: 2) {
                    Motion.with(.easeOut(duration: 0.2)) { reset() }
                    flash = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        withAnimation(Motion.anim(.easeOut(duration: 0.45))) { flash = false }
                    }
                }
                .help(t("Double-click to reset to the default"))
                .accessibilityAction(named: t("Reset to Default"), reset)
        } else {
            content
        }
    }
}

extension DialogRow where Trailing == EmptyView {
    init(icon: String? = nil, iconTint: Color = DialogTheme.secondary, title: String, detail: String? = nil) {
        self.init(icon: icon, iconTint: iconTint, title: title, detail: detail, reset: nil) { EmptyView() }
    }
}

/// A pill segmented control in the dialog style.
struct DialogSegmented<T: Hashable>: View {
    let options: [T]
    @Binding var selection: T
    let label: (T) -> String
    @Namespace private var ns

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.self) { o in
                let on = o == selection
                Text(label(o))
                    .font(.system(size: 12, weight: on ? .semibold : .regular))
                    .foregroundStyle(on ? Color.black.opacity(0.85) : DialogTheme.secondary)
                    .lineLimit(1)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .frame(maxWidth: .infinity)
                    .background {
                        if on {
                            RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.white.opacity(0.9))
                                .matchedGeometryEffect(id: "seg", in: ns)
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { Motion.with(.spring(response: 0.3, dampingFraction: 0.85)) { selection = o } }
                    .accessibilityElement().accessibilityLabel(label(o)).accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.black.opacity(0.25)))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(DialogTheme.stroke))
    }
}

/// A menu button in the dialog style (the Space editor's profile picker look).
struct DialogMenu<Content: View>: View {
    let title: String
    var icon: String?
    @ViewBuilder var content: Content

    var body: some View {
        Menu { content } label: {
            HStack(spacing: 7) {
                if let icon { Image(systemName: icon).font(.system(size: 12)).foregroundStyle(DialogTheme.text) }
                Text(title).font(.system(size: 12.5)).foregroundStyle(DialogTheme.text).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 8.5, weight: .semibold)).foregroundStyle(DialogTheme.label)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(DialogTheme.cardHi))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(DialogTheme.stroke))
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
    }
}

/// A floating dialog card pinned over a browser window, like the Space editor: borderless, rounded, shadowed and kept
/// centred while the window resizes. Esc closes it. A click on the window behind it either closes it (nothing to lose,
/// as in Settings) or nudges it (unsaved edits).
@MainActor
final class FloatingDialog {
    enum OutsideClick { case dismiss, nudge }

    private(set) var panel: ChooserPanel?
    private var clickMonitor: Any?
    private var resizeObserver: Any?
    private var onClose: (() -> Void)?

    var isVisible: Bool { panel?.isVisible ?? false }

    func present(_ content: some View, size: NSSize, over parent: NSWindow, outside: OutsideClick = .dismiss,
                 onClose: @escaping () -> Void) {
        close()
        self.onClose = onClose
        let hosting = NSHostingView(rootView: content.environment(\.colorScheme, .dark))
        // The panel keeps the size asked for: by default the hosting view resizes its window to the content's reported
        // size, and a lazy grid reported thousands of points (a screen-tall black recovery-key window).
        // It never gets taller than the screen it's on.
        hosting.sizingOptions = []
        let room = max(240, (parent.screen?.visibleFrame.height ?? parent.frame.height) - 48)
        hosting.frame = NSRect(origin: .zero, size: NSSize(width: size.width, height: min(size.height, room)))
        hosting.wantsLayer = true
        hosting.layer?.cornerRadius = 16
        hosting.layer?.cornerCurve = .continuous
        hosting.layer?.masksToBounds = true
        let p = ChooserPanel(contentRect: hosting.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        p.isFloatingPanel = true
        p.level = .floating
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = true
        p.isMovable = false
        p.appearance = NSAppearance(named: .darkAqua)
        p.onCancel = { [weak self] in self?.close() }
        p.contentView = hosting
        panel = p
        parent.addChildWindow(p, ordered: .above)
        recenter()
        // Fade and settle in.
        p.alphaValue = 0
        p.makeKeyAndOrderFront(nil)
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = A11y.reduceMotion ? 0 : 0.18
            p.animator().alphaValue = 1
        }
        resizeObserver = NotificationCenter.default.addObserver(forName: NSWindow.didResizeNotification, object: parent, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.recenter() }
        }
        // Only clicks on the window behind count: menus, sheets and alerts the dialog opens are other windows.
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak self, weak parent] ev in
            if let parent, ev.window === parent {
                MainActor.assumeIsolated {
                    switch outside {
                    case .dismiss: self?.close()
                    case .nudge: self?.nudge()
                    }
                }
            }
            return ev
        }
    }

    func recenter() {
        guard let p = panel, let pf = p.parent?.frame else { return }
        p.setFrameOrigin(NSPoint(x: (pf.midX - p.frame.width / 2).rounded(), y: (pf.midY - p.frame.height / 2).rounded()))
    }

    /// A short horizontal nudge: the dialog needs an explicit choice.
    func nudge() {
        guard let p = panel, !A11y.reduceMotion else { return }
        let x = p.frame.origin.x, y = p.frame.origin.y
        for (i, dx) in ([-8, 7, -5, 4, -2, 0] as [CGFloat]).enumerated() {
            DispatchQueue.main.asyncAfter(deadline: .now() + Double(i) * 0.045) { p.setFrameOrigin(NSPoint(x: x + dx, y: y)) }
        }
    }

    func close() {
        if let m = clickMonitor { NSEvent.removeMonitor(m); clickMonitor = nil }
        if let o = resizeObserver { NotificationCenter.default.removeObserver(o); resizeObserver = nil }
        guard let p = panel else { return }
        panel = nil
        p.parent?.removeChildWindow(p)
        p.orderOut(nil)
        let done = onClose
        onClose = nil
        done?()
    }
}
