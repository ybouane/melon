import AppKit
import MelonVault
import SwiftUI
import UniformTypeIdentifiers

// The vault's dialogs and cards (docs/SYNC-E2E.md §4, §5): the 24-word recovery key, entering it, resetting sync, this
// Mac waiting for approval, and the prompt on a device that holds the key when another one asks for it.

@MainActor
enum VaultDialogs {
    enum RecoveryMode { case setup, reminder, replace }

    private static let dialog = FloatingDialog()

    /// Over Settings while it's open, else over the browser window.
    private static var parent: NSWindow? {
        SettingsDialog.window ?? NSApp.mainWindow
            ?? NSApp.windows.first { $0.windowController is MainWindowController && $0.isVisible }
    }

    private static func present(_ view: some View, height: CGFloat, nudge: Bool) {
        guard let parent else { return }
        dialog.present(view, size: NSSize(width: 520, height: height), over: parent, outside: nudge ? .nudge : .dismiss, onClose: {})
    }

    static func close() { dialog.close() }

    /// The recovery key as 24 words. `done(saved)` runs on the primary button (saved = true) or, while setting up,
    /// on "Remind Me Later" (saved = false); a failure stays in the dialog.
    static func showRecoveryKey(_ key: Data, mode: RecoveryMode, done: @escaping (Bool) async throws -> Void,
                                onCancel: @escaping () -> Void) {
        guard let words = Vault.recoveryWords(from: key) else { return }
        present(RecoveryKeyView(words: words, mode: mode, done: { saved in
            try await done(saved)
            close()
        }, cancel: { close(); onCancel() }), height: 530, nudge: true)
    }

    static func showRecoveryEntry() {
        present(RecoveryEntryView(close: { close() }), height: 400, nudge: false)
    }

    static func showReset() {
        present(ResetSyncView(close: { close() }), height: 330, nudge: false)
    }
}

// MARK: - Recovery key (shown)

