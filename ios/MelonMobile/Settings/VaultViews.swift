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
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("Later")) { dismiss() } } }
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
                    RecoveryKeyView(words: words, intro: L("Your synced data is encrypted on your devices. If you ever lose them all, these 24 words are the only way back in."),
                                    action: L("Turn On Sync")) {
                        try await vault.finishSetup()
                    }
                case .waitingForApproval(let words, let expiresAt, let declined):
                    ApprovePhoneView(words: words, expiresAt: expiresAt, declined: declined)
                case .changed:
                    StateView(symbol: "exclamationmark.arrow.triangle.2.circlepath", title: L("Sync Was Reset"),
                              message: L("Sync was set up again on another device. If that was you, continue with the new key. If it wasn't, change your email password and keep this off."),
                              actionTitle: L("Use the New Key")) {
                        Task { await vault.acceptNewKey() }
                    }
                case .checking, .off:
                    StateView(symbol: "lock", title: L("Checking Sync…"), progress: true)
                case .ready:
                    StateView(symbol: "checkmark.lock", title: L("Sync Is On"), message: L("Your Spaces and passwords sync end-to-end encrypted."))
                case .failed(let why):
                    StateView(symbol: "exclamationmark.triangle", title: L("Couldn't Check Sync"), message: why, actionTitle: L("Try Again")) {
                        Task { await vault.refresh() }
                    }
                }
            }
        }
        .navigationTitle(L("Sync"))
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
                Text(L("Your Recovery Key")).font(.title2.weight(.semibold))
                Text(intro).foregroundStyle(.secondary)
                RecoveryWordsGrid(words: words)
                Text(L("Write them down or save them in a password manager. Melon can't show them again or recover them for you."))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Toggle(L("I saved these words"), isOn: $saved)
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
                    Text(declined ? L("Request Declined") : L("Approve This iPhone")).font(.title2.weight(.semibold))
                    Text(declined ? L("Another device declined this iPhone. Ask again, or use your recovery key.")
                                  : L("Open Melon on one of your other devices and approve this iPhone there. Your synced data stays encrypted until you do."))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                VStack(spacing: 10) {
                    Text(L("Check that it shows")).font(.footnote).foregroundStyle(.secondary)
                    HStack(spacing: 14) {
                        ForEach(Array(words.split(separator: " ").enumerated()), id: \.offset) { _, w in
                            Text(w).font(.system(.title2, design: .monospaced).weight(.semibold))
                        }
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(L("Codes: {words}", ["words": words]))
                    .accessibilityIdentifier("vault-words")
                }
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity)
                .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
                if let expiresAt, !declined {
                    Text("\(L("Asks again in")) \(Text(expiresAt, style: .timer))").font(.footnote).foregroundStyle(.secondary)
                }
                if let err = model.services?.vault.lastError {
                    Text(err).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
                }
                VStack(spacing: 12) {
                    if declined {
                        Button { Task { await model.services?.vault.askAgain() } } label: { Text(L("Ask Again")).frame(maxWidth: .infinity) }
                            .buttonStyle(.glassProminent)
                    }
                    NavigationLink { RecoveryEntryView() } label: { Text(L("Use Recovery Key Instead")).frame(maxWidth: .infinity) }
                        .buttonStyle(.glass)
                    NavigationLink { ResetSyncView() } label: { Text(L("Lost Everything? Reset Sync")).frame(maxWidth: .infinity) }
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
                Text(L("Recovery Key"))
            } footer: {
                Text(L("Enter the 24 words in order. The first four letters of each word are enough."))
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
                    HStack { Text(L("Unlock Sync")); if busy { Spacer(); ProgressView() } }
                }
                .disabled(busy || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .navigationTitle(L("Recovery Key"))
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
                Text(L("Only do this if you no longer have any device with Melon signed in and you lost your recovery key."))
                Text(L("Everything synced to your account is deleted: Spaces, tabs, history, extensions and passwords. Your devices keep their own copies and sync them again once they have the new key."))
                    .foregroundStyle(.secondary)
            }
            Section {
                TextField(L("Your email"), text: $email)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } footer: {
                Text(L("Type {accountEmail} to confirm.", ["accountEmail": accountEmail ?? L("your account's email")]))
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
                    HStack { Text(L("Reset Sync")); if busy { Spacer(); ProgressView() } }
                }
                .disabled(busy || email.trimmingCharacters(in: .whitespaces).lowercased() != accountEmail?.lowercased())
            }
        }
        .navigationTitle(L("Reset Sync"))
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
                    StateView(symbol: "checkmark.circle", title: L("No Requests"))
                }
            }
            .navigationTitle(L("New Device"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("Later")) { dismiss() } } }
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
            Text(L("{name} ({platformName}) wants to sync with your account.", ["name": request.name, "platformName": request.platformName]))
                .font(.headline)
                .multilineTextAlignment(.center)
            VStack(spacing: 8) {
                Text(L("Approve only if it shows")).font(.footnote).foregroundStyle(.secondary)
                HStack(spacing: 14) {
                    ForEach(Array(request.words.split(separator: " ").enumerated()), id: \.offset) { _, w in
                        Text(w).font(.system(.title2, design: .monospaced).weight(.semibold))
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(L("Codes: {words}", ["words": request.words]))
            }
            .padding(.vertical, 18)
            .frame(maxWidth: .infinity)
            .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
            if request.unsigned {
                Label(L("This device runs an older Melon. Approve it only if you're sure it's yours, then update it."),
                      systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(.orange)
            }
            Text("\(L("Expires in")) \(Text(request.expiresAt, style: .timer))").font(.footnote).foregroundStyle(.secondary)
            if let error { Text(error).font(.footnote).foregroundStyle(.red) }
            HStack(spacing: 12) {
                Button(role: .destructive) {
                    Task { busy = true; await model.services?.vault.decline(request); busy = false }
                } label: { Text(L("Decline")).frame(maxWidth: .infinity) }
                    .buttonStyle(.glass)
                Button {
                    busy = true; error = nil
                    Task {
                        do { try await model.services?.vault.approve(request); Haptics.success() } catch { self.error = error.localizedDescription }
                        busy = false
                    }
                } label: { Text(L("Approve")).frame(maxWidth: .infinity) }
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
                    Label(L("End-to-end encrypted"), systemImage: "lock.fill")
                    NavigationLink { NewRecoveryKeyView() } label: { Text(L("Create New Recovery Key")) }
                default:
                    NavigationLink { SyncKeyFlow() } label: {
                        LabeledContent(L("Encrypted Sync"), value: SettingsText.vault(vault.state))
                    }
                }
            } header: {
                Text(L("Sync"))
            } footer: {
                if vault.state == .ready {
                    Text(L("Melon Cloud stores your synced data but can't read it. A new recovery key replaces the old one on all your devices."))
                }
            }
            if vault.heldDeletes > 0 {
                Section {
                    Button(L("Delete Them Here Too"), role: .destructive) { vault.answerHeldDeletes(apply: true) }
                    Button(L("Keep Them")) { vault.answerHeldDeletes(apply: false) }
                } header: {
                    Text(LN(vault.heldDeletes, "{count} Item Deleted Elsewhere", "{count} Items Deleted Elsewhere"))
                } footer: {
                    Text(L("Many synced items were deleted at once. Keeping them puts them back on your other devices."))
                }
            }
            if !vault.approvals.isEmpty {
                Section(L("Devices Waiting for Approval")) {
                    ForEach(vault.approvals) { r in
                        NavigationLink { DeviceApprovalView(request: r).navigationTitle(r.name) } label: {
                            LabeledContent(r.name, value: r.platformName)
                        }
                    }
                }
            }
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
                RecoveryKeyView(words: words, intro: L("This replaces your current recovery key. The old words stop working."),
                                action: L("Use New Recovery Key")) {
                    try await vault.commitNewRecoveryKey()
                    dismiss()
                }
            } else {
                ProgressView()
            }
        }
        .navigationTitle(L("New Recovery Key"))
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
                ContentUnavailableView(L("No Passwords"), systemImage: "key",
                                       description: Text(L("Passwords you save in Melon on your computer appear here.")))
            } else if shown.isEmpty {
                ContentUnavailableView.search(text: query)
            }
            ForEach(shown) { p in
                NavigationLink { PasswordDetailView(entry: p) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(p.site)
                        Text(p.username.isEmpty ? L("No username") : p.username).font(.subheadline).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .searchable(text: $query, prompt: L("Search Passwords"))
        .navigationTitle(L("Passwords"))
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
                LabeledContent(L("Website"), value: entry.site)
                LabeledContent(L("Username")) {
                    Text(entry.username.isEmpty ? "—" : entry.username).textSelection(.enabled)
                }
                LabeledContent(L("Password")) {
                    Text(revealed ?? "••••••••").font(revealed == nil ? .body : .body.monospaced()).textSelection(.enabled)
                }
            }
            Section {
                Button(revealed == nil ? L("Show Password") : L("Hide Password")) {
                    if revealed != nil { revealed = nil } else { Task { if await authenticate() { revealed = model.services?.vault.password(for: entry.id) } } }
                }
                if !entry.username.isEmpty {
                    Button(L("Copy Username")) { copy(entry.username, what: L("Username")) }
                }
                Button(L("Copy Password")) {
                    Task { if await authenticate(), let p = model.services?.vault.password(for: entry.id) { copy(p, what: L("Password")) } }
                }
            } footer: {
                if let copied { Text(L("{copied} copied.", ["copied": copied])) }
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
            error = L("Set a passcode on this iPhone to see saved passwords.")
            return false
        }
        do {
            error = nil
            return try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: L("See the password for {site}", ["site": entry.site]))
        } catch {
            return false
        }
    }
}
