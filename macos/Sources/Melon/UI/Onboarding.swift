import AppKit
import SwiftUI

/// The first-run guide: before the browser window, a glass window introduces Melon step by step — what it is, the
/// terms, whether to share statistics and crash reports, what to import from the browsers found, and signing in to
/// sync (or not). The browser window is already built behind it (hidden), so imports land in the live stores and the
/// window simply fades in at the end.
@MainActor
enum Onboarding {
    /// The terms the person agrees to; bumping it doesn't re-run the guide (that's a later decision), it's recorded.
    static let termsVersion = "2026-11-10"
    private(set) static var isActive = false
    private static var window: OnboardingWindow?

    /// Whether to show the guide on this launch. `--melon-onboarding` forces it; `MELON_SKIP_ONBOARDING=1` and dev
    /// screenshots skip it. Someone who used Melon before the guide existed isn't sent through it.
    static var needed: Bool {
        let args = CommandLine.arguments
        let env = ProcessInfo.processInfo.environment
        if args.contains("--melon-onboarding") { return true }
        if env["MELON_SKIP_ONBOARDING"] == "1" || args.contains("--melon-shot") { return false }
        let d = AppDefaults.store
        if d.bool(forKey: "onboarding.completed") { return false }
        if env["MELON_APP_SUPPORT"] == nil, UserDefaults.standard.object(forKey: "searchEngine") != nil
            || UserDefaults.standard.object(forKey: "NSWindow Frame MelonMainWindowV4") != nil {
            d.set(true, forKey: "onboarding.completed")
            return false
        }
        return true
    }

    static func present(onFinish: @escaping () -> Void) {
        isActive = true
        Brand.registerFonts()
        let w = OnboardingWindow(size: NSSize(width: 920, height: 640))
        let model = OnboardingModel()
        model.onFinish = { [weak w] in
            guard let w else { return }
            isActive = false
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = A11y.reduceMotion ? 0 : 0.35
                w.animator().alphaValue = 0
            }, completionHandler: {
                w.orderOut(nil)
                window = nil
                onFinish()
            })
        }
        w.setContent(OnboardingView(model: model))
        window = w
        w.center()
        w.alphaValue = 0
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = A11y.reduceMotion ? 0 : 0.45
            w.animator().alphaValue = 1
        }
    }
}

/// A borderless, rounded window over a live blur of the desktop. It takes key focus (the sign-in fields type) and
/// moves by its background.
final class OnboardingWindow: NSWindow {
    init(size: NSSize) {
        super.init(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .fullSizeContentView],
                   backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovableByWindowBackground = true
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .aqua)   // melon.surf is light
        title = L10n.t("Welcome to Melon")
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    static let radius: CGFloat = 26

    func setContent(_ view: some View) {
        let frame = NSRect(origin: .zero, size: self.frame.size)
        // The desktop behind is blurred by the system: Liquid Glass on macOS 26 and later, the light material before.
        // At full strength — a see-through blur view shows the desktop unblurred, which reads as no glass at all.
        let blur: NSView
        if #available(macOS 26, *) {
            let glass = NSGlassEffectView(frame: frame)
            glass.cornerRadius = Self.radius
            glass.style = .regular
            glass.tintColor = NSColor(Brand.bg).withAlphaComponent(0.16)   // a light veil: the desktop reads through
            glass.appearance = NSAppearance(named: .aqua)
            blur = glass
        } else {
            let v = NSVisualEffectView(frame: frame)
            v.material = .popover
            v.blendingMode = .behindWindow
            v.state = .active
            // The window server draws the blur and derives the window's shadow from this mask, so both get the
            // rounded corners (a layer corner radius alone leaves the blur, and the shadow, square).
            v.maskImage = Self.roundedMask(radius: Self.radius)
            blur = v
        }
        blur.autoresizingMask = [.width, .height]
        let host = NSHostingView(rootView: view.environment(\.colorScheme, .light))
        host.frame = frame
        host.autoresizingMask = [.width, .height]
        host.wantsLayer = true
        host.layer?.cornerRadius = Self.radius   // circular corners, the same curve as the mask
        host.layer?.masksToBounds = true
        let root = NSView(frame: frame)
        root.addSubview(blur)
        root.addSubview(host)
        contentView = root
        invalidateShadow()
    }

    /// A stretchable rounded rectangle: the corners stay put, the middle stretches.
    private static func roundedMask(radius r: CGFloat) -> NSImage {
        let side = r * 2 + 1
        let img = NSImage(size: NSSize(width: side, height: side), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r).fill()
            return true
        }
        img.capInsets = NSEdgeInsets(top: r, left: r, bottom: r, right: r)
        img.resizingMode = .stretch
        return img
    }
}

