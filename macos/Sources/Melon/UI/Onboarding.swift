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
        appearance = NSAppearance(named: .darkAqua)
        title = "Welcome to Melon"
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    func setContent(_ view: some View) {
        let frame = NSRect(origin: .zero, size: self.frame.size)
        let blur = NSVisualEffectView(frame: frame)
        blur.material = .hudWindow
        blur.blendingMode = .behindWindow
        blur.state = .active
        blur.wantsLayer = true
        blur.layer?.cornerRadius = 24
        blur.layer?.cornerCurve = .continuous
        blur.layer?.masksToBounds = true
        blur.autoresizingMask = [.width, .height]
        let host = NSHostingView(rootView: view.environment(\.colorScheme, .dark))
        host.frame = frame
        host.autoresizingMask = [.width, .height]
        blur.addSubview(host)
        contentView = blur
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
            Aurora()
            Color.black.opacity(0.28)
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
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 22, height: 22)
                Text("Melon").font(.system(size: 14, weight: .semibold)).foregroundStyle(.white.opacity(0.9))
            }
            .opacity(model.step == .welcome ? 0 : 1)
            Spacer()
            StepDots(count: model.steps.count, index: model.index)
            Spacer()
            HStack(spacing: 8) {   // balances the logo so the dots stay centred
                Color.clear.frame(width: 22, height: 22)
                Text("Melon").font(.system(size: 14, weight: .semibold)).hidden()
            }
        }
        .padding(.horizontal, 26).padding(.top, 22).frame(height: 56)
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
                    Label("Back", systemImage: "chevron.left").font(.system(size: 13, weight: .medium))
                }
                .buttonStyle(.plain).foregroundStyle(.white.opacity(0.65))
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
                primary("Get Started", icon: "arrow.right") { model.next() }
            case .tour, .privacy:
                primary("Continue") { model.next() }
            case .terms:
                primary("Agree and Continue") { model.next() }.disabled(!model.agreed)
            case .importing:
                switch importer.phase {
                case .done: primary("Continue") { model.next() }
                case .running: primary("Importing…") {}.disabled(true)
                default:
                    secondary("Skip") { Telemetry.shared.track("onboarding_import_skipped"); model.next() }
                    if !importer.browsers.isEmpty {
                        primary("Import") { importer.run() }.disabled(!importer.canImport)
                    }
                }
            case .account:
                if account.phase == .signedIn {
                    primary("Continue") { model.next() }
                } else {
                    secondary("Continue without syncing") { model.next() }
                }
            case .ready:
                primary("Start Browsing", icon: "arrow.right") { model.finish() }
            }
        }
        .animation(Motion.anim(.easeOut(duration: 0.2)), value: importer.phase)
    }

    private func primary(_ title: String, icon: String? = nil, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Text(title)
                if let icon { Image(systemName: icon).font(.system(size: 12, weight: .bold)) }
            }
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(Color.black.opacity(0.85))
            .padding(.horizontal, 22).padding(.vertical, 11)
            .background(Capsule().fill(Color.white))
            .shadow(color: Color(hex: 0x6FD3A8).opacity(0.35), radius: 14, y: 4)
            .contentShape(Capsule())
        }
        .buttonStyle(PressScale())
        .keyboardShortcut(model.step == .account ? nil : .defaultAction)
    }

    private func secondary(_ title: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.system(size: 13.5, weight: .medium)).foregroundStyle(.white.opacity(0.85))
                .padding(.horizontal, 18).padding(.vertical, 10)
                .background(Capsule().fill(Color.white.opacity(0.1)))
                .overlay(Capsule().stroke(Color.white.opacity(0.14)))
                .contentShape(Capsule())
        }
        .buttonStyle(PressScale())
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
                    .fill(i == index ? Color.white : Color.white.opacity(i < index ? 0.55 : 0.2))
                    .frame(width: i == index ? 22 : 6, height: 6)
            }
        }
        .animation(Motion.anim(.spring(response: 0.45, dampingFraction: 0.8)), value: index)
        .accessibilityElement().accessibilityLabel("Step \(index + 1) of \(count)")
    }
}

/// Slow drifting color behind the glass: Melon's green, pink and amber.
private struct Aurora: View {
    var body: some View {
        if A11y.reduceMotion {
            blobs(0)
        } else {
            TimelineView(.animation(minimumInterval: 1 / 30)) { tl in
                blobs(tl.date.timeIntervalSinceReferenceDate)
            }
        }
    }

