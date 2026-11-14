import AppKit
import SwiftUI

/// Help ▸ Report a Problem / Request a Feature: a short form that files an issue with Melon Cloud. A bug report can
/// carry a picture of the browser window and the recent log (web addresses removed), both opt-out.
@MainActor
final class FeedbackWindowController: NSWindowController, NSWindowDelegate {
    enum Kind: String, CaseIterable, Identifiable {
        case bug, feature, feedback
        var id: String { rawValue }
        var title: String {
            switch self {
            case .bug: return "Problem"
            case .feature: return "Feature Request"
            case .feedback: return "Feedback"
            }
        }
    }

    private static var current: FeedbackWindowController?

    static func present(kind: Kind) {
        if let c = current {
            c.model.kind = kind
            c.window?.makeKeyAndOrderFront(nil)
            return
        }
        // Picture the browser window as it is now, before this one covers it.
        let browser = NSApp.windows.first { $0.windowController is MainWindowController && $0.isVisible }
        let model = FeedbackModel(kind: kind)
        WindowCapture.png(of: browser) { [weak model] data in model?.screenshot = data }
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: FeedbackView.size.width, height: FeedbackView.size.height),
                           styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        win.title = "Send to Melon"
        // Melon's dark dialog look, edge to edge: the title bar keeps only its close button.
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = true
        win.appearance = NSAppearance(named: .darkAqua)
        win.backgroundColor = NSColor(DialogTheme.bg)
        win.isReleasedWhenClosed = false
        let c = FeedbackWindowController(window: win)
        c.model = model
        win.contentView = NSHostingView(rootView: FeedbackView(model: model, close: { [weak win] in win?.close() }))
        win.delegate = c
        win.center()
        current = c
        c.showWindow(nil)
    }

    private(set) var model = FeedbackModel(kind: .bug)

    /// For screenshots: the dialog filled in and shown as it looks mid-upload or once sent, without sending anything.
    static func presentForScreenshot(state: String) {
        present(kind: .bug)
        guard let m = current?.model else { return }
        m.title = "Split view loses focus after switching Spaces"
        m.comment = "I switched to another Space and back, and typing went to the other pane."
        if state == "sending" { m.sending = true; m.progress = 0.42 }
        if state == "sent" { m.sentId = "" }
        if state == "send" {
            // Really sends (point MELON_CLOUD_URL at a local stand-in), logging the progress shown.
            m.send()
            var last: Double? = -1
            Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { t in
                MainActor.assumeIsolated {
                    if m.progress != last { last = m.progress; NSLog("[Melon] feedback-test: progress %@", m.progress.map { String(format: "%.2f", $0) } ?? "nil") }
                    if !m.sending, m.sentId != nil || m.error != nil {
                        NSLog("[Melon] feedback-test: finished id=%@ error=%@", m.sentId ?? "-", m.error ?? "-"); t.invalidate()
                    }
                }
            }
        }
    }

    func windowWillClose(_ notification: Notification) { Self.current = nil }
}

@MainActor
final class FeedbackModel: ObservableObject {
    @Published var kind: FeedbackWindowController.Kind
    @Published var title = ""
    @Published var comment = ""
    @Published var email = CloudAccount.shared.email ?? ""
    @Published var attachScreenshot = true
    @Published var attachLog = true
    @Published var screenshot: Data?
    @Published var sending = false
    /// How much of the report has gone up (0…1); nil while it's being put together.
    @Published var progress: Double?
    @Published var sentId: String?
    @Published var error: String?

    init(kind: FeedbackWindowController.Kind) { self.kind = kind }

    var canSend: Bool { !sending && !comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    func send() {
        guard canSend else { return }
        sending = true; error = nil; progress = nil
        let bug = kind == .bug
        Task {
            do {
                let id = try await Diagnostics.shared.submitFeedback(
                    kind: kind.rawValue, title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                    comment: comment, email: email.trimmingCharacters(in: .whitespaces),
                    screenshot: bug && attachScreenshot ? screenshot : nil, includeLog: bug && attachLog,
                    progress: { [weak self] f in self?.progress = max(self?.progress ?? 0, f) })
                progress = 1
                try? await Task.sleep(nanoseconds: 250_000_000)   // let the bar reach its end
                withAnimation(.spring(response: 0.4, dampingFraction: 0.85)) { sentId = id }
            } catch {
                self.error = error.localizedDescription
            }
            sending = false
        }
    }
}

private struct FeedbackView: View {
    static let size = CGSize(width: 520, height: 680)
    @ObservedObject var model: FeedbackModel
    var close: () -> Void
    @FocusState private var focus: Field?
    @State private var copied = false
    private enum Field { case title, comment, email }