@MainActor
final class OnboardingModel: ObservableObject {
    enum Step: String, CaseIterable { case welcome, tour, terms, privacy, importing, account, ready }

    @Published var step: Step = .welcome
    @Published var forward = true
    @Published var agreed = false
    @Published var defaultBrowserSet = DefaultBrowser.isMelon
    let importer = ImportViewModel(context: "onboarding")
    var onFinish: () -> Void = {}

    /// The steps this build has: no statistics or crash-report choice and no account without Melon Cloud.
    let steps: [Step] = Step.allCases.filter {
        switch $0 {
        case .privacy: return Telemetry.shared.available || Diagnostics.shared.canSend
        case .account: return CloudAccount.shared.available
        default: return true
        }
    }

    init() {
        // Dev: --melon-onboarding-step <step> opens the guide at that step (screenshots).
        if let s = MainWindowController.argValue("--melon-onboarding-step").flatMap(Step.init(rawValue:)), steps.contains(s) { step = s }
        // Dev: --melon-test-onboarding-import presses Import on the import step once the default browser's counts are
        // in, bringing over only its Spaces, bookmarks and history (never passwords or sign-ins).
        if CommandLine.arguments.contains("--melon-test-onboarding-import") {
            let importer = importer
            Task { @MainActor in
                while importer.preview == nil { try? await Task.sleep(nanoseconds: 200_000_000) }
                importer.kinds = importer.kinds.intersection([.spaces, .bookmarks, .history, .tabs])
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                importer.run()
            }
        }
    }

    var index: Int { steps.firstIndex(of: step) ?? 0 }

    func next() {
        if step == .terms {
            AppDefaults.store.set(Onboarding.termsVersion, forKey: "terms.acceptedVersion")
            AppDefaults.store.set(Date(), forKey: "terms.acceptedAt")
        }
        guard index + 1 < steps.count else { finish(); return }
        forward = true
        Motion.with(.spring(response: 0.5, dampingFraction: 0.86)) { step = steps[index + 1] }
        Telemetry.shared.track("onboarding_step", ["step": step.rawValue])
    }

    func back() {
        guard index > 0 else { return }
        forward = false
        Motion.with(.spring(response: 0.5, dampingFraction: 0.86)) { step = steps[index - 1] }
    }

    func finish() {
        AppDefaults.store.set(true, forKey: "onboarding.completed")
        let t = Telemetry.shared
        t.track("onboarding_complete", [
            "imported": importer.phase == .done ? (importer.source?.rawValue ?? "none") : "none",
            "signed_in": CloudAccount.shared.phase == .signedIn,
            "crash_reports": Diagnostics.shared.autoSend,
            "default_browser": DefaultBrowser.isMelon,
        ])
        t.flush()
        onFinish()
    }
}

// MARK: - Window content

private struct OnboardingView: View {
    @ObservedObject var model: OnboardingModel

