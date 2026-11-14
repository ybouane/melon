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
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 520), styleMask: [.titled, .closable],
                           backing: .buffered, defer: false)
        win.title = "Send to Melon"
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
    @Published var sentId: String?
    @Published var error: String?

    init(kind: FeedbackWindowController.Kind) { self.kind = kind }

    var canSend: Bool { !sending && !comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    func send() {
        guard canSend else { return }
        sending = true; error = nil
        let bug = kind == .bug
        Task {
            do {
                sentId = try await Diagnostics.shared.submitFeedback(
                    kind: kind.rawValue, title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                    comment: comment, email: email.trimmingCharacters(in: .whitespaces),
                    screenshot: bug && attachScreenshot ? screenshot : nil, includeLog: bug && attachLog)
            } catch {
                self.error = error.localizedDescription
            }
            sending = false
        }
    }
}

private struct FeedbackView: View {
    @ObservedObject var model: FeedbackModel
    var close: () -> Void

    var body: some View {
        if let id = model.sentId {
            VStack(spacing: 10) {
                Image(systemName: "checkmark.circle.fill").font(.system(size: 34)).foregroundStyle(.green)
                Text("Thanks — it's in.").font(.system(size: 15, weight: .semibold))
                Text(id.isEmpty ? "Your report was sent." : "Your report was filed as \(id).")
                    .font(.system(size: 12)).foregroundStyle(.secondary).textSelection(.enabled)
                Button("Done", action: close).keyboardShortcut(.defaultAction).padding(.top, 6)
            }
            .frame(width: 480, height: 520)
        } else {
            form
        }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 14) {
            Picker("", selection: $model.kind) {
                ForEach(FeedbackWindowController.Kind.allCases) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented).labelsHidden()

            VStack(alignment: .leading, spacing: 5) {
                label("Summary")
                TextField(placeholderTitle, text: $model.title).textFieldStyle(.roundedBorder)
            }
            VStack(alignment: .leading, spacing: 5) {
                label(model.kind == .bug ? "What happened?" : "Tell us more")
                TextEditor(text: $model.comment)
                    .font(.system(size: 12.5))
                    .scrollContentBackground(.hidden)
                    .padding(6)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Color(nsColor: .textBackgroundColor)))
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Color.primary.opacity(0.12)))
                    .frame(minHeight: 150)
                if model.kind == .bug {
                    Text("What you did, what you expected, and what Melon did instead.")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            VStack(alignment: .leading, spacing: 5) {
                label("Email (optional, so we can follow up)")
                TextField("you@example.com", text: $model.email).textFieldStyle(.roundedBorder)
            }
            if model.kind == .bug {
                VStack(alignment: .leading, spacing: 6) {
                    Toggle("Attach a picture of the browser window", isOn: $model.attachScreenshot)
                        .disabled(model.screenshot == nil)
                    Toggle("Attach Melon's recent log and last crash report (web addresses are removed)", isOn: $model.attachLog)
                }
                .font(.system(size: 12))
            }
            Spacer(minLength: 0)
            HStack {
                if let e = model.error {
                    Label(e, systemImage: "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(.orange).lineLimit(2)
                }
                Spacer()
                Button("Cancel", action: close).keyboardShortcut(.cancelAction)
                Button(model.sending ? "Sending…" : "Send") { model.send() }
                    .keyboardShortcut(.defaultAction).disabled(!model.canSend)
            }
        }
        .padding(20)
        .frame(width: 480, height: 520)
    }

    private var placeholderTitle: String {
        switch model.kind {
        case .bug: return "e.g. Split view loses focus after switching Spaces"
        case .feature: return "e.g. Pin a tab to every Space"
        case .feedback: return "A few words"
        }
    }

    private func label(_ s: String) -> some View {
        Text(s).font(.system(size: 11.5, weight: .medium)).foregroundStyle(.secondary)
    }
}
