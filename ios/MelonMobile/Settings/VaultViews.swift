import LocalAuthentication
import SwiftUI
import MelonKit

// Encrypted sync (docs/SYNC-E2E.md): getting the account key onto this phone (first device, approval by another
// device, recovery key, reset), approving other devices, a new recovery key, and the synced passwords.

/// The sheet the app shows when sync needs the person: new recovery key, waiting for approval, or a problem.
struct SyncKeySheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SyncKeyFlow()
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Later") { dismiss() } } }
        }
        .interactiveDismissDisabled(isFirstDevice)
        .onChange(of: model.services?.vault.state) { _, s in if s == .ready { dismiss() } }
    }

    private var isFirstDevice: Bool {
        if case .newRecoveryKey = model.services?.vault.state { true } else { false }
    }
}

/// The current step of getting the key, for the sheet and for Settings › Account.
struct SyncKeyFlow: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if let vault = model.services?.vault {
                switch vault.state {
                case .newRecoveryKey(let words):
                    RecoveryKeyView(words: words, intro: "Your synced data is encrypted on your devices. If you ever lose them all, these 24 words are the only way back in.",
                                    action: "Turn On Sync") {
                        try await vault.finishSetup()
                    }
                case .waitingForApproval(let words, let expiresAt, let declined):
                    ApprovePhoneView(words: words, expiresAt: expiresAt, declined: declined)
                case .changed:
                    StateView(symbol: "exclamationmark.arrow.triangle.2.circlepath", title: "Sync Was Reset",
                              message: "Sync was set up again on another device. If that was you, continue with the new key. If it wasn't, change your email password and keep this off.",
                              actionTitle: "Use the New Key") {
                        Task { await vault.acceptNewKey() }
                    }
                case .checking, .off:
                    StateView(symbol: "lock", title: "Checking Sync…", progress: true)
                case .ready:
                    StateView(symbol: "checkmark.lock", title: "Sync Is On", message: "Your Spaces and passwords sync end-to-end encrypted.")
                case .failed(let why):
                    StateView(symbol: "exclamationmark.triangle", title: "Couldn't Check Sync", message: why, actionTitle: "Try Again") {
                        Task { await vault.refresh() }
                    }
                }
            }
        }
        .navigationTitle("Sync")
        .navigationBarTitleDisplayMode(.inline)
        .animation(.smooth, value: model.services?.vault.state)
    }
}

// MARK: - Recovery key

/// 24 numbered words in two columns.
struct RecoveryWordsGrid: View {
    var words: [String]