    var body: some View {
        ZStack {
            Backdrop(step: model.index)
            VStack(spacing: 0) {
                header
                ZStack {
                    stepView
                        .id(model.step)
                        .transition(.asymmetric(
                            insertion: .offset(x: model.forward ? 60 : -60).combined(with: .opacity),
                            removal: .offset(x: model.forward ? -60 : 60).combined(with: .opacity)))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
                footer
            }
        }
        .frame(width: 920, height: 640)
    }

    private var header: some View {
        HStack {
            HStack(spacing: 8) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 24, height: 24)
                Text("Melon").display(21).foregroundStyle(Brand.fg)
            }
            .opacity(model.step == .welcome ? 0 : 1)
            .frame(width: 140, alignment: .leading)
            Spacer()
            StepDots(count: model.steps.count, index: model.index)
            Spacer()
            Text("\u{2066}\(model.index + 1) / \(model.steps.count)\u{2069}").eyebrow().foregroundStyle(Brand.dim)
                .monospacedDigit()
                .frame(width: 140, alignment: .trailing)   // the same width as the logo, so the dots stay centred
        }
        .padding(.horizontal, 28).padding(.top, 22).frame(height: 58)
        .animation(Motion.anim(.easeOut(duration: 0.25)), value: model.step)
    }

    @ViewBuilder private var stepView: some View {
        switch model.step {
        case .welcome: WelcomeStep()
        case .tour: TourStep()
        case .terms: TermsStep(agreed: $model.agreed)
        case .privacy: PrivacyStep()
        case .importing: ImportStep(vm: model.importer)
        case .account: AccountStep()
        case .ready: ReadyStep(model: model)
        }
    }

    private var footer: some View {
        HStack(spacing: 12) {
            if model.index > 0 && model.step != .ready {
                Button { model.back() } label: {
                    Label(L10n.t("Back"), systemImage: "chevron.backward").font(Brand.sans(13.5, .medium))
                }
                .buttonStyle(.plain).foregroundStyle(Brand.muted)
                .disabled(model.importer.phase == .running)
            }
            Spacer()
            FooterActions(model: model, importer: model.importer, account: CloudAccount.shared)
        }
        .padding(.horizontal, 30).padding(.bottom, 26).padding(.top, 10)
        .frame(height: 78)
    }
}

/// The buttons on the right of the footer, which depend on the step and on what's happening in it.
private struct FooterActions: View {
    @ObservedObject var model: OnboardingModel
    @ObservedObject var importer: ImportViewModel
    @ObservedObject var account: CloudAccount

    var body: some View {
        HStack(spacing: 10) {
            switch model.step {
            case .welcome:
                primary(L10n.t("Get Started"), icon: "arrow.forward") { model.next() }
            case .tour, .privacy:
                primary(L10n.t("Continue")) { model.next() }
            case .terms:
                primary(L10n.t("Agree and Continue")) { model.next() }.disabled(!model.agreed)
            case .importing:
                switch importer.phase {
                case .done: primary(L10n.t("Continue")) { model.next() }
                case .running: primary(L10n.t("Importing…")) {}.disabled(true)
                default:
                    secondary(L10n.t("Skip")) { Telemetry.shared.track("onboarding_import_skipped"); model.next() }
                    if !importer.browsers.isEmpty {
                        primary(L10n.t("Import")) { importer.run() }.disabled(!importer.canImport)
                    }
                }
            case .account:
                if account.phase == .signedIn {
                    primary(L10n.t("Continue")) { model.next() }
                } else {
                    secondary(L10n.t("Continue without syncing")) { model.next() }
                }
            case .ready:
                primary(L10n.t("Start Browsing"), icon: "arrow.forward") { model.finish() }
            }
        }
        .animation(Motion.anim(.easeOut(duration: 0.2)), value: importer.phase)
    }

    private func primary(_ title: String, icon: String? = nil, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Text(title)
                if let icon { Image(systemName: icon).font(.system(size: 12, weight: .semibold)) }
            }
        }
        .buttonStyle(BrandSolidButton())
        .keyboardShortcut(model.step == .account ? nil : .defaultAction)
    }

    private func secondary(_ title: String, _ action: @escaping () -> Void) -> some View {
        Button(title, action: action).buttonStyle(BrandGhostButton())
    }
}

private struct PressScale: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .opacity(enabled ? 1 : 0.45)
            .animation(Motion.anim(.spring(response: 0.25, dampingFraction: 0.7)), value: configuration.isPressed)
    }
}

/// Progress: one dot per step, the current one stretched into a pill.
private struct StepDots: View {
    let count: Int
    let index: Int