struct RecoveryKeyView: View {
    let words: [String]
    let mode: VaultDialogs.RecoveryMode
    let done: (Bool) async throws -> Void
    let cancel: () -> Void
    @State private var saved = false
    @State private var busy = false
    @State private var error: String?
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "key.fill").font(.system(size: 17, weight: .medium)).foregroundStyle(DialogTheme.accent)
                    .frame(width: 36, height: 36)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.07)))
                VStack(alignment: .leading, spacing: 3) {
                    Text(mode == .replace ? t("Your new recovery key") : t("Your recovery key"))
                        .font(.system(size: 16, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    Text(mode == .replace
                         ? t("Write these 24 words down. Once you continue, your old recovery key stops working.")
                         : t("Your synced data is encrypted so only your devices can read it. If you ever lose all of them, these 24 words get it back. Write them down and keep them somewhere safe."))
                        .font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            // A plain grid (not lazy): six rows of four, so the dialog's height is exact.
            Grid(alignment: .leading, horizontalSpacing: 8, verticalSpacing: 8) {
                ForEach(0..<(words.count + 3) / 4, id: \.self) { row in
                    GridRow {
                        ForEach(row * 4..<min(row * 4 + 4, words.count), id: \.self) { i in
                            wordCell(i, words[i])
                        }
                    }
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(t("Recovery key: ") + words.joined(separator: " "))
            HStack(spacing: 8) {
                Button { copyWords() } label: { Label(copied ? t("Copied") : t("Copy"), systemImage: copied ? "checkmark" : "doc.on.doc") }
                    .buttonStyle(SoftButton(prominent: false))
                Button { saveWords() } label: { Label(t("Save as Text…"), systemImage: "square.and.arrow.down") }
                    .buttonStyle(SoftButton(prominent: false))
                Spacer()
            }
            Text(t("Once you confirm, Melon won't show these words again and can't recover them for you. Anyone with them can read your synced data."))
                .font(.system(size: 11)).foregroundStyle(DialogTheme.label).fixedSize(horizontal: false, vertical: true)
            Toggle(t("I saved these words"), isOn: $saved).toggleStyle(.checkbox).font(.system(size: 12.5))
            if let error {
                Text(error).font(.system(size: 11)).foregroundStyle(Color(hex: 0xFF8A80)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            HStack(spacing: 8) {
                if busy { ProgressView().controlSize(.small) }
                Spacer()
                switch mode {
                case .setup: Button(t("Remind Me Later")) { act(false) }.buttonStyle(SoftButton(prominent: false))
                case .reminder: Button(t("Later")) { cancel() }.buttonStyle(SoftButton(prominent: false))
                case .replace: Button(t("Cancel")) { cancel() }.buttonStyle(SoftButton(prominent: false))
                }
                Button(mode == .replace ? t("Use New Key") : mode == .setup ? t("Continue") : t("Done")) { act(true) }
                    .buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                    .disabled(!saved)
            }
            .disabled(busy)
        }
        .padding(22)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .dialogSurface()
    }

    /// The words as text: numbered, one per line, with a reminder of what they are.
    static func text(_ words: [String], date: Date = Date()) -> String {
        let when = date.formatted(Date.FormatStyle(date: .long, time: .omitted).locale(L10n.locale))
        let list = words.enumerated().map { String(format: "%2d. %@", $0.offset + 1, $0.element) }.joined(separator: "\n")
        return """
        \(t("Melon recovery key ({when})", ["when": when]))

        \(list)

        \(t("These 24 words restore your synced Melon data if you lose all your devices."))
        \(t("Keep them somewhere safe and private: anyone with them can read your synced data."))

        """
    }

    /// Copied as concealed so clipboard managers and Universal Clipboard history skip it.
    private func copyWords() {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.declareTypes([.string, NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")], owner: nil)
        pb.setString(Self.text(words), forType: .string)
        pb.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
        copied = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { copied = false }
    }

    private func saveWords() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = t("Melon Recovery Key.txt")
        panel.allowedContentTypes = [.plainText]
        panel.canCreateDirectories = true
        panel.level = .modalPanel   // above the floating dialog
        let text = Self.text(words)
        panel.begin { response in
            guard response == .OK, let url = panel.url else { return }
            do {
                try Data(text.utf8).write(to: url, options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            } catch {
                MainActor.assumeIsolated { self.error = t("Couldn't save the file: {error}", ["error": error.localizedDescription]) }
            }
        }
    }

    private func wordCell(_ i: Int, _ w: String) -> some View {
        HStack(spacing: 6) {
            Text("\(i + 1)").font(.system(size: 10.5, weight: .medium, design: .monospaced)).foregroundStyle(DialogTheme.label)
                .frame(width: 18, alignment: .trailing)
            Text(w).font(.system(size: 13, weight: .medium, design: .monospaced)).foregroundStyle(DialogTheme.text)
        }
        .padding(.vertical, 6).padding(.horizontal, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(DialogTheme.card))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(DialogTheme.stroke))
    }

    private func act(_ ok: Bool) {
        busy = true; error = nil
        Task {
            do { try await done(ok) } catch { self.error = error.localizedDescription }
            busy = false
        }
    }
}

// MARK: - Recovery key (entered)

struct RecoveryEntryView: View {
    let close: () -> Void
    @State private var text = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(t("Use your recovery key")).font(.system(size: 16, weight: .semibold)).foregroundStyle(DialogTheme.text)
            Text(t("Enter the 24 words you saved when you set up sync. The first four letters of each word are enough."))
                .font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            TextEditor(text: $text)
                .font(.system(size: 13.5, design: .monospaced))
                .scrollContentBackground(.hidden)
                .autocorrectionDisabled()
                .padding(8)
                .frame(height: 150)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.06)))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(error == nil ? DialogTheme.stroke : Color(hex: 0xFF8A80).opacity(0.6)))
                .accessibilityLabel(t("Recovery key words"))
                .onChange(of: text) { _ in error = nil }
            HStack {
                Text(t("{wordCount} of 24 words", ["wordCount": wordCount])).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
                Spacer()
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 11.5)).foregroundStyle(Color(hex: 0xFFB86B)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            HStack(spacing: 8) {
                Button(t("Lost your key too?")) { VaultDialogs.showReset() }
                    .buttonStyle(.link).font(.system(size: 11.5))
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button(t("Cancel")) { close() }.buttonStyle(SoftButton(prominent: false))
                Button(t("Continue")) { submit() }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                    .disabled(wordCount == 0)
            }
            .disabled(busy)
        }
        .padding(22)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .dialogSurface()
    }

    private var wordCount: Int { text.split(whereSeparator: { $0.isWhitespace }).count }

    private func submit() {
        do { _ = try Vault.parseRecoveryWords(text) } catch { self.error = error.localizedDescription; return }
        busy = true; error = nil
        Task {
            do {
                try await CloudVault.shared.recover(words: text)
                close()
            } catch { self.error = error.localizedDescription }
            busy = false
        }
    }
}