    var body: some View {
        let half = (words.count + 1) / 2
        HStack(alignment: .top, spacing: 24) {
            ForEach(0..<2, id: \.self) { col in
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(words.enumerated()).filter { $0.offset / half == col }, id: \.offset) { i, w in
                        HStack(spacing: 8) {
                            Text("\(i + 1)")
                                .font(.footnote.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .frame(width: 22, alignment: .trailing)
                            Text(w).font(.body.monospaced())
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(18)
        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(words.enumerated().map { "\($0.offset + 1): \($0.element)" }.joined(separator: ", "))
        .accessibilityIdentifier("recovery-words")
    }
}

/// Shows a new recovery key; Continue only once the person says they saved it.
struct RecoveryKeyView: View {
    var words: [String]
    var intro: String
    var action: String
    var commit: () async throws -> Void
    @State private var saved = false
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("Your Recovery Key").font(.title2.weight(.semibold))
                Text(intro).foregroundStyle(.secondary)
                RecoveryWordsGrid(words: words)
                Text("Write them down or save them in a password manager. Melon can't show them again or recover them for you.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Toggle("I saved these words", isOn: $saved)
                    .accessibilityIdentifier("recovery-saved-toggle")
                if let error { Text(error).font(.footnote).foregroundStyle(.red) }
                Button {
                    busy = true; error = nil
                    Task {
                        do { try await commit(); Haptics.success() } catch { self.error = error.localizedDescription }
                        busy = false
                    }
                } label: {
                    HStack { Text(action); if busy { ProgressView() } }.frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent)
                .controlSize(.large)
                .disabled(!saved || busy)
                .accessibilityIdentifier("recovery-continue")
            }
            .padding(20)
        }
    }
}

// MARK: - Waiting for another device

struct ApprovePhoneView: View {
    var words: String
    var expiresAt: Date?
    var declined: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(spacing: 22) {
                Image(systemName: declined ? "hand.raised" : "iphone.badge.checkmark")
                    .font(.system(size: 44))
                    .symbolEffect(.pulse, options: .repeating, isActive: !declined)
                    .foregroundStyle(.tint)
                    .frame(width: 92, height: 92)
                    .glassEffect(.regular, in: .circle)
                    .accessibilityHidden(true)
                VStack(spacing: 8) {
                    Text(declined ? "Request Declined" : "Approve This iPhone").font(.title2.weight(.semibold))
                    Text(declined ? "Another device declined this iPhone. Ask again, or use your recovery key."
                                  : "Open Melon on one of your other devices and approve this iPhone there. Your synced data stays encrypted until you do.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                VStack(spacing: 10) {
                    Text("Check that it shows").font(.footnote).foregroundStyle(.secondary)
                    HStack(spacing: 14) {
                        ForEach(Array(words.split(separator: " ").enumerated()), id: \.offset) { _, w in
                            Text(w).font(.system(.title2, design: .monospaced).weight(.semibold))
                        }
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Codes: \(words)")
                    .accessibilityIdentifier("vault-words")
                }
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity)
                .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
                if let expiresAt, !declined {
                    Text("Asks again in \(expiresAt, style: .timer)").font(.footnote).foregroundStyle(.secondary)
                }
                if let err = model.services?.vault.lastError {
                    Text(err).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
                }
                VStack(spacing: 12) {
                    if declined {
                        Button { Task { await model.services?.vault.askAgain() } } label: { Text("Ask Again").frame(maxWidth: .infinity) }
                            .buttonStyle(.glassProminent)
                    }
                    NavigationLink { RecoveryEntryView() } label: { Text("Use Recovery Key Instead").frame(maxWidth: .infinity) }
                        .buttonStyle(.glass)
                    NavigationLink { ResetSyncView() } label: { Text("Lost Everything? Reset Sync").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderless)
                        .foregroundStyle(.red)
                        .padding(.top, 4)
                }
                .controlSize(.large)
            }
            .padding(24)
        }
    }
}

/// Typing the 24 words.
struct RecoveryEntryView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var busy = false
    @State private var error: String?
    @FocusState private var focused: Bool