    var body: some View {
        HStack(spacing: 6) {
            ForEach(0..<count, id: \.self) { i in
                Capsule()
                    .fill(i == index ? Brand.fg : Brand.fg.opacity(i < index ? 0.5 : 0.16))
                    .frame(width: i == index ? 22 : 6, height: 6)
            }
        }
        .animation(Motion.anim(.spring(response: 0.45, dampingFraction: 0.8)), value: index)
        .accessibilityElement().accessibilityLabel(L10n.t("Step {index} of {count}", ["index": index + 1, "count": count]))
    }
}

/// Behind the glass: the site's dithered glows, rind green from the upper left and flesh from the lower right, which
/// shift a little with each step (cross-fading), over a faint ink wash so text reads on any desktop.
private struct Backdrop: View {
    let step: Int

    private func blobs(_ i: Int) -> [DitherField.Blob] {
        let t = CGFloat(i)
        return [
            .init(x: 0.12 + 0.05 * sin(t * 1.3), y: 0.05 + 0.04 * cos(t), r: 0.85, color: Brand.field, strength: 0.8),
            .init(x: 0.95 - 0.04 * cos(t * 0.9), y: 1.02 - 0.05 * sin(t * 1.1), r: 0.8, color: 0xC9583F, strength: 0.32),
            .init(x: 0.62 + 0.08 * sin(t * 0.7), y: -0.12, r: 0.42, color: 0x5F6863, strength: 0.18),
        ]
    }

    var body: some View {
        ZStack {
            LinearGradient(colors: [Brand.bg.opacity(0.1), Brand.bg.opacity(0.22)], startPoint: .top, endPoint: .bottom)
            DitherField(blobs: blobs(step), cell: 3)
                .id(step)
                .transition(.opacity)
                .opacity(0.55)
                .mask(LinearGradient(colors: [.black, .black.opacity(0.55), .black], startPoint: .top, endPoint: .bottom))
        }
        .animation(Motion.anim(.easeInOut(duration: 0.7)), value: step)
        .allowsHitTesting(false)
    }
}

private extension View {
    func glassCard(_ radius: CGFloat = 18) -> some View { brandCard(radius) }

    /// Fade and rise in after `delay`, once, when the step appears.
    func rise(_ delay: Double, shown: Bool) -> some View {
        opacity(shown ? 1 : 0)
            .offset(y: shown || A11y.reduceMotion ? 0 : 14)
            .animation(Motion.anim(.spring(response: 0.6, dampingFraction: 0.85).delay(delay)), value: shown)
    }
}

/// Titles shared by the steps.
private struct StepTitle: View {
    let title: String
    let subtitle: String
    let shown: Bool

    var body: some View {
        VStack(spacing: 10) {
            Text(title).display(46).foregroundStyle(Brand.fg)
                .multilineTextAlignment(.center)
                .rise(0, shown: shown)
            Text(subtitle).font(Brand.sans(14.5)).lineSpacing(3).foregroundStyle(Brand.fgSoft)
                .multilineTextAlignment(.center).frame(maxWidth: 560).fixedSize(horizontal: false, vertical: true)
                .rise(0.06, shown: shown)
        }
    }
}

// MARK: - Steps

private struct WelcomeStep: View {
    @State private var shown = false

    var body: some View {
        VStack(spacing: 26) {
            Spacer()
            ZStack {
                Circle().fill(Brand.flesh.opacity(0.32)).frame(width: 200, height: 200).blur(radius: 60)
                    .scaleEffect(shown ? 1 : 0.6)
                FloatingLogo()
                    .scaleEffect(shown ? 1 : 0.7)
                    .rotationEffect(.degrees(shown || A11y.reduceMotion ? 0 : -12))
            }
            .animation(Motion.anim(.spring(response: 0.9, dampingFraction: 0.65)), value: shown)
            VStack(spacing: 14) {
                (Text(L10n.t("Welcome to ")).display(76) + Text("Melon").display(76, italic: true).foregroundColor(Brand.flesh))
                    .foregroundStyle(Brand.fg)
                    .rise(0.15, shown: shown)
                Text(L10n.t("The browser built around your projects, on real Chromium."))
                    .font(Brand.sans(17)).foregroundStyle(Brand.fgSoft)
                    .rise(0.25, shown: shown)
            }
            HStack(spacing: 10) {
                chip("square.stack.3d.up.fill", L10n.t("Spaces"))
                chip("terminal.fill", L10n.t("Tools"))
                chip("sparkles", L10n.t("Agents"))
                chip("rectangle.split.2x1.fill", L10n.t("Split view"))
            }
            .rise(0.35, shown: shown)
            Spacer()
            Text(L10n.t("Setup takes about a minute.")).font(Brand.sans(12)).foregroundStyle(Brand.dim)
                .rise(0.45, shown: shown)
        }
        .padding(.bottom, 8)
        .onAppear { shown = true }
    }