    private func blobs(_ t: Double) -> some View {
        GeometryReader { geo in
            let w = geo.size.width, h = geo.size.height
            ZStack {
                blob(Color(hex: 0x3FBF8A), size: 520, x: w * (0.22 + 0.06 * sin(t / 7)), y: h * (0.28 + 0.08 * cos(t / 9)))
                blob(Color(hex: 0xFF6F91), size: 480, x: w * (0.8 + 0.05 * cos(t / 8)), y: h * (0.72 + 0.07 * sin(t / 6)))
                blob(Color(hex: 0xFFB45E), size: 360, x: w * (0.62 + 0.08 * sin(t / 10)), y: h * (0.18 + 0.06 * sin(t / 7)))
                blob(Color(hex: 0x6C7BFF), size: 340, x: w * (0.18 + 0.05 * cos(t / 11)), y: h * (0.85 + 0.05 * cos(t / 8)))
            }
        }
        .blur(radius: 90)
        .opacity(0.55)
        .allowsHitTesting(false)
    }

    private func blob(_ c: Color, size: CGFloat, x: CGFloat, y: CGFloat) -> some View {
        Circle().fill(c).frame(width: size, height: size).position(x: x, y: y)
    }
}

/// A frosted card: Liquid Glass where the system has it, a thin material otherwise.
private struct GlassCard: ViewModifier {
    var radius: CGFloat = 18
    func body(content: Content) -> some View {
        if #available(macOS 26.0, *) {
            content.glassEffect(.regular, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        } else {
            content
                .background(RoundedRectangle(cornerRadius: radius, style: .continuous).fill(.ultraThinMaterial))
                .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).stroke(Color.white.opacity(0.12)))
        }
    }
}

private extension View {
    func glassCard(_ radius: CGFloat = 18) -> some View { modifier(GlassCard(radius: radius)) }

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
            Text(title).font(.system(size: 30, weight: .bold, design: .rounded)).foregroundStyle(.white)
                .multilineTextAlignment(.center)
                .rise(0, shown: shown)
            Text(subtitle).font(.system(size: 14)).foregroundStyle(.white.opacity(0.7))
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
                Circle().fill(Color(hex: 0xFF6F91).opacity(0.45)).frame(width: 190, height: 190).blur(radius: 50)
                    .scaleEffect(shown ? 1 : 0.6)
                FloatingLogo()
                    .scaleEffect(shown ? 1 : 0.7)
                    .rotationEffect(.degrees(shown || A11y.reduceMotion ? 0 : -12))
            }
            .animation(Motion.anim(.spring(response: 0.9, dampingFraction: 0.65)), value: shown)
            VStack(spacing: 12) {
                Text("Welcome to Melon").font(.system(size: 44, weight: .bold, design: .rounded)).foregroundStyle(.white)
                    .rise(0.15, shown: shown)
                Text("The browser built around your projects, on real Chromium.")
                    .font(.system(size: 16)).foregroundStyle(.white.opacity(0.72))
                    .rise(0.25, shown: shown)
            }
            HStack(spacing: 18) {
                chip("square.stack.3d.up.fill", "Spaces")
                chip("terminal.fill", "Tools")
                chip("sparkles", "Agents")
                chip("rectangle.split.2x1.fill", "Split view")
            }
            .rise(0.35, shown: shown)
            Spacer()
            Text("Setup takes about a minute.").font(.system(size: 12)).foregroundStyle(.white.opacity(0.45))
                .rise(0.45, shown: shown)
        }
        .padding(.bottom, 8)
        .onAppear { shown = true }
    }

    private func chip(_ icon: String, _ title: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 11, weight: .semibold))
            Text(title).font(.system(size: 12, weight: .medium))
        }
        .foregroundStyle(.white.opacity(0.85))
        .padding(.horizontal, 12).padding(.vertical, 7)
        .glassCard(20)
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
        ("square.stack.3d.up.fill", Color(hex: 0xFF8FAB), "Spaces",
         "Every project gets its own Space: tabs, color, background and profile, a swipe apart."),
        ("terminal.fill", Color(hex: 0x6FD3A8), "Tools beside your tabs",
         "Terminal, editor, git and files open as tabs, right in the project's folder, local or over SSH."),
        ("sparkles", Color(hex: 0xFFC46B), "Agents that know your project",
         "Claude and Codex work in the Space's folder, with every change shown as it happens."),
        ("rectangle.split.2x1.fill", Color(hex: 0x8EA2FF), "Split view, your way",
         "Put pages and tools side by side in any grid. Melon remembers each layout."),
    ]

    var body: some View {
        VStack(spacing: 28) {
            StepTitle(title: "Everything in its place", subtitle: "Melon keeps each project's pages and tools together, so switching work is one click.", shown: shown)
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

private struct FeatureCard: View {
    let icon: String
    let tint: Color
    let title: String
    let text: String
    @State private var hover = false

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon).font(.system(size: 18, weight: .semibold)).foregroundStyle(Color.black.opacity(0.75))
                .frame(width: 42, height: 42)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(tint))
                .shadow(color: tint.opacity(0.5), radius: hover ? 14 : 8, y: 4)
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
                Text(text).font(.system(size: 12.5)).foregroundStyle(.white.opacity(0.68)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(18)
        .frame(maxWidth: .infinity, minHeight: 118, alignment: .topLeading)
        .glassCard()
        .scaleEffect(hover ? 1.02 : 1)
        .onHover { hover = $0 }
        .animation(Motion.anim(.spring(response: 0.35, dampingFraction: 0.75)), value: hover)
    }
}