    var body: some View {
        Form {
            Section {
                TextEditor(text: $text)
                    .font(.body.monospaced())
                    .frame(minHeight: 160)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focused)
                    .accessibilityIdentifier("recovery-entry")
            } header: {
                Text("Recovery Key")
            } footer: {
                Text("Enter the 24 words in order. The first four letters of each word are enough.")
            }
            if let error { Section { Text(error).foregroundStyle(.red) } }
            Section {
                Button {
                    busy = true; error = nil
                    Task {
                        do { try await model.services?.vault.useRecoveryKey(text); Haptics.success(); dismiss() }
                        catch { self.error = error.localizedDescription }
                        busy = false
                    }
                } label: {
                    HStack { Text("Unlock Sync"); if busy { Spacer(); ProgressView() } }
                }
                .disabled(busy || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .navigationTitle("Recovery Key")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { focused = true }
    }
}

/// Last resort: delete every synced record and key of the account.
struct ResetSyncView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var email = ""
    @State private var busy = false
    @State private var error: String?

    private var accountEmail: String? {
        if case .signedIn(let e, _) = model.services?.account.state { e } else { nil }
    }

    var body: some View {
        Form {
            Section {
                Text("Only do this if you no longer have any device with Melon signed in and you lost your recovery key.")
                Text("Everything synced to your account is deleted: Spaces, tabs, history, extensions and passwords. Your devices keep their own copies and sync them again once they have the new key.")
                    .foregroundStyle(.secondary)
            }
            Section {
                TextField("Your email", text: $email)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } footer: {
                Text("Type \(accountEmail ?? "your account's email") to confirm.")
            }
            if let error { Section { Text(error).foregroundStyle(.red) } }
            Section {
                Button(role: .destructive) {
                    busy = true; error = nil
                    Task {
                        do { try await model.services?.vault.resetSync(confirmEmail: email); dismiss() } catch { self.error = error.localizedDescription }
                        busy = false
                    }
                } label: {
                    HStack { Text("Reset Sync"); if busy { Spacer(); ProgressView() } }
                }
                .disabled(busy || email.trimmingCharacters(in: .whitespaces).lowercased() != accountEmail?.lowercased())
            }
        }
        .navigationTitle("Reset Sync")
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Approving another device

/// "<name> wants to sync with your account": the sheet shown on this phone when it holds the key.
struct DeviceApprovalSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if let r = model.services?.vault.approvals.first {
                    DeviceApprovalView(request: r)
                } else {
                    StateView(symbol: "checkmark.circle", title: "No Requests")
                }
            }
            .navigationTitle("New Device")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Later") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .onChange(of: model.services?.vault.approvals.isEmpty) { _, empty in if empty == true { dismiss() } }
    }
}

struct DeviceApprovalView: View {
    var request: DeviceApprovalRequest
    @Environment(AppModel.self) private var model
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(spacing: 18) {
            Text("\(request.name) (\(request.platformName)) wants to sync with your account.")
                .font(.headline)
                .multilineTextAlignment(.center)
            VStack(spacing: 8) {
                Text("Approve only if it shows").font(.footnote).foregroundStyle(.secondary)
                HStack(spacing: 14) {
                    ForEach(Array(request.words.split(separator: " ").enumerated()), id: \.offset) { _, w in
                        Text(w).font(.system(.title2, design: .monospaced).weight(.semibold))
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Codes: \(request.words)")
            }
            .padding(.vertical, 18)
            .frame(maxWidth: .infinity)
            .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
            if request.unsigned {
                Label("This device runs an older Melon. Approve it only if you're sure it's yours, then update it.",
                      systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(.orange)
            }
            Text("Expires in \(request.expiresAt, style: .timer)").font(.footnote).foregroundStyle(.secondary)
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            HStack(spacing: 12) {
                Button(role: .destructive) {
                    Task { busy = true; await model.services?.vault.decline(request); busy = false }
                } label: { Text("Decline").frame(maxWidth: .infinity) }
                    .buttonStyle(.glass)
                Button {
                    busy = true; error = nil
                    Task {
                        do { try await model.services?.vault.approve(request); Haptics.success() } catch { self.error = error.localizedDescription }
                        busy = false
                    }
                } label: { Text("Approve").frame(maxWidth: .infinity) }
                    .buttonStyle(.glassProminent)
            }
            .controlSize(.large)
            .disabled(busy)
        }
        .padding(24)
    }
}

// MARK: - Settings › Account

/// The account screen's sync section: state, pending approvals, the recovery key, passwords.
struct SyncSection: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let vault = model.services?.vault, vault.state != .off {
            Section {
                switch vault.state {
                case .ready:
                    Label("End-to-end encrypted", systemImage: "lock.fill")
                    NavigationLink { NewRecoveryKeyView() } label: { Text("Create New Recovery Key") }
                default:
                    NavigationLink { SyncKeyFlow() } label: {
                        LabeledContent("Encrypted Sync", value: summary(vault.state))
                    }
                }
            } header: {
                Text("Sync")
            } footer: {
                if vault.state == .ready {
                    Text("Melon Cloud stores your synced data but can't read it. A new recovery key replaces the old one on all your devices.")
                }
            }
            if vault.heldDeletes > 0 {
                Section {
                    Button("Delete Them Here Too", role: .destructive) { vault.answerHeldDeletes(apply: true) }
                    Button("Keep Them") { vault.answerHeldDeletes(apply: false) }
                } header: {
                    Text("\(vault.heldDeletes) Items Deleted Elsewhere")
                } footer: {
                    Text("Many synced items were deleted at once. Keeping them puts them back on your other devices.")
                }
            }
            if !vault.approvals.isEmpty {
                Section("Devices Waiting for Approval") {
                    ForEach(vault.approvals) { r in
                        NavigationLink { DeviceApprovalView(request: r).navigationTitle(r.name) } label: {
                            LabeledContent(r.name, value: r.platformName)
                        }
                    }
                }
            }
        }
    }