    private func chip(_ icon: String, _ title: String) -> some View {
        HStack(spacing: 7) {
            Image(systemName: icon).font(.system(size: 11, weight: .semibold)).foregroundStyle(Brand.rind)
            Text(title).font(Brand.sans(12.5, .medium)).foregroundStyle(Brand.fgSoft)
        }
        .padding(.horizontal, 14).frame(height: 32)
        .background(Capsule().fill(Brand.glassHi))
        .overlay(Capsule().strokeBorder(Brand.line2, lineWidth: 0.75))
    }
}

private struct FloatingLogo: View {
    var body: some View {
        if A11y.reduceMotion {
            logo(0)
        } else {
            TimelineView(.animation(minimumInterval: 1 / 30)) { tl in logo(tl.date.timeIntervalSinceReferenceDate) }
        }
    }

    private func logo(_ t: Double) -> some View {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 128, height: 128)
            .shadow(color: .black.opacity(0.35), radius: 22, y: 12)
            .offset(y: CGFloat(sin(t * 1.3) * 5))
            .rotationEffect(.degrees(sin(t * 0.9) * 2.5))
    }
}

private struct TourStep: View {
    @State private var shown = false

    private let features: [(String, Color, String, String)] = [
        ("square.stack.3d.up.fill", Brand.flesh, L10n.t("Spaces"),
         L10n.t("Every project gets its own Space: tabs, color, background and profile, a swipe apart.")),
        ("terminal.fill", Brand.rind, L10n.t("Tools beside your tabs"),
         L10n.t("Terminal, editor, git and files open as tabs, right in the project's folder, local or over SSH.")),
        ("sparkles", Brand.cream, L10n.t("Agents that know your project"),
         L10n.t("Claude and Codex work in the Space's folder, with every change shown as it happens.")),
        ("rectangle.split.2x1.fill", Brand.rindLight, L10n.t("Split view, your way"),
         L10n.t("Put pages and tools side by side in any grid. Melon remembers each layout.")),
    ]

    var body: some View {
        VStack(spacing: 28) {
            StepTitle(title: L10n.t("Everything in its place"), subtitle: L10n.t("Melon keeps each project's pages and tools together, so switching work is one click."), shown: shown)
                .padding(.top, 18)
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 16), GridItem(.flexible(), spacing: 16)], spacing: 16) {
                ForEach(Array(features.enumerated()), id: \.offset) { i, f in
                    FeatureCard(icon: f.0, tint: f.1, title: f.2, text: f.3)
                        .rise(0.12 + Double(i) * 0.08, shown: shown)
                }
            }
            .frame(maxWidth: 720)
            Spacer()
        }
        .padding(.horizontal, 40)
        .onAppear { shown = true }
    }
}

/// An icon in a tinted, hairlined square: the brand's quieter take on a colored app tile.
private struct BrandTile: View {
    let icon: String
    let tint: Color
    let size: CGFloat
    var glow = false

    var body: some View {
        Image(systemName: icon).font(.system(size: size * 0.42, weight: .medium)).foregroundStyle(tint)
            .frame(width: size, height: size)
            .background(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).fill(tint.opacity(glow ? 0.2 : 0.13)))
            .overlay(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).strokeBorder(tint.opacity(0.3), lineWidth: 0.75))
            .shadow(color: tint.opacity(glow ? 0.35 : 0), radius: 12)
            .animation(Motion.anim(.easeOut(duration: 0.2)), value: glow)
    }
}