private struct TermsStep: View {
    @Binding var agreed: Bool
    @State private var shown = false

    var body: some View {
        VStack(spacing: 26) {
            StepTitle(title: "Before we begin", subtitle: "Melon is free and open source. A few things to know about your data.", shown: shown)
                .padding(.top, 18)
            VStack(alignment: .leading, spacing: 16) {
                point("internaldrive.fill", "Your browsing stays here",
                      "History, tabs, passwords and cookies are kept on this device, encrypted with your keychain.")
                point("arrow.triangle.2.circlepath", "Sync only if you sign in",
                      "Signing in keeps Spaces and tabs in sync across your devices. You can use Melon without an account.")
                point("hand.raised.fill", "You choose what's shared",
                      "Melon checks melon.surf for updates and announcements. Statistics and crash reports are off unless you turn them on.")
            }
            .padding(22)
            .frame(maxWidth: 600)
            .glassCard()
            .rise(0.12, shown: shown)
            VStack(spacing: 12) {
                Toggle(isOn: $agreed.animation(Motion.anim(.easeOut(duration: 0.15)))) {
                    Text("I agree to the Terms of Service and the Privacy Policy").font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(.white)
                }
                .toggleStyle(.checkbox)
                HStack(spacing: 18) {
                    link("Terms of Service", "https://melon.surf/terms")
                    link("Privacy Policy", "https://melon.surf/privacy")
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
            Image(systemName: icon).font(.system(size: 14, weight: .semibold)).foregroundStyle(Color(hex: 0x6FD3A8))
                .frame(width: 30, height: 30).background(Circle().fill(Color.white.opacity(0.08)))
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
                Text(text).font(.system(size: 12.5)).foregroundStyle(.white.opacity(0.68)).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func link(_ title: String, _ url: String) -> some View {
        Button {
            if let u = URL(string: url) { NSWorkspace.shared.open(u) }
        } label: {
            HStack(spacing: 4) { Text(title); Image(systemName: "arrow.up.right").font(.system(size: 9, weight: .bold)) }
                .font(.system(size: 12, weight: .medium)).foregroundStyle(Color(hex: 0x8FE3BF))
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
            StepTitle(title: "Help make Melon better", subtitle: "Both are off unless you turn them on, and you can change them anytime in Settings ▸ Privacy.", shown: shown)
                .padding(.top, 18)
            VStack(spacing: 14) {
                if telemetry.available {
                    choice(icon: "chart.bar.xaxis", tint: Color(hex: 0x8EA2FF), title: "Share anonymous usage statistics",
                           text: "Which features are used, which settings change, how many things were imported, and the app and system versions. Tied to a random id, not your account.",
                           never: "Never the pages you visit, what you search, your tabs, files or passwords.",
                           isOn: $telemetry.enabled)
                        .rise(0.12, shown: shown)
                }
                if diagnostics.canSend {
                    choice(icon: "ladybug.fill", tint: Color(hex: 0xFFC46B), title: "Send crash reports automatically",
                           text: "When Melon crashes, a report says what crashed, in which part of Melon, and your Melon and system versions.",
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
            Image(systemName: icon).font(.system(size: 17, weight: .semibold)).foregroundStyle(Color.black.opacity(0.75))
                .frame(width: 40, height: 40).background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(tint))
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
                Text(text).font(.system(size: 12.5)).foregroundStyle(.white.opacity(0.7)).fixedSize(horizontal: false, vertical: true)
                if let never {
                    Label(never, systemImage: "eye.slash").font(.system(size: 12, weight: .medium)).foregroundStyle(Color(hex: 0x8FE3BF))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 8)
            Toggle("", isOn: isOn.animation(Motion.anim(.spring(response: 0.3)))).labelsHidden().toggleStyle(.switch)
                .accessibilityLabel(title)
        }
        .padding(20)
        .glassCard()
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(tint.opacity(isOn.wrappedValue ? 0.6 : 0), lineWidth: 1.5))
    }
}

private struct ImportStep: View {
    @ObservedObject var vm: ImportViewModel
    @State private var shown = false

    var body: some View {
        VStack(spacing: 22) {
            StepTitle(title: vm.phase == .done ? "Welcome home" : "Bring your things over",
                      subtitle: vm.phase == .done ? "Your bookmarks, history and the rest are in Melon now."
                        : "Melon found these browsers. Choose one and what to bring; it all stays on this device.",
                      shown: shown)
                .padding(.top, 10)
            ScrollView {
                ImportPanel(vm: vm, onGlass: true)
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
                        .font(.system(size: 30, weight: .light)).foregroundStyle(.white.opacity(0.85))
                        .offset(x: CGFloat(i - 1) * 64, y: i == 1 ? -8 : 6)
                        .opacity(shown ? 1 : 0)
                        .animation(Motion.anim(.spring(response: 0.6, dampingFraction: 0.75).delay(Double(i) * 0.08)), value: shown)
                }
                Image(systemName: "arrow.triangle.2.circlepath").font(.system(size: 15, weight: .bold))
                    .foregroundStyle(Color(hex: 0x6FD3A8)).offset(y: 40)
                    .rotationEffect(.degrees(account.phase == .signedIn ? 360 : 0))
                    .animation(Motion.anim(.easeInOut(duration: 0.8)), value: account.phase)
            }
            .frame(height: 90)
            .padding(.top, 8)
            StepTitle(title: account.phase == .signedIn ? "You're signed in" : "Your Spaces, everywhere",
                      subtitle: account.phase == .signedIn ? "Spaces and tabs now sync with your other devices."
                        : "Sign in to keep Spaces, folders, pinned and open tabs in sync across your devices. No password: we email you a code.",
                      shown: shown)
            Group {
                if account.phase == .signedIn {
                    HStack(spacing: 12) {
                        Image(systemName: "checkmark.circle.fill").font(.system(size: 22)).foregroundStyle(Color(hex: 0x6FD3A8))
                        Text(account.email ?? "").font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
                    }
                    .padding(.horizontal, 22).padding(.vertical, 14)
                    .glassCard()
                    .transition(.scale.combined(with: .opacity))
                } else {
                    AccountSignInForm(onGlass: true)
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
                    Circle().fill([Color(hex: 0x6FD3A8), Color(hex: 0xFF8FAB), Color(hex: 0xFFC46B)][i % 3])
                        .frame(width: 8, height: 8)
                        .offset(x: shown ? cos(Double(i) / 10 * 2 * .pi) * 92 : 0, y: shown ? sin(Double(i) / 10 * 2 * .pi) * 92 : 0)
                        .opacity(shown ? 0 : 1)
                        .animation(Motion.anim(.easeOut(duration: 1.1).delay(0.15)), value: shown)
                }
                Circle().fill(Color(hex: 0x6FD3A8).opacity(0.35)).frame(width: 150, height: 150).blur(radius: 40)
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 104, height: 104)
                    .shadow(color: .black.opacity(0.35), radius: 18, y: 10)
                    .scaleEffect(shown ? 1 : 0.5)
                    .animation(Motion.anim(.spring(response: 0.6, dampingFraction: 0.55)), value: shown)
            }
            StepTitle(title: "You're all set", subtitle: summary, shown: shown)
            HStack(spacing: 10) {
                if model.defaultBrowserSet {
                    Label("Melon is your default browser", systemImage: "checkmark.circle.fill")
                        .font(.system(size: 13, weight: .medium)).foregroundStyle(Color(hex: 0x8FE3BF))
                        .padding(.horizontal, 16).padding(.vertical, 10).glassCard(20)
                } else {
                    Button {
                        DefaultBrowser.makeMelon { ok in model.defaultBrowserSet = ok || DefaultBrowser.isMelon }
                    } label: {
                        Label("Make Melon my default browser", systemImage: "link")
                            .font(.system(size: 13, weight: .medium)).foregroundStyle(.white)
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
            parts.append("Your things from \(s.title) are here.")
        }
        if CloudAccount.shared.phase == .signedIn { parts.append("Sync is on.") }
        parts.append("Right-click a Space in the sidebar to give it a name, color and folder.")
        return parts.joined(separator: " ")
    }
}