    private func summary(_ s: SyncVault.State) -> String {
        switch s {
        case .newRecoveryKey: "Set up"
        case .waitingForApproval(_, _, let declined): declined ? "Declined" : "Waiting for approval"
        case .failed: "Problem"
        case .changed: "Reset elsewhere"
        case .checking, .off: "Checking…"
        case .ready: "On"
        }
    }
}

/// "Create New Recovery Key": shows the new words; the old key stops working once Continue is tapped.
struct NewRecoveryKeyView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Group {
            if let vault = model.services?.vault, let words = vault.pendingRecoveryWords {
                RecoveryKeyView(words: words, intro: "This replaces your current recovery key. The old words stop working.",
                                action: "Use New Recovery Key") {
                    try await vault.commitNewRecoveryKey()
                    dismiss()
                }
            } else {
                ProgressView()
            }
        }
        .navigationTitle("New Recovery Key")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { model.services?.vault.prepareNewRecoveryKey() }
        .onDisappear { if model.services?.vault.pendingRecoveryWords != nil { model.services?.vault.cancelNewRecoveryKey() } }
    }
}

// MARK: - Passwords

/// Passwords synced from your other devices (read-only here).
struct PasswordsView: View {
    @Environment(AppModel.self) private var model
    @State private var query = ""

    var body: some View {
        let all = model.services?.vault.passwords ?? []
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let shown = q.isEmpty ? all : all.filter { $0.site.lowercased().contains(q) || $0.username.lowercased().contains(q) }
        List {
            if all.isEmpty {
                ContentUnavailableView("No Passwords", systemImage: "key",
                                       description: Text("Passwords you save in Melon on your computer appear here."))
            } else if shown.isEmpty {
                ContentUnavailableView.search(text: query)
            }
            ForEach(shown) { p in
                NavigationLink { PasswordDetailView(entry: p) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(p.site)
                        Text(p.username.isEmpty ? "No username" : p.username).font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .searchable(text: $query, prompt: "Search Passwords")
        .navigationTitle("Passwords")
    }
}

struct PasswordDetailView: View {
    var entry: SavedPassword
    @Environment(AppModel.self) private var model
    @State private var revealed: String?
    @State private var copied: String?
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                LabeledContent("Website", value: entry.site)
                LabeledContent("Username") {
                    Text(entry.username.isEmpty ? "—" : entry.username).textSelection(.enabled)
                }
                LabeledContent("Password") {
                    Text(revealed ?? "••••••••").font(revealed == nil ? .body : .body.monospaced()).textSelection(.enabled)
                }
            }
            Section {
                Button(revealed == nil ? "Show Password" : "Hide Password") {
                    if revealed != nil { revealed = nil } else { Task { if await authenticate() { revealed = model.services?.vault.password(for: entry.id) } } }
                }
                if !entry.username.isEmpty {
                    Button("Copy Username") { copy(entry.username, what: "Username") }
                }
                Button("Copy Password") {
                    Task { if await authenticate(), let p = model.services?.vault.password(for: entry.id) { copy(p, what: "Password") } }
                }
            } footer: {
                if let copied { Text("\(copied) copied.") }
                if let error { Text(error).foregroundStyle(.red) }
            }
        }
        .navigationTitle(entry.site)
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear { revealed = nil }
    }

    private func copy(_ s: String, what: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": s]],
                                      options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(90)])
        copied = what
        Haptics.success()
    }

    /// Face ID / Touch ID, or the device passcode.
    private func authenticate() async -> Bool {
        let ctx = LAContext()
        var why: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &why) else {
            error = "Set a passcode on this iPhone to see saved passwords."
            return false
        }
        do {
            error = nil
            return try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "See the password for \(entry.site)")
        } catch {
            return false
        }
    }
}