    var body: some View {
        ZStack {
            DialogTheme.bg
            if let id = model.sentId { sent(id).transition(.opacity.combined(with: .scale(scale: 0.96))) } else { form }
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .foregroundStyle(DialogTheme.text)
    }

    // MARK: form

    private var form: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(.top, 34).padding(.bottom, 18)
            kindPicker.padding(.bottom, 18)
            VStack(alignment: .leading, spacing: 14) {
                field("Summary") {
                    TextField("", text: $model.title, prompt: Text(placeholderTitle).foregroundColor(DialogTheme.label))
                        .textFieldStyle(.plain).font(.system(size: 13)).focused($focus, equals: .title)
                        .padding(.horizontal, 12).frame(height: 36)
                }
                field(model.kind == .bug ? "What happened?" : "Tell us more",
                      hint: model.kind == .bug ? "What you did, what you expected, and what Melon did instead." : nil) {
                    ZStack(alignment: .topLeading) {
                        if model.comment.isEmpty {
                            Text(model.kind == .bug ? "Steps, what you saw…" : "Your idea or thoughts…")
                                .font(.system(size: 13)).foregroundStyle(DialogTheme.label)
                                .padding(.horizontal, 12).padding(.vertical, 10).allowsHitTesting(false)
                        }
                        TextEditor(text: $model.comment)
                            .font(.system(size: 13)).scrollContentBackground(.hidden).focused($focus, equals: .comment)
                            .padding(.horizontal, 7).padding(.vertical, 8)
                    }
                    .frame(height: model.kind == .bug ? 116 : 190)
                }
                field("Email", hint: "Optional, so we can follow up.") {
                    TextField("", text: $model.email, prompt: Text("you@example.com").foregroundColor(DialogTheme.label))
                        .textFieldStyle(.plain).font(.system(size: 13)).focused($focus, equals: .email)
                        .padding(.horizontal, 12).frame(height: 36)
                }
                if model.kind == .bug { attachments.transition(.opacity) }
            }
            .disabled(model.sending)
            Spacer(minLength: 12)
            footer
        }
        .padding(.horizontal, 26).padding(.bottom, 22)
        .animation(.easeOut(duration: 0.18), value: model.kind)
        .onAppear { DispatchQueue.main.async { focus = .title } }
    }

    private var header: some View {
        HStack(spacing: 13) {
            ZStack {
                RoundedRectangle(cornerRadius: 11, style: .continuous).fill(DialogTheme.accent.opacity(0.16))
                Image(systemName: kindIcon).font(.system(size: 17, weight: .semibold)).foregroundStyle(DialogTheme.accent)
            }
            .frame(width: 40, height: 40)
            VStack(alignment: .leading, spacing: 3) {
                Text(headline).font(.system(size: 17, weight: .semibold))
                Text("It goes straight to the people who make Melon.").font(.system(size: 12)).foregroundStyle(DialogTheme.secondary)
            }
        }
    }