// MARK: - Reset sync

struct ResetSyncView: View {
    let close: () -> Void
    @ObservedObject private var account = CloudAccount.shared
    @State private var email = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(t("Reset sync?")).font(.system(size: 16, weight: .semibold)).foregroundStyle(DialogTheme.text)
            Text(t("Only if you have no other device and no recovery key. Everything synced in Melon Cloud is deleted, your other devices are asked to set up sync again, and this Mac starts over with what it has. Nothing on this Mac is removed."))
                .font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
            TextField("", text: $email, prompt: Text(account.email ?? t("Your email")).foregroundColor(DialogTheme.label))
                .textFieldStyle(.plain).font(.system(size: 13)).foregroundStyle(DialogTheme.text)
                .padding(.horizontal, 11).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.06)))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(DialogTheme.stroke))
                .accessibilityLabel(t("Type your account's email to confirm"))
            Text(t("Type your account's email to confirm.")).font(.system(size: 11)).foregroundStyle(DialogTheme.label)
            if let error {
                Text(error).font(.system(size: 11)).foregroundStyle(Color(hex: 0xFF8A80)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            HStack(spacing: 8) {
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button(t("Cancel")) { close() }.buttonStyle(SoftButton(prominent: false))
                Button(t("Reset Sync")) { reset() }.buttonStyle(SoftButton(prominent: true, tint: Color(hex: 0xFF8A80)))
                    .disabled(email.trimmingCharacters(in: .whitespaces).lowercased() != (account.email ?? "").lowercased())
            }
            .disabled(busy)
        }
        .padding(22)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .dialogSurface()
    }

    private func reset() {
        busy = true; error = nil
        Task {
            do {
                try await CloudVault.shared.resetSync(email: email.trimmingCharacters(in: .whitespaces))
                close()
            } catch { self.error = error.localizedDescription }
            busy = false
        }
    }
}

// MARK: - This Mac waits for approval

struct VaultWaitingCard: View {
    let words: String
    let close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 11) {
                Image(systemName: "lock.shield").font(.system(size: 15, weight: .medium)).foregroundStyle(DialogTheme.accent)
                    .frame(width: 32, height: 32)
                    .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Color.white.opacity(0.07)))
                VStack(alignment: .leading, spacing: 2) {
                    Text(t("Approve this Mac on another device")).font(.system(size: 13.5, weight: .semibold)).foregroundStyle(DialogTheme.text)
                    Text(t("Your sync is end-to-end encrypted. Open Melon on a device signed in to your account and approve this Mac."))
                        .font(.system(size: 11.5)).foregroundStyle(DialogTheme.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            WordsBox(words: words, caption: t("The other device shows these words. Approve only if they match."))
            HStack(spacing: 8) {
                Button(t("Use Recovery Key…")) { close(); VaultDialogs.showRecoveryEntry() }.buttonStyle(SoftButton(prominent: false))
                Spacer()
                Button(t("Later")) { close() }.buttonStyle(SoftButton(prominent: false))
            }
        }
        .padding(16)
        .dialogSurface()
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(DialogTheme.stroke))
    }
}

// MARK: - Another device asks for the key

struct VaultApprovalView: View {
    let request: VaultKeyRequest
    let words: String
    let approve: () async throws -> Void
    let decline: () async throws -> Void
    let close: () -> Void