private struct FeatureCard: View {
    let icon: String
    let tint: Color
    let title: String
    let text: String
    @State private var hover = false

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            BrandTile(icon: icon, tint: tint, size: 42, glow: hover)
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(Brand.sans(15, .semibold)).foregroundStyle(Brand.fg)
                Text(text).font(Brand.sans(12.5)).foregroundStyle(Brand.muted).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(18)
        .frame(maxWidth: .infinity, minHeight: 118, alignment: .topLeading)
        .glassCard()
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(tint.opacity(hover ? 0.35 : 0), lineWidth: 0.75))
        .onHover { hover = $0 }
        .animation(Motion.anim(.spring(response: 0.35, dampingFraction: 0.75)), value: hover)
    }
}

private struct TermsStep: View {
    @Binding var agreed: Bool
    @State private var shown = false

    var body: some View {
        VStack(spacing: 26) {
            StepTitle(title: L10n.t("Before we begin"), subtitle: L10n.t("Melon is free and open source. A few things to know about your data."), shown: shown)
                .padding(.top, 18)
            VStack(alignment: .leading, spacing: 16) {
                point("internaldrive.fill", L10n.t("Your browsing stays here"),
                      L10n.t("History, tabs, passwords and cookies are kept on this device, encrypted with your keychain."))
                point("arrow.triangle.2.circlepath", L10n.t("Sync only if you sign in"),
                      L10n.t("Signing in keeps Spaces and tabs in sync across your devices. You can use Melon without an account."))
                point("hand.raised.fill", L10n.t("You choose what's shared"),
                      L10n.t("Melon checks melon.surf for updates and announcements. Statistics and crash reports are off unless you turn them on."))
            }
            .padding(22)
            .frame(maxWidth: 600)
            .glassCard()
            .rise(0.12, shown: shown)
            VStack(spacing: 12) {
                Toggle(isOn: $agreed.animation(Motion.anim(.easeOut(duration: 0.15)))) {
                    Text(L10n.t("I agree to the Terms of Service and the Privacy Policy")).font(Brand.sans(13.5, .medium))
                        .foregroundStyle(Brand.fg)
                }
                .toggleStyle(.checkbox)
                HStack(spacing: 18) {
                    link(L10n.t("Terms of Service"), "https://melon.surf/terms")
                    link(L10n.t("Privacy Policy"), "https://melon.surf/privacy")
                }
            }
            .rise(0.2, shown: shown)
            Spacer()
        }
        .padding(.horizontal, 40)
        .onAppear { shown = true }
    }

    private func point(_ icon: String, _ title: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon).font(.system(size: 14, weight: .semibold)).foregroundStyle(Brand.rind)
                .frame(width: 30, height: 30).background(Circle().fill(Brand.rind.opacity(0.12)))
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(Brand.sans(14, .semibold)).foregroundStyle(Brand.fg)
                Text(text).font(Brand.sans(12.5)).foregroundStyle(Brand.muted).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func link(_ title: String, _ url: String) -> some View {
        Button {
            if let u = URL(string: url) { NSWorkspace.shared.open(u) }
        } label: {
            HStack(spacing: 4) { Text(title); Image(systemName: "arrow.up.right").font(.system(size: 9, weight: .bold)) }
                .font(.system(size: 12, weight: .medium)).foregroundStyle(Brand.flesh)   // links take the site's accent
        }
        .buttonStyle(.plain)
    }
}

private struct PrivacyStep: View {
    @ObservedObject var telemetry = Telemetry.shared
    @ObservedObject var diagnostics = Diagnostics.shared
    @State private var shown = false