    private var kindPicker: some View {
        HStack(spacing: 4) {
            ForEach(FeedbackWindowController.Kind.allCases) { k in
                let on = model.kind == k
                Button { model.kind = k } label: {
                    Text(k.title).font(.system(size: 12.5, weight: on ? .semibold : .medium))
                        .foregroundStyle(on ? DialogTheme.text : DialogTheme.secondary)
                        .frame(maxWidth: .infinity).frame(height: 30)
                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(on ? DialogTheme.cardHi : .clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).disabled(model.sending)
            }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(DialogTheme.stroke))
    }

    private var attachments: some View {
        DialogCard {
            HStack(spacing: 12) {
                Group {
                    if let data = model.screenshot, let img = NSImage(data: data) {
                        Image(nsImage: img).resizable().aspectRatio(contentMode: .fill)
                    } else {
                        Image(systemName: "photo").foregroundStyle(DialogTheme.label)
                    }
                }
                .frame(width: 54, height: 34).clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).stroke(DialogTheme.stroke))
                .opacity(model.attachScreenshot ? 1 : 0.35)
                attachmentText("Picture of the browser window", model.screenshot == nil ? "Not available" : "As it looked when you opened this")
                Spacer(minLength: 8)
                Toggle("", isOn: $model.attachScreenshot).labelsHidden().toggleStyle(.switch).controlSize(.small)
                    .tint(DialogTheme.accent).disabled(model.screenshot == nil)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            HStack(spacing: 12) {
                Image(systemName: "doc.text.magnifyingglass").font(.system(size: 15)).foregroundStyle(DialogTheme.secondary)
                    .frame(width: 54, height: 34)
                attachmentText("Recent log and last crash report", "Web addresses, emails and your name are removed")
                Spacer(minLength: 8)
                Toggle("", isOn: $model.attachLog).labelsHidden().toggleStyle(.switch).controlSize(.small).tint(DialogTheme.accent)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
        }
    }

    private func attachmentText(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.system(size: 12.5, weight: .medium))
            Text(detail).font(.system(size: 11)).foregroundStyle(DialogTheme.label).lineLimit(1)
        }
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 12) {
            if model.sending {
                UploadBar(progress: model.progress).transition(.opacity)
            } else if let e = model.error {
                Label(e, systemImage: "exclamationmark.triangle.fill").font(.system(size: 11.5))
                    .foregroundStyle(Color(hex: 0xFFB86B)).lineLimit(2).transition(.opacity)
            }
            HStack(spacing: 10) {
                Spacer()
                Button("Cancel", action: close).buttonStyle(SoftButton(prominent: false)).keyboardShortcut(.cancelAction)
                Button { model.send() } label: {
                    Text(model.sending ? "Sending…" : model.error != nil ? "Try Again" : "Send").frame(minWidth: 64)
                }
                .buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                .keyboardShortcut(.defaultAction).disabled(!model.canSend)
            }
        }
        .animation(.easeOut(duration: 0.2), value: model.sending)
    }

    private func field<C: View>(_ title: String, hint: String? = nil, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title.uppercased()).font(.system(size: 10.5, weight: .bold)).tracking(0.7).foregroundStyle(DialogTheme.label)
                .padding(.leading, 2)
            content()
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(DialogTheme.card))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(DialogTheme.stroke))
            if let hint { Text(hint).font(.system(size: 11)).foregroundStyle(DialogTheme.label).padding(.leading, 2) }
        }
    }

    // MARK: sent

    private func sent(_ id: String) -> some View {
        VStack(spacing: 14) {
            Spacer()
            ZStack {
                Circle().fill(DialogTheme.accent.opacity(0.14)).frame(width: 84, height: 84)
                Circle().fill(DialogTheme.accent.opacity(0.22)).frame(width: 60, height: 60)
                Image(systemName: "checkmark").font(.system(size: 26, weight: .bold)).foregroundStyle(DialogTheme.accent)
            }
            Text("Thanks, it's in.").font(.system(size: 19, weight: .semibold)).padding(.top, 4)
            Text(model.kind == .bug ? "We'll look into it. If you left an email, we'll write back." :
                    "We read every one. If you left an email, we'll write back.")
                .font(.system(size: 12.5)).foregroundStyle(DialogTheme.secondary).multilineTextAlignment(.center)
            if !id.isEmpty {
                Button {
                    NSPasteboard.general.clearContents(); NSPasteboard.general.setString(id, forType: .string)
                    withAnimation { copied = true }
                } label: {
                    HStack(spacing: 7) {
                        Text(id).font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                        Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.system(size: 11))
                            .foregroundStyle(DialogTheme.secondary)
                    }
                    .padding(.horizontal, 12).frame(height: 30)
                    .background(Capsule().fill(DialogTheme.card))
                    .overlay(Capsule().stroke(DialogTheme.stroke))
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain).help("Copy the report's number").padding(.top, 2)
            }
            Spacer()
            Button("Done", action: close).buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                .keyboardShortcut(.defaultAction)
        }
        .padding(.horizontal, 40).padding(.bottom, 26)
    }

    // MARK: words

    private var kindIcon: String {
        switch model.kind {
        case .bug: return "ladybug.fill"
        case .feature: return "sparkles"
        case .feedback: return "bubble.left.and.bubble.right.fill"
        }
    }
    private var headline: String {
        switch model.kind {
        case .bug: return "Report a Problem"
        case .feature: return "Request a Feature"
        case .feedback: return "Send Feedback"
        }
    }
    private var placeholderTitle: String {
        switch model.kind {
        case .bug: return "e.g. Split view loses focus after switching Spaces"
        case .feature: return "e.g. Pin a tab to every Space"
        case .feedback: return "A few words"
        }
    }
}

/// The report on its way: a bar that fills as the upload goes, with what's happening and how far it got. The system takes
/// a small report into its network buffers at once, so after that the bar sweeps until the server answers.
private struct UploadBar: View {
    var progress: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(stage).font(.system(size: 11.5, weight: .medium)).foregroundStyle(DialogTheme.secondary)
                Spacer()
                if let p = progress, p < 1 {
                    Text("\(Int(p * 100))%").font(.system(size: 11.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(DialogTheme.secondary)
                }
            }
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.08))
                    // Measured while it goes up; once it's all handed over, a sweep until the server says it's filed.
                    if let p = progress, p < 1 {
                        Capsule().fill(LinearGradient(colors: [DialogTheme.accent.opacity(0.75), DialogTheme.accent],
                                                      startPoint: .leading, endPoint: .trailing))
                            .frame(width: max(6, g.size.width * p))
                            .animation(.easeOut(duration: 0.25), value: p)
                    } else {
                        Sweep().clipShape(Capsule())
                    }
                }
            }
            .frame(height: 5)
        }
    }

    private var stage: String {
        guard let p = progress else { return "Putting the report together…" }
        return p < 1 ? "Uploading…" : "Filing the report…"
    }
}

/// A short highlight moving across, while there's nothing yet to measure.
private struct Sweep: View {
    @State private var x: CGFloat = -0.4
    var body: some View {
        GeometryReader { g in
            Capsule().fill(DialogTheme.accent.opacity(0.8)).frame(width: g.size.width * 0.35)
                .offset(x: g.size.width * x)
                .onAppear { withAnimation(.easeInOut(duration: 1.1).repeatForever(autoreverses: false)) { x = 1.05 } }
        }
    }
}