    var body: some View {
        ApprovalCard(icon: DeviceIcon.symbol(request.platform),
                     title: t("{name} ({platformName}) wants to sync with your account", ["name": request.name, "platformName": DeviceIcon.platformName(request.platform)]),
                     subtitle: t("It gets the key to your synced Spaces, tabs, history and passwords"),
                     approveTitle: t("Approve"),
                     approve: approve, decline: decline, close: close, approveOnReturn: false) {
            WordsBox(words: words, caption: t("Approve only if {name} shows these same words. If you didn't just sign in on a new device, decline.", ["name": request.name]))
            if request.unsigned {
                Label(t("{name} runs an older Melon that doesn't sign its encryption key. Update it first if you can.", ["name": request.name]),
                      systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 11)).foregroundStyle(Color(hex: 0xFFB86B)).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: - Settings ▸ Account

/// The encryption row(s) of Settings ▸ Account: where this Mac stands with the account key.
struct VaultAccountRows: View {
    @ObservedObject var vault = CloudVault.shared

    var body: some View {
        switch vault.phase {
        case .ready:
            DialogRow(icon: "lock.fill", iconTint: DialogTheme.accent, title: t("End-to-end encrypted"),
                      detail: t("Only your devices can read what syncs. Melon Cloud can't.")) {
                Button(t("New Recovery Key…")) { vault.createNewRecoveryKey() }.buttonStyle(SoftButton(prominent: false))
            }
            if vault.recoveryReminder {
                DialogRow(icon: "exclamationmark.triangle.fill", iconTint: Color(hex: 0xFFB86B), title: t("Save your recovery key"),
                          detail: t("You need it if you ever lose all your devices.")) {
                    Button(t("Show Key…")) { vault.showPendingRecoveryKey() }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                }
            }
            ForEach(vault.requests) { r in
                DialogRow(icon: DeviceIcon.symbol(r.platform), title: t("{name} wants to sync", ["name": r.name]),
                          detail: r.words.map { t("Approve only if it shows {value}.", ["value": $0]) + (r.unsigned ? t(" It runs an older Melon that doesn't sign its encryption key.") : "") }) {
                    HStack(spacing: 6) {
                        Button(t("Decline")) { Task { try? await vault.decline(r) } }.buttonStyle(SoftButton(prominent: false, destructive: true))
                        Button(t("Approve")) { Task { try? await vault.approve(r) } }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                    }
                }
            }
        case .setup:
            DialogRow(icon: "lock.open", iconTint: Color(hex: 0xFFB86B), title: t("Set up encrypted sync"),
                      detail: t("Sync waits until you've seen your recovery key.")) {
                Button(t("Set Up…")) { vault.showSetup() }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
            }
        case .waiting, .declined, .failed:
            DialogRow(icon: "lock.shield", iconTint: Color(hex: 0xFFB86B), title: title, detail: detail) {
                if vault.phase == .declined {
                    Button(t("Ask Again")) { vault.askAgain() }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
                }
            }
            if let w = vault.myWords, vault.phase == .waiting {
                WordsBox(words: w, caption: t("The other device shows these words. Approve only if they match.")).padding(14)
            }
            HStack(spacing: 8) {
                Button(t("Use Recovery Key…")) { VaultDialogs.showRecoveryEntry() }.buttonStyle(SoftButton(prominent: false))
                Spacer()
                Button(t("Reset Sync…")) { VaultDialogs.showReset() }.buttonStyle(.link).font(.system(size: 11.5))
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
        case .changed:
            DialogRow(icon: "exclamationmark.shield.fill", iconTint: Color(hex: 0xFFB86B), title: t("Sync was reset on another device"),
                      detail: t("This Mac was offered a different sync key. Continue only if you reset sync yourself.")) {
                Button(t("Use New Key")) { vault.acceptNewKey() }.buttonStyle(SoftButton(prominent: true, tint: DialogTheme.accent))
            }
        case .off, .checking:
            EmptyView()
        }
        if let n = vault.notice {
            DialogRow(icon: "exclamationmark.triangle.fill", iconTint: Color(hex: 0xFFB86B), title: t("Sync key"), detail: n) {
                Button(t("Dismiss")) { vault.notice = nil }.buttonStyle(SoftButton(prominent: false))
            }
        }
    }

    private var title: String {
        switch vault.phase {
        case .declined: return t("This Mac was declined")
        case .failed: return t("This Mac can't sync yet")
        default: return t("Approve this Mac on another device")
        }
    }

    private var detail: String {
        switch vault.phase {
        case .declined: return t("One of your devices declined this Mac. Ask again, or use your recovery key.")
        case .failed(let m): return m
        default: return t("Your sync is end-to-end encrypted. Open Melon on a device signed in to your account and approve this Mac.")
        }
    }
}
