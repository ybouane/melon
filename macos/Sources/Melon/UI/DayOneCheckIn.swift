import AppKit
import SwiftUI

/// A day after Melon was first opened, once: offers to make it the default browser (when it isn't yet) and asks what
/// would make it better (filed with Melon Cloud like Help ▸ Send Feedback). Shown only while the person is in a browser
/// window, never over the first-run guide, and never again after it has been seen, whatever they chose.
@MainActor
final class DayOneCheckIn: NSObject, NSWindowDelegate {
    static let shared = DayOneCheckIn()

    private let firstSeenKey = "checkin.firstSeenAt"
    private let shownKey = "checkin.dayOneShown"
    /// How long after the first launch it comes up (`MELON_CHECKIN_AFTER_S` shortens it for tests).
    private var delay: TimeInterval {
        ProcessInfo.processInfo.environment["MELON_CHECKIN_AFTER_S"].flatMap(TimeInterval.init) ?? 24 * 3600
    }
    private var timer: Timer?
    private var window: NSWindow?

    /// At launch: note the first launch (an update counts its first launch from now), then look whenever Melon comes
    /// to the front and every few minutes while it's in use.
    func start() {
        let d = AppDefaults.store
        if d.object(forKey: firstSeenKey) == nil { d.set(Date().timeIntervalSince1970, forKey: firstSeenKey) }
        if CommandLine.arguments.contains("--melon-test-checkin") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { self.present() }
            return
        }
        guard !d.bool(forKey: shownKey), !CommandLine.arguments.contains("--melon-shot") else { return }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.check(after: 3) }
        }
        timer = Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.check(after: 0) }
        }
        check(after: 10)
    }

    private func check(after seconds: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self, self.due, self.window == nil else { return }
            self.present()
        }
    }

    private var due: Bool {
        let d = AppDefaults.store
        guard !d.bool(forKey: shownKey) else { return false }
        let first = d.double(forKey: firstSeenKey)
        guard first > 0, Date().timeIntervalSince1970 - first >= delay else { return false }
        // Only while they're in a browser window: not over the guide, a sheet, another dialog, or full-screen video.
        guard NSApp.isActive, !Onboarding.isActive, NSApp.modalWindow == nil,
              let key = NSApp.keyWindow, let wc = key.windowController as? MainWindowController,
              key.attachedSheet == nil, !wc.isPrivate, !key.styleMask.contains(.fullScreen) else { return false }
        return true
    }

    func present() {
        guard window == nil else { window?.makeKeyAndOrderFront(nil); return }
        AppDefaults.store.set(true, forKey: shownKey)
        timer?.invalidate(); timer = nil
        let model = CheckInModel()
        Telemetry.shared.track("checkin_shown", ["is_default": model.wasDefault])
        let size = CheckInView.size(showsDefault: !model.wasDefault)
        let win = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                           styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        win.title = t("A day with Melon")
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = true
        win.appearance = NSAppearance(named: .darkAqua)
        win.backgroundColor = NSColor(DialogTheme.bg)
        win.isReleasedWhenClosed = false
        win.contentView = NSHostingView(rootView: CheckInView(model: model, close: { [weak win] in win?.close() }))
        win.delegate = self
        // Over the browser window it was opened from.
        if let parent = NSApp.keyWindow ?? NSApp.mainWindow {
            let f = parent.frame
            win.setFrameOrigin(NSPoint(x: f.midX - size.width / 2, y: f.midY - size.height / 2 + 40))
        } else {
            win.center()
        }
        window = win
        win.makeKeyAndOrderFront(nil)
    }

    func windowWillClose(_ notification: Notification) { window = nil }
}

@MainActor
final class CheckInModel: ObservableObject {
    /// Melon was already the default when this came up: the card isn't shown.
    let wasDefault = DefaultBrowser.isMelon
    let otherBrowser = DefaultBrowser.currentName
    @Published var isDefault = DefaultBrowser.isMelon
    @Published var asking = false
    @Published var comment = ""
    @Published var email = CloudAccount.shared.email ?? ""
    @Published var sending = false
    @Published var sent = false
    @Published var error: String?

    var hasComment: Bool { !comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    func makeDefault() {
        asking = true
        DefaultBrowser.makeMelon { [weak self] ok in
            guard let self else { return }
            self.asking = false
            withAnimation(.easeOut(duration: 0.2)) { self.isDefault = ok || DefaultBrowser.isMelon }
        }
    }

    func send() {
        guard hasComment, !sending else { return }
        sending = true; error = nil
        Task {
            do {
                _ = try await Diagnostics.shared.submitFeedback(
                    kind: "feedback", comment: "[After a day with Melon] " + comment,
                    email: email.trimmingCharacters(in: .whitespaces), screenshot: nil, includeLog: false)
                Telemetry.shared.track("checkin_feedback_sent")
                withAnimation(.spring(response: 0.4, dampingFraction: 0.85)) { sent = true }
            } catch {
                self.error = error.localizedDescription
            }
            sending = false
        }
    }

    /// Refresh after the person comes back from macOS's confirmation.
    func refresh() { if !isDefault { isDefault = DefaultBrowser.isMelon } }
}

private struct CheckInView: View {
    static func size(showsDefault: Bool) -> CGSize { CGSize(width: 500, height: showsDefault ? 530 : 420) }