    var body: some View {
        VStack(spacing: 26) {
            StepTitle(title: L10n.t("Help make Melon better"), subtitle: L10n.t("Both are off unless you turn them on, and you can change them anytime in Settings ▸ Privacy."), shown: shown)
                .padding(.top, 18)
            VStack(spacing: 14) {
                if telemetry.available {
                    choice(icon: "chart.bar.xaxis", tint: Brand.rindLight, title: L10n.t("Share anonymous usage statistics"),
                           text: L10n.t("Which features are used, which settings change, how many things were imported, and the app and system versions. Tied to a random id, not your account."),
                           never: L10n.t("Never the pages you visit, what you search, your tabs, files or passwords."),
                           isOn: $telemetry.enabled)
                        .rise(0.12, shown: shown)
                }
                if diagnostics.canSend {
                    choice(icon: "ladybug.fill", tint: Brand.cream, title: L10n.t("Send crash reports automatically"),
                           text: L10n.t("When Melon crashes, a report says what crashed, in which part of Melon, and your Melon and system versions."),
                           never: nil, isOn: $diagnostics.autoSend)
                        .rise(0.2, shown: shown)
                }
            }
            .frame(maxWidth: 640)
            Spacer()
        }
        .padding(.horizontal, 40)
        .onAppear { shown = true }
    }

    private func choice(icon: String, tint: Color, title: String, text: String, never: String?, isOn: Binding<Bool>) -> some View {
        HStack(alignment: .top, spacing: 16) {
            BrandTile(icon: icon, tint: tint, size: 40, glow: isOn.wrappedValue)
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(Brand.sans(15, .semibold)).foregroundStyle(Brand.fg)
                Text(text).font(Brand.sans(12.5)).foregroundStyle(Brand.fgSoft).fixedSize(horizontal: false, vertical: true)
                if let never {
                    Label(never, systemImage: "eye.slash").font(Brand.sans(12, .medium)).foregroundStyle(Brand.rindLight)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 8)
            Toggle("", isOn: isOn.animation(Motion.anim(.spring(response: 0.3)))).labelsHidden().toggleStyle(.switch).tint(Brand.rind)
                .accessibilityLabel(title)
        }
        .padding(20)
        .glassCard()
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(tint.opacity(isOn.wrappedValue ? 0.45 : 0), lineWidth: 1))
    }
}

private struct ImportStep: View {
    @ObservedObject var vm: ImportViewModel
    @State private var shown = false

    var body: some View {
        VStack(spacing: 22) {
            StepTitle(title: vm.phase == .done ? L10n.t("Welcome home") : L10n.t("Bring your things over"),
                      subtitle: vm.phase == .done ? L10n.t("Your tabs, history and the rest are in Melon now.")
                        : L10n.t("Melon found these browsers. Choose one and what to bring; it all stays on this device."),
                      shown: shown)
                .padding(.top, 10)
            ScrollView {
                ImportPanel(vm: vm, onGlass: true)
                    .environment(\.dialogPalette, .brandLight)   // the guide is light
                    .padding(18)
                    .glassCard()
                    .padding(.horizontal, 4).padding(.bottom, 6)
            }
            .frame(maxWidth: 640)
            .rise(0.12, shown: shown)
        }
        .padding(.horizontal, 40)
        .onAppear { shown = true }
    }
}

private struct AccountStep: View {
    @ObservedObject var account = CloudAccount.shared
    @State private var shown = false

    var body: some View {
        VStack(spacing: 26) {
            ZStack {
                ForEach(0..<3) { i in
                    Image(systemName: ["laptopcomputer", "desktopcomputer", "macbook"][i])
                        .font(.system(size: 30, weight: .light)).foregroundStyle(Brand.fgSoft)
                        .offset(x: CGFloat(i - 1) * 64, y: i == 1 ? -8 : 6)
                        .opacity(shown ? 1 : 0)
                        .animation(Motion.anim(.spring(response: 0.6, dampingFraction: 0.75).delay(Double(i) * 0.08)), value: shown)
                }
                Image(systemName: "arrow.triangle.2.circlepath").font(.system(size: 15, weight: .bold))
                    .foregroundStyle(Brand.rind).offset(y: 40)
                    .rotationEffect(.degrees(account.phase == .signedIn ? 360 : 0))
                    .animation(Motion.anim(.easeInOut(duration: 0.8)), value: account.phase)
            }
            .frame(height: 90)
            .padding(.top, 8)
            StepTitle(title: account.phase == .signedIn ? L10n.t("You're signed in") : L10n.t("Your Spaces, everywhere"),
                      subtitle: account.phase == .signedIn ? L10n.t("Spaces and tabs now sync with your other devices.")
                        : L10n.t("Sign in to keep Spaces, folders, pinned and open tabs in sync across your devices. No password: we email you a code."),
                      shown: shown)
            Group {
                if account.phase == .signedIn {
                    HStack(spacing: 12) {
                        Image(systemName: "checkmark.circle.fill").font(.system(size: 22)).foregroundStyle(Brand.rind)
                        Text(account.email ?? "").font(Brand.sans(14, .semibold)).foregroundStyle(Brand.fg)
                    }
                    .padding(.horizontal, 22).padding(.vertical, 14)
                    .glassCard()
                    .transition(.scale.combined(with: .opacity))
                } else {
                    AccountSignInForm(onGlass: true)
                        .environment(\.dialogPalette, .brandLight)
                        .padding(20)
                        .frame(width: 520)
                        .glassCard()
                }
            }
            .rise(0.15, shown: shown)
            .animation(Motion.anim(.spring(response: 0.45, dampingFraction: 0.8)), value: account.phase)
            Spacer()
        }
        .padding(.horizontal, 40)
        .onAppear { shown = true }
    }
}

private struct ReadyStep: View {
    @ObservedObject var model: OnboardingModel
    @ObservedObject var importer: ImportViewModel
    @State private var shown = false

    init(model: OnboardingModel) {
        self.model = model
        self.importer = model.importer
    }

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            ZStack {
                ForEach(0..<10) { i in
                    Circle().fill([Brand.rind, Brand.flesh, Brand.cream][i % 3])
                        .frame(width: 8, height: 8)
                        .offset(x: shown ? cos(Double(i) / 10 * 2 * .pi) * 92 : 0, y: shown ? sin(Double(i) / 10 * 2 * .pi) * 92 : 0)
                        .opacity(shown ? 0 : 1)
                        .animation(Motion.anim(.easeOut(duration: 1.1).delay(0.15)), value: shown)
                }
                Circle().fill(Brand.rind.opacity(0.35)).frame(width: 150, height: 150).blur(radius: 40)
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 104, height: 104)
                    .shadow(color: .black.opacity(0.35), radius: 18, y: 10)
                    .scaleEffect(shown ? 1 : 0.5)
                    .animation(Motion.anim(.spring(response: 0.6, dampingFraction: 0.55)), value: shown)
            }
            StepTitle(title: L10n.t("You're all set"), subtitle: summary, shown: shown)
            HStack(spacing: 10) {
                if model.defaultBrowserSet {
                    Label(L10n.t("Melon is your default browser"), systemImage: "checkmark.circle.fill")
                        .font(.system(size: 13, weight: .medium)).foregroundStyle(Brand.rindLight)
                        .padding(.horizontal, 16).padding(.vertical, 10).glassCard(20)
                } else {
                    Button {
                        DefaultBrowser.makeMelon { ok in model.defaultBrowserSet = ok || DefaultBrowser.isMelon }
                    } label: {
                        Label(L10n.t("Make Melon my default browser"), systemImage: "link")
                            .font(.system(size: 13, weight: .medium)).foregroundStyle(Brand.fg)
                            .padding(.horizontal, 16).padding(.vertical, 10).glassCard(20)
                    }
                    .buttonStyle(PressScale())
                }
            }
            .rise(0.25, shown: shown)
            Spacer()
        }
        .padding(.horizontal, 40)
        .onAppear { shown = true }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            model.defaultBrowserSet = DefaultBrowser.isMelon
        }
    }

    private var summary: String {
        var parts: [String] = []
        if importer.phase == .done, let s = importer.source {
            parts.append(L10n.t("Your things from {title} are here.", ["title": s.title]))
        }
        if CloudAccount.shared.phase == .signedIn { parts.append(L10n.t("Sync is on.")) }
        parts.append(L10n.t("Right-click a Space in the sidebar to give it a name, color and folder."))
        return parts.joined(separator: " ")
    }
}