    @ObservedObject var model: CheckInModel
    var close: () -> Void
    @FocusState private var focus: Bool

    var body: some View {
        ZStack {
            DialogTheme.bg
            if model.sent { thanks.transition(.opacity.combined(with: .scale(scale: 0.96))) } else { form }
        }
        .frame(width: Self.size(showsDefault: !model.wasDefault).width, height: Self.size(showsDefault: !model.wasDefault).height)
        .foregroundStyle(DialogTheme.text)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in model.refresh() }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(.top, 34).padding(.bottom, 22)
            VStack(alignment: .leading, spacing: 18) {
                if !model.wasDefault { defaultCard }
                feedback
            }
            Spacer(minLength: 12)
            footer
        }
        .padding(.horizontal, 26).padding(.bottom, 22)
    }

    private var header: some View {
        HStack(spacing: 14) {
            Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 52, height: 52)
            VStack(alignment: .leading, spacing: 3) {
                Text(t("A day with Melon")).font(.system(size: 18, weight: .semibold))
                Text(model.wasDefault ? t("Thanks for making it your browser. One quick question, if you have a moment.")
                                      : t("Thanks for trying it. Two quick things, both optional."))
                    .font(.system(size: 12.5)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var defaultCard: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill((model.isDefault ? DialogTheme.accent : Color.white).opacity(model.isDefault ? 0.16 : 0.07))
                Image(systemName: model.isDefault ? "checkmark" : "link").font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(model.isDefault ? DialogTheme.accent : DialogTheme.secondary)
            }
            .frame(width: 34, height: 34)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.isDefault ? t("Melon is your default browser") : t("Make Melon your default browser"))
                    .font(.system(size: 13, weight: .semibold))
                Text(model.isDefault ? t("Links from Mail, Messages and other apps open in Melon.")
                     : t("Links from Mail, Messages and other apps open in {otherBrowser} now. macOS asks you to confirm.", ["otherBrowser": model.otherBrowser ?? t("another browser")]))
                    .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if !model.isDefault {
                Button(model.asking ? t("Waiting…") : t("Make Default")) { model.makeDefault() }
                    .buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent)).disabled(model.asking)
            }
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(DialogTheme.stroke))
    }

    private var feedback: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(t("WHAT WOULD MAKE MELON BETTER?")).font(.system(size: 10.5, weight: .bold)).tracking(0.7)
                .foregroundStyle(DialogTheme.label).padding(.leading, 2)
            ZStack(alignment: .topLeading) {
                if model.comment.isEmpty {
                    Text(t("What you like, what gets in your way, what you miss from your old browser…"))
                        .font(.system(size: 13)).foregroundStyle(DialogTheme.label)
                        .padding(.horizontal, 12).padding(.vertical, 10).allowsHitTesting(false)
                }
                TextEditor(text: $model.comment)
                    .font(.system(size: 13)).scrollContentBackground(.hidden).focused($focus)
                    .padding(.horizontal, 7).padding(.vertical, 8)
            }
            .frame(height: 150)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(DialogTheme.card))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(focus ? DialogTheme.accent.opacity(0.5) : DialogTheme.stroke))
            HStack(spacing: 8) {
                TextField("", text: $model.email, prompt: Text(t("Email (optional, so we can write back)")).foregroundColor(DialogTheme.label))
                    .textFieldStyle(.plain).font(.system(size: 12.5))
                    .padding(.horizontal, 12).frame(height: 32)
                    .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(DialogTheme.card))
                    .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(DialogTheme.stroke))
            }
            Text(t("It goes straight to the people who make Melon.")).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                .padding(.leading, 2)
        }
        .disabled(model.sending)
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let e = model.error {
                Label(e, systemImage: "exclamationmark.triangle.fill").font(.system(size: 11.5))
                    .foregroundStyle(Color(hex: 0xFFB86B)).lineLimit(2)
            }
            HStack(spacing: 10) {
                Spacer()
                Button(model.hasComment || !model.isDefault ? t("Not Now") : t("Close"), action: close)
                    .buttonStyle(SoftButton(prominent: false)).keyboardShortcut(.cancelAction)
                Button { model.send() } label: {
                    Text(model.sending ? t("Sending…") : model.error != nil ? t("Try Again") : t("Send")).frame(minWidth: 64)
                }
                .buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                .keyboardShortcut(.defaultAction).disabled(!model.hasComment || model.sending)
            }
        }
    }

    private var thanks: some View {
        VStack(spacing: 14) {
            Spacer()
            ZStack {
                Circle().fill(DialogTheme.accent.opacity(0.14)).frame(width: 84, height: 84)
                Circle().fill(DialogTheme.accent.opacity(0.22)).frame(width: 60, height: 60)
                Image(systemName: "checkmark").font(.system(size: 26, weight: .bold)).foregroundStyle(DialogTheme.accent)
            }
            Text(t("Thank you")).font(.system(size: 19, weight: .semibold)).padding(.top, 4)
            Text(t("We read every one. If you left an email, we'll write back."))
                .font(.system(size: 12.5)).foregroundStyle(DialogTheme.secondary).multilineTextAlignment(.center)
            Spacer()
            Button(t("Done"), action: close).buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                .keyboardShortcut(.defaultAction)
        }
        .padding(.horizontal, 40).padding(.bottom, 26)
    }
}
